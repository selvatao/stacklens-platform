import express, { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { verifyToken, requireAdmin } from "../middleware/auth.js";
import { decodeBody, DecodeError } from "../services/ingest/decode.js";
import {
  createSource,
  deleteSource,
  findSourceByToken,
  ingest,
  IngestError,
  listSources,
  MIN_LEVELS,
  recordSourceError,
  rotateToken,
  SOURCE_KINDS,
  updateSource,
} from "../services/ingest/ingest-service.js";

/**
 * Log intake for CloudWatch (via Firehose or a forwarder Lambda), Fluent Bit, Vector and other shippers.
 *
 *   POST /api/ingest/logs           source token in X-Amz-Firehose-Access-Key, Authorization: Bearer, or X-StackLens-Token
 *   GET/POST/PATCH/DELETE /api/ingest/sources   admin only: manage sources and their tokens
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
      const result = await ingest(source, decoded);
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
});
const patchBody = z
  .object({ name: name.optional(), minLevel: z.enum(MIN_LEVELS as [string, ...string[]]).optional(), isActive: z.boolean().optional() })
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
    res.json({ endpoint: endpointUrl(req), sources: await listSources() });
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

router.delete("/sources/:id", ...admin, async (req, res) => {
  try {
    await deleteSource(idParam(req));
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
