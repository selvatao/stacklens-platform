/**
 * Durable intake: log batches are saved to a BullMQ queue in Redis before the sender is answered, and a
 * worker processes them (classify, save, incidents, auto-heal). A crash, deploy or database hiccup then
 * delays logs instead of losing them, and failed batches are retried and kept for a week.
 *
 * Off unless REDIS_URL is set. With no Redis, or when Redis is unreachable, batches are processed inside
 * the request as before, so ingest never stops because the queue is down.
 *
 * Env:
 *   REDIS_URL                 redis:// or rediss:// URL (Render Key Value gives one). Needs maxmemory-policy noeviction.
 *   INGEST_QUEUE=off          keep processing inside the request even with REDIS_URL set
 *   INGEST_QUEUE_WORKER=off   only queue here; another process runs the worker
 *   INGEST_QUEUE_CONCURRENCY  batches processed at once (default 4); one source's batches still run one at a time
 *   INGEST_QUEUE_ATTEMPTS     tries per batch before it moves to the failed list (default 8, backoff from 2 s)
 */
import { Queue, Worker, type ConnectionOptions, type Job, type JobsOptions } from "bullmq";
import { gunzipSync, gzipSync } from "zlib";
import type { DecodedBody, RawEvent } from "./decode.js";
import { findSourceById, processBatch, recordSourceError, type IngestResult, type IngestSource } from "./ingest-service.js";

export const QUEUE_NAME = "stacklens-ingest";
const ADD_TIMEOUT_MS = 3000;
const STATS_TIMEOUT_MS = 3000;
/** Longest a shutdown waits for running batches; an unfinished one is picked up again after restart. */
const CLOSE_TIMEOUT_MS = 10_000;
const FAILED_KEEP_SECONDS = 7 * 24 * 3600;

export interface BatchJob {
  sourceId: number;
  sourceName: string;
  format: DecodedBody["format"];
  controlMessages: number;
  count: number;
  receivedAt: string;
  /** The events as gzip-compressed JSON, base64: a big batch stays small in Redis. */
  events: string;
}

/** Rejects if the promise has not settled in time, so a Redis that is down cannot hang the caller. */
export async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- job data (pure, tested) ----------

export function packBatch(source: Pick<IngestSource, "id" | "name">, body: DecodedBody, receivedAt = new Date()): BatchJob {
  return {
    sourceId: source.id,
    sourceName: source.name,
    format: body.format,
    controlMessages: body.controlMessages,
    count: body.events.length,
    receivedAt: receivedAt.toISOString(),
    events: gzipSync(Buffer.from(JSON.stringify(body.events))).toString("base64"),
  };
}

export function unpackBatch(job: BatchJob): DecodedBody {
  const raw = JSON.parse(gunzipSync(Buffer.from(job.events, "base64")).toString("utf8")) as (Omit<RawEvent, "timestamp"> & {
    timestamp?: string;
  })[];
  return {
    format: job.format,
    controlMessages: job.controlMessages,
    events: raw.map(({ timestamp, ...rest }) => (timestamp ? { ...rest, timestamp: new Date(timestamp) } : rest)),
  };
}

export function jobOptions(): JobsOptions {
  const attempts = Math.max(1, Number(process.env.INGEST_QUEUE_ATTEMPTS || 8));
  return {
    attempts,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: { age: FAILED_KEEP_SECONDS },
  };
}

// ---------- queue ----------

let queue: Queue | null = null;
let worker: Worker<BatchJob, IngestResult> | null = null;
let signalsHooked = false;

export function queueConfigured(): boolean {
  return Boolean(process.env.REDIS_URL) && process.env.INGEST_QUEUE !== "off";
}

/**
 * Connection settings from a redis:// or rediss:// URL. BullMQ opens and closes the connections itself
 * (it ships its own ioredis, so handing it ours does not type-check).
 */
export function redisOptions(url: string, forWorker: boolean): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) || 0 : 0,
    tls: u.protocol === "rediss:" ? {} : undefined,
    // Workers block on Redis and must retry forever; the producer must fail fast so a request can fall back.
    maxRetriesPerRequest: forWorker ? null : 1,
    enableOfflineQueue: forWorker,
  };
}

/** Sets up the queue and, unless INGEST_QUEUE_WORKER=off, the worker. Safe to call once at startup. */
export function startIngestQueue(
  /** Tests pass a stand-in for the database work. */
  processor: (job: Job<BatchJob>) => Promise<IngestResult> = runJob,
): void {
  if (!queueConfigured() || queue) return;
  queue = new Queue(QUEUE_NAME, { connection: redisOptions(process.env.REDIS_URL!, false) });
  queue.on("error", (err) => console.warn("[ingest-queue] queue:", err.message));

  if (process.env.INGEST_QUEUE_WORKER !== "off") {
    const concurrency = Math.max(1, Number(process.env.INGEST_QUEUE_CONCURRENCY || 4));
    worker = new Worker<BatchJob, IngestResult>(QUEUE_NAME, processor, {
      connection: redisOptions(process.env.REDIS_URL!, true),
      concurrency,
    });
    worker.on("failed", (job, err) => {
      if (!job) return;
      const final = job.attemptsMade >= (job.opts.attempts ?? 1);
      console.error(`[ingest-queue] ${job.data.sourceName}: batch of ${job.data.count} failed (try ${job.attemptsMade}):`, err?.message);
      if (final) {
        recordSourceError(job.data.sourceId, `Could not process ${job.data.count} queued events; kept in the failed list for 7 days`);
      }
    });
    worker.on("error", (err) => console.warn("[ingest-queue] worker:", err.message));
  }

  if (!signalsHooked) {
    signalsHooked = true;
    const stop = () => void stopIngestQueue();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
  console.log(`✅ Ingest queue on (BullMQ "${QUEUE_NAME}")${worker ? "" : ", worker off in this process"}`);
}

/** Lets running batches finish, then disconnects. */
export async function stopIngestQueue(): Promise<void> {
  const w = worker;
  const q = queue;
  worker = null;
  queue = null;
  await withTimeout(w?.close() ?? Promise.resolve(), CLOSE_TIMEOUT_MS, "worker close").catch(() => w?.close(true).catch(() => undefined));
  await withTimeout(q?.close() ?? Promise.resolve(), CLOSE_TIMEOUT_MS, "queue close").catch(() => q?.disconnect().catch(() => undefined));
}

async function runJob(job: Job<BatchJob>): Promise<IngestResult> {
  const source = await findSourceById(job.data.sourceId);
  if (!source) {
    // Deleted after the batch was accepted: nothing to save it under.
    return { received: job.data.count, stored: 0, repeats: 0, skipped: job.data.count, controlMessages: job.data.controlMessages };
  }
  // Processed even if the source was paused since: the batch was accepted while it was active.
  return processBatch(source, unpackBatch(job.data));
}

/**
 * Saves the batch to the queue. Returns the job id, or null when no queue is set up (process inline).
 * Throws when Redis does not take the job in time, so the caller can fall back to processing inline.
 */
export async function enqueueBatch(source: Pick<IngestSource, "id" | "name">, body: DecodedBody): Promise<string | null> {
  if (!queue) return null;
  const job = await withTimeout(
    queue.add(`source-${source.id}`, packBatch(source, body), jobOptions()),
    ADD_TIMEOUT_MS,
    `Redis did not take the batch within ${ADD_TIMEOUT_MS} ms`,
  );
  return job.id ?? "";
}

export interface QueueStats {
  enabled: boolean;
  worker: boolean;
  connected?: boolean;
  waiting?: number;
  active?: number;
  delayed?: number;
  failed?: number;
  completed?: number;
  error?: string;
}

export async function ingestQueueStats(): Promise<QueueStats> {
  if (!queue) return { enabled: false, worker: false };
  try {
    const c = await withTimeout(
      queue.getJobCounts("waiting", "active", "delayed", "failed", "completed"),
      STATS_TIMEOUT_MS,
      "Redis did not answer",
    );
    return { enabled: true, worker: Boolean(worker), connected: true, ...c };
  } catch (err) {
    return { enabled: true, worker: Boolean(worker), connected: false, error: (err as Error).message };
  }
}

/** Puts failed batches back in the queue (after a fix, for example). Returns how many. */
export async function retryFailedBatches(): Promise<number> {
  if (!queue) return 0;
  const failed = await withTimeout(queue.getFailed(0, 999), STATS_TIMEOUT_MS, "Redis did not answer");
  await Promise.all(failed.map((j) => j.retry()));
  return failed.length;
}
