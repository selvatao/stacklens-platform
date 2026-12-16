/**
 * Counts of received log lines, for the Real-time page's rates and charts.
 *
 * Every event that reaches /api/ingest/logs is counted by level in 10-second buckets, by when it arrived.
 * Unlike the live tail, nothing is capped or sampled, so the counts are exact. Counts are kept in memory
 * for KEEP_MS and start from zero when the API restarts.
 */
import type { LiveLevel } from "./live-tail.js";

export const BUCKET_MS = 10_000;
const KEEP_MS = 2 * 60 * 60 * 1000; // two hours: the longest window on the page is one hour

export interface LineCounts {
  total: number;
  warn: number;
  /** error and fatal lines */
  error: number;
}

interface Bucket extends LineCounts {
  start: number;
}

const buckets: Bucket[] = []; // oldest first, one per 10 s that had at least one line

function bucketStart(ms: number): number {
  return ms - (ms % BUCKET_MS);
}

export function isErrorLevel(level: LiveLevel): boolean {
  return level === "error" || level === "fatal";
}

/** Adds one request's lines, by level, at the time they arrived. */
export function count(levels: LiveLevel[], at = Date.now()): void {
  if (levels.length === 0) return;
  const start = bucketStart(at);
  let b = buckets[buckets.length - 1];
  if (!b || b.start !== start) {
    // Arrivals are counted in time order, so a new bucket always goes at the end.
    b = { start, total: 0, warn: 0, error: 0 };
    buckets.push(b);
    const cutoff = at - KEEP_MS;
    let drop = 0;
    while (drop < buckets.length && buckets[drop].start < cutoff) drop++;
    if (drop) buckets.splice(0, drop);
  }
  for (const level of levels) {
    b.total++;
    if (level === "warn") b.warn++;
    else if (isErrorLevel(level)) b.error++;
  }
}

/** Totals for lines that arrived in the last windowMs. */
export function totals(windowMs: number, now = Date.now()): LineCounts {
  const from = now - windowMs;
  const out: LineCounts = { total: 0, warn: 0, error: 0 };
  for (let i = buckets.length - 1; i >= 0 && buckets[i].start + BUCKET_MS > from; i--) {
    out.total += buckets[i].total;
    out.warn += buckets[i].warn;
    out.error += buckets[i].error;
  }
  return out;
}

/**
 * The last windowMs split into `points` equal steps, oldest first, with empty steps as zeros.
 * stepMs is rounded up to whole buckets.
 */
export function series(windowMs: number, points: number, now = Date.now()): Array<LineCounts & { start: number; stepMs: number }> {
  const stepMs = Math.max(BUCKET_MS, Math.ceil(windowMs / points / BUCKET_MS) * BUCKET_MS);
  const end = bucketStart(now) + BUCKET_MS;
  const first = end - stepMs * points;
  const out = Array.from({ length: points }, (_, i) => ({ start: first + i * stepMs, stepMs, total: 0, warn: 0, error: 0 }));
  for (const b of buckets) {
    if (b.start < first) continue;
    const step = out[Math.floor((b.start - first) / stepMs)];
    if (!step) continue;
    step.total += b.total;
    step.warn += b.warn;
    step.error += b.error;
  }
  return out;
}

/** For tests. */
export function _resetRates() {
  buckets.length = 0;
}
