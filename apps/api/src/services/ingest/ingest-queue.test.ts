// Run: npx tsx --test src/services/ingest/ingest-queue.test.ts
// The last test needs a Redis: TEST_REDIS_URL=redis://127.0.0.1:6379 (skipped without it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Queue } from "bullmq";
import { enqueueBatch, ingestQueueStats, jobOptions, packBatch, QUEUE_NAME, redisOptions, startIngestQueue, stopIngestQueue, unpackBatch, type BatchJob } from "./ingest-queue.js";
import type { DecodedBody } from "./decode.js";

const source = { id: 7, name: "checkout" };
const body: DecodedBody = {
  format: "generic",
  controlMessages: 0,
  events: [
    { message: "Payment gateway timeout after 30000ms", level: "error", service: "checkout-app", timestamp: new Date("2026-12-17T06:25:23.142Z") },
    { message: "order received", level: "info" },
  ],
};

test("a batch survives the trip through the queue, dates included, and is stored compressed", () => {
  const job = packBatch(source, body, new Date("2026-12-17T06:30:00Z"));
  assert.equal(job.sourceId, 7);
  assert.equal(job.count, 2);
  assert.equal(job.receivedAt, "2026-12-17T06:30:00.000Z");
  const back = unpackBatch(JSON.parse(JSON.stringify(job)) as BatchJob);
  assert.deepEqual(back, body);
  assert.ok(back.events[0].timestamp instanceof Date);

  const big: DecodedBody = { ...body, events: Array.from({ length: 5000 }, (_, i) => ({ message: `ERROR db timeout on order ${i}`, level: "error" })) };
  assert.ok(packBatch(source, big).events.length < JSON.stringify(big.events).length / 5, "repetitive logs compress well");
});

test("Redis URLs with a password, database and TLS are read correctly", () => {
  const o = redisOptions("rediss://default:p%40ss@red-abc.render.com:6380/2", false) as any;
  assert.deepEqual(
    { host: o.host, port: o.port, username: o.username, password: o.password, db: o.db, tls: o.tls, retries: o.maxRetriesPerRequest },
    { host: "red-abc.render.com", port: 6380, username: "default", password: "p@ss", db: 2, tls: {}, retries: 1 },
  );
  const w = redisOptions("redis://localhost", true) as any;
  assert.deepEqual([w.port, w.tls, w.maxRetriesPerRequest, w.enableOfflineQueue], [6379, undefined, null, true]);
});

test("batches are retried with backoff and failures kept a week", () => {
  const o = jobOptions();
  assert.equal(o.attempts, 8);
  assert.deepEqual(o.backoff, { type: "exponential", delay: 2000 });
  assert.deepEqual(o.removeOnFail, { age: 7 * 24 * 3600 });
});

test("with no REDIS_URL there is no queue: the route processes in the request", async () => {
  delete process.env.REDIS_URL;
  startIngestQueue();
  assert.equal(await enqueueBatch(source, body), null);
  assert.deepEqual(await ingestQueueStats(), { enabled: false, worker: false });
});

test("Redis set but unreachable: queuing fails within the time limit, so the route processes in the request", { timeout: 30_000 }, async () => {
  process.env.REDIS_URL = "redis://127.0.0.1:6399";
  startIngestQueue(async () => {
    throw new Error("not reached");
  });
  try {
    const started = Date.now();
    await assert.rejects(enqueueBatch(source, body));
    assert.ok(Date.now() - started < 4000, `gave up after ${Date.now() - started} ms`);
    assert.equal((await ingestQueueStats()).connected, false);
  } finally {
    await stopIngestQueue();
    delete process.env.REDIS_URL;
  }
});

test("live Redis: queued batches reach the worker, and a failing batch is retried", { skip: !process.env.TEST_REDIS_URL, timeout: 30_000 }, async () => {
  process.env.REDIS_URL = process.env.TEST_REDIS_URL;
  process.env.INGEST_QUEUE_ATTEMPTS = "2";
  const clean = new Queue(QUEUE_NAME, { connection: redisOptions(process.env.REDIS_URL!, true) });
  await clean.obliterate({ force: true });

  const seen: string[] = [];
  let failOnce = true;
  startIngestQueue(async (job) => {
    const b = unpackBatch(job.data);
    if (b.events[0].message === "flaky" && failOnce) {
      failOnce = false;
      throw new Error("database briefly unavailable");
    }
    seen.push(b.events[0].message);
    return { received: b.events.length, stored: 1, repeats: 0, skipped: b.events.length - 1, controlMessages: 0 };
  });
  try {
    assert.ok(await enqueueBatch(source, body));
    assert.ok(await enqueueBatch(source, { ...body, events: [{ message: "flaky", level: "error" }] }));
    for (let i = 0; i < 100 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(seen.sort(), ["Payment gateway timeout after 30000ms", "flaky"]);
    const stats = await ingestQueueStats();
    assert.equal(stats.enabled, true);
    assert.equal(stats.failed, 0);
    assert.equal(stats.completed, 2);
  } finally {
    await stopIngestQueue();
    await clean.obliterate({ force: true });
    await clean.close();
    delete process.env.INGEST_QUEUE_ATTEMPTS;
  }
});
