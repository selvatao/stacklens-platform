/**
 * Automatic AI analysis of new serious errors from log sources, so the suggestion is ready when someone
 * opens the error.
 *
 * Only errors stored for the first time are queued (repeats join the existing row), only at the chosen
 * severities, and only up to a daily limit so a free AI plan is not used up. Errors are analysed one at a
 * time with a pause in between. The queue is in memory: errors waiting when the server restarts are simply
 * analysed on demand instead.
 *
 * Settings: AUTO_ANALYZE_PER_DAY (default 0 = off; e.g. 30 turns it on with that daily limit), AUTO_ANALYZE_SEVERITIES (default critical,high),
 * AUTO_ANALYZE_GAP_MS (default 5000).
 */
import { pool } from "../../database/db.js";
import { generateErrorSuggestion } from "./error-suggestion.js";

const MAX_QUEUE = 200;
/** A busy AI provider gets another chance later, up to this many tries per error. */
const MAX_TRIES = 3;
const RETRY_AFTER_MS = Number(process.env.AUTO_ANALYZE_RETRY_MS || 60_000);

function settings() {
  return {
    // Off unless set: AI calls cost money, so analysis runs on request by default.
    perDay: Math.max(0, Number(process.env.AUTO_ANALYZE_PER_DAY ?? 0) || 0),
    severities: (process.env.AUTO_ANALYZE_SEVERITIES || "critical,high").split(",").map((s) => s.trim().toLowerCase()),
    gapMs: Number(process.env.AUTO_ANALYZE_GAP_MS || 5000),
  };
}

const queue: number[] = [];
const queued = new Set<number>();
const tries = new Map<number, number>();
let running = false;

/** Queues newly stored errors for analysis. Safe to call with any errors: the filters are applied here. */
export function queueAutoAnalysis(errors: { errorId: number; severity: string }[]): number {
  const { perDay, severities } = settings();
  if (perDay === 0) return 0;
  let added = 0;
  for (const e of errors) {
    if (!severities.includes(e.severity.toLowerCase()) || queued.has(e.errorId)) continue;
    if (queue.length >= MAX_QUEUE) break;
    queue.push(e.errorId);
    queued.add(e.errorId);
    added++;
  }
  if (added) void drain();
  return added;
}

/** Automatic analyses saved in the last 24 hours (survives restarts, unlike an in-memory count). */
async function usedToday(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM error_logs
      WHERE ai_suggestion LIKE '%"auto":true%' AND analyzed_at > NOW() - INTERVAL '24 hours'`,
  );
  return rows[0]?.n ?? 0;
}

async function alreadyAnalysed(errorId: number): Promise<boolean> {
  const { rows } = await pool.query(`SELECT ai_suggestion IS NOT NULL AS done FROM error_logs WHERE id = $1`, [errorId]);
  return rows[0]?.done !== false;
}

function requeue(errorId: number) {
  if (queued.has(errorId) || queue.length >= MAX_QUEUE) return;
  queue.push(errorId);
  queued.add(errorId);
  void drain();
}

async function drain() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const { perDay, gapMs } = settings();
      const errorId = queue.shift()!;
      queued.delete(errorId);
      try {
        if (await alreadyAnalysed(errorId)) continue;
        if ((await usedToday()) >= perDay) {
          console.log(`[auto-analyze] Daily limit of ${perDay} reached; ${queue.length + 1} error(s) left for on-demand analysis`);
          queue.forEach((id) => queued.delete(id));
          queue.length = 0;
          break;
        }
        const outcome = await generateErrorSuggestion(errorId, { generatedBy: "auto-analysis", auto: true });
        if (outcome.ok) {
          tries.delete(errorId);
        } else {
          const n = (tries.get(errorId) ?? 0) + 1;
          if (outcome.retryable && n < MAX_TRIES) {
            tries.set(errorId, n);
            console.warn(`[auto-analyze] Error ${errorId}: AI busy, trying again in ${RETRY_AFTER_MS / 1000}s (attempt ${n + 1} of ${MAX_TRIES})`);
            setTimeout(() => requeue(errorId), RETRY_AFTER_MS).unref?.();
          } else {
            tries.delete(errorId);
            console.warn(`[auto-analyze] Error ${errorId} not analysed: ${outcome.message} It can still be analysed on demand.`);
          }
        }
      } catch (err) {
        console.warn(`[auto-analyze] Error ${errorId} failed:`, (err as Error)?.message);
      }
      if (queue.length) await new Promise((r) => setTimeout(r, gapMs));
    }
  } finally {
    running = false;
  }
}

/** For the settings/status display and tests. */
export function autoAnalysisStatus() {
  const { perDay, severities } = settings();
  return { enabled: perDay > 0, perDay, severities, waiting: queue.length, running };
}
