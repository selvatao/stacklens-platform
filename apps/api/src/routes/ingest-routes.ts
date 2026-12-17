import express, { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { verifyToken, requireAdmin } from "../middleware/auth.js";
import { decodeBody, DecodeError } from "../services/ingest/decode.js";
import {
  createSource,
  deleteSource,
  findSourceByToken,
  admitBatch,
  processBatch,
  IngestError,
  listSources,
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MIN_LEVELS,
  recordSourceError,
  rotateToken,
  SOURCE_KINDS,
  updateSource,
} from "../services/ingest/ingest-service.js";
import { runRetention } from "../services/ingest/retention.js";
import { enqueueBatch, ingestQueueStats, retryFailedBatches } from "../services/ingest/ingest-queue.js";
import { matches, recent, subscribe, type LiveLevel, type LiveLine, type TailFilter } from "../services/ingest/live-tail.js";

/**
 * Log intake for CloudWatch (via Firehose or a forwarder Lambda), Fluent Bit, Vector and other shippers.
 *
 *   POST /api/ingest/logs           source token in X-Amz-Firehose-Access-Key, Authorization: Bearer, or X-StackLens-Token
 *   GET/POST/PATCH/DELETE /api/ingest/sources   admin only: manage sources and their tokens
 *   GET /api/ingest/live            signed-in users: live tail of received lines (server-sent events)
 *
 * The global JSON parser and the per-IP API rate limit skip /api/ingest/logs (see index.ts): this route
 * reads the raw body itself (gzip allowed) and limits each source by events per minute instead.
 */
const router = Router();

const BODY_LIMIT = process.env.INGEST_BODY_LIMIT || "20mb";

function tokenFrom(req: Request): string {
  const firehose = req.get("x-amz-firehose-access-key");
  if (firehose) return firehose.trim();
  const auth = req.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return (req.get("x-stacklens-token") || "").trim();
}

/** Firehose needs { requestId, timestamp } back, and errorMessage on failure, or it keeps retrying. */
function reply(res: Response, status: number, requestId: string | undefined, body: Record<string, unknown>) {
  if (requestId) {
    const out: Record<string, unknown> = { requestId, timestamp: Date.now() };
    if (status >= 400) out.errorMessage = body.error;
    return res.status(status).json(out);
  }
  return res.status(status).json(body);
}

router.post(
  "/logs",
  express.raw({ type: () => true, limit: BODY_LIMIT }),
  async (req: Request, res: Response) => {
    const firehoseId = req.get("x-amz-firehose-request-id") || undefined;
    const source = await findSourceByToken(tokenFrom(req)).catch(() => null);
    if (!source) return reply(res, 401, firehoseId, { error: "Missing or unknown source token" });
    if (!source.isActive) return reply(res, 403, firehoseId, { error: "This source is paused" });

    let requestId = firehoseId;
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "string" ? req.body : "");
      const decoded = decodeBody(raw, req.get("content-type") || "");
      requestId = requestId ?? decoded.firehoseRequestId;
      admitBatch(source, decoded.events.length);

      // With a queue: saved to Redis first, processed by the worker; the sender gets 202 straight away.
      // Firehose only accepts 200. If Redis is down, fall through and process here as before.
      if (decoded.events.length > 0) {
        const jobId = await enqueueBatch(source, decoded).catch((err) => {
          console.warn(`[ingest] ${source.name}: queue unavailable, processing in the request:`, err?.message);
          return null;
        });
        if (jobId !== null) {
          return reply(res, requestId ? 200 : 202, requestId, {
            ok: true,
            queued: true,
            format: decoded.format,
            received: decoded.events.length,
            controlMessages: decoded.controlMessages,
          });
        }
      }

      const result = await processBatch(source, decoded);
      return reply(res, 200, requestId, { ok: true, format: decoded.format, ...result });
    } catch (err: any) {
      const status = err instanceof IngestError ? err.status : err instanceof DecodeError ? 400 : 500;
      const message = status === 500 ? "Could not process the logs" : err.message;
      if (status === 500) console.error(`[ingest] ${source.name}:`, err);
      await recordSourceError(source.id, message);
      return reply(res, status, requestId, { error: message });
    }
  },
);

// Oversized or unreadable bodies from express.raw.
router.use("/logs", (err: any, req: Request, res: Response, next: NextFunction) => {
  if (!err) return next();
  const status = err.type === "entity.too.large" ? 413 : 400;
  return reply(res, status, req.get("x-amz-firehose-request-id") || undefined, {
    error: status === 413 ? `Body too large (limit ${BODY_LIMIT})` : "Could not read the request body",
  });
});

// ---------- admin: sources ----------

const name = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/, "Use 2-63 letters, digits, dots, dashes or underscores");
const createBody = z.object({
  name,
  kind: z.enum(SOURCE_KINDS).default("generic"),
  minLevel: z.enum(MIN_LEVELS as [string, ...string[]]).default("error"),
  retentionDays: z.number().int().min(0).max(MAX_RETENTION_DAYS).optional(),
});
const patchBody = z
  .object({
    name: name.optional(),
    minLevel: z.enum(MIN_LEVELS as [string, ...string[]]).optional(),
    isActive: z.boolean().optional(),
    retentionDays: z.number().int().min(0).max(MAX_RETENTION_DAYS).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "Nothing to change");

const admin = [verifyToken, requireAdmin];

function endpointUrl(req: Request): string {
  const proto = (req.get("x-forwarded-proto") || req.protocol).split(",")[0];
  return `${proto}://${req.get("x-forwarded-host") || req.get("host")}/api/ingest/logs`;
}

function fail(res: Response, err: any) {
  if (err instanceof IngestError) return res.status(err.status).json({ error: err.message });
  if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0]?.message ?? "Invalid request" });
  console.error("[ingest] source admin error:", err);
  return res.status(500).json({ error: "Something went wrong" });
}

function idParam(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new IngestError(400, "Invalid source id");
  return id;
}

router.get("/sources", ...admin, async (req, res) => {
  try {
    res.json({ endpoint: endpointUrl(req), defaultRetentionDays: DEFAULT_RETENTION_DAYS, sources: await listSources() });
  } catch (err) {
    fail(res, err);
  }
});

// The token is returned once, here and on rotate. Only its hash is stored.
router.post("/sources", ...admin, async (req: any, res) => {
  try {
    const body = createBody.parse(req.body ?? {});
    const created = await createSource({ ...(body as any), userId: req.user?.id });
    res.status(201).json({ ...created, endpoint: endpointUrl(req) });
  } catch (err) {
    fail(res, err);
  }
});

router.patch("/sources/:id", ...admin, async (req, res) => {
  try {
    res.json({ source: await updateSource(idParam(req), patchBody.parse(req.body ?? {}) as any) });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/sources/:id/rotate", ...admin, async (req, res) => {
  try {
    res.json({ ...(await rotateToken(idParam(req))), endpoint: endpointUrl(req) });
  } catch (err) {
    fail(res, err);
  }
});

// Intake queue: whether it is on, and how many batches wait, run, or failed.
router.get("/queue", ...admin, async (_req, res) => {
  try {
    res.json(await ingestQueueStats());
  } catch (err) {
    fail(res, err);
  }
});

// Puts failed batches back in the queue.
router.post("/queue/retry-failed", ...admin, async (_req, res) => {
  try {
    res.json({ retried: await retryFailedBatches() });
  } catch (err) {
    fail(res, err);
  }
});

// Runs the retention cleanup now instead of waiting for the hourly job.
router.post("/retention/run", ...admin, async (_req, res) => {
  try {
    res.json({ results: await runRetention() });
  } catch (err) {
    fail(res, err);
  }
});

router.delete("/sources/:id", ...admin, async (req, res) => {
  try {
    await deleteSource(idParam(req));
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

const LIVE_LEVELS: LiveLevel[] = ["debug", "info", "warn", "error", "fatal"];
const FLUSH_MS = 500;
const MAX_PER_FLUSH = 250;
const MAX_QUEUE = 2000;

/**
 * Live tail as server-sent events. The page reads it with fetch (not EventSource) so the session token
 * goes in the Authorization header rather than the URL. Messages:
 *   {type:"hello", sources, lines}   recent buffered lines on connect
 *   {type:"lines", lines}            new lines, at most MAX_PER_FLUSH per FLUSH_MS
 *   {type:"dropped", count}          lines this viewer could not keep up with
 *   {type:"ping"}                    keep-alive
 */
router.get("/live", verifyToken, async (req, res) => {
  const filter: TailFilter = {};
  const sid = Number(req.query.source);
  if (Number.isInteger(sid) && sid > 0) filter.sourceId = sid;
  const lvl = String(req.query.level || "");
  if ((LIVE_LEVELS as string[]).includes(lvl)) filter.minLevel = lvl as LiveLevel;

  let sources: unknown[] = [];
  try {
    sources = (await listSources()).map((s: any) => ({
      id: s.id, name: s.name, kind: s.kind, isActive: s.isActive, lastSeenAt: s.lastSeenAt,
    }));
  } catch (err) {
    console.error("[ingest] live: could not list sources:", err);
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  req.socket.setTimeout(0);

  const send = (msg: unknown) => res.write(`data: ${JSON.stringify(msg)}\n\n`);
  send({ type: "hello", sources, lines: recent(filter) });

  let queue: LiveLine[] = [];
  let dropped = 0;
  const unsubscribe = subscribe((lines) => {
    for (const l of lines) if (matches(l, filter)) queue.push(l);
    if (queue.length > MAX_QUEUE) {
      dropped += queue.length - MAX_QUEUE;
      queue = queue.slice(queue.length - MAX_QUEUE);
    }
  });
  const flush = setInterval(() => {
    if (dropped > 0) {
      send({ type: "dropped", count: dropped });
      dropped = 0;
    }
    if (queue.length === 0) return;
    const batch = queue.splice(0, MAX_PER_FLUSH);
    send({ type: "lines", lines: batch });
  }, FLUSH_MS);
  const ping = setInterval(() => send({ type: "ping", t: Date.now() }), 20000);

  req.on("close", () => {
    clearInterval(flush);
    clearInterval(ping);
    unsubscribe();
  });
});

export default router;
