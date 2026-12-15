/**
 * Retention for errors received through /api/ingest/logs.
 *
 * Each source keeps its errors for retention_days (0 = forever), counted from when StackLens last received them
 * (error_logs.last_seen_at, else created_at), so a backfill of old logs is not deleted on arrival and an error that
 * keeps recurring is kept. Uploaded files are never touched:
 * only rows under a source's own log_files row are deleted.
 *
 * Errors that people or the AI have worked on are kept: those with an AI analysis, a response evaluation or
 * suggestion feedback. Those are training data. Their search embeddings are derived data and go with the error.
 *
 * Deletes run in small batches, each in its own short transaction, with SKIP LOCKED so two API instances
 * running the job at once do not block each other.
 */
import { pool } from "../../database/db.js";

const BATCH_SIZE = Number(process.env.INGEST_RETENTION_BATCH || 2000);
/** Upper bound per source per run, so one run cannot hold the database for long; the rest goes next run. */
const MAX_PER_SOURCE_PER_RUN = Number(process.env.INGEST_RETENTION_MAX_PER_RUN || 200000);
const INTERVAL_MIN = Number(process.env.INGEST_RETENTION_INTERVAL_MINUTES || 60);
const FIRST_RUN_DELAY_MS = 2 * 60 * 1000;

/**
 * Indexes the job needs. Without them every deleted error makes Postgres scan the tables that reference it.
 * Built CONCURRENTLY so writes keep flowing; run here, in the background, rather than at startup,
 * because building them on a large error_logs table could hold up the server start.
 */
const INDEXES = [
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS error_logs_file_id_created_at_idx ON error_logs (file_id, created_at)`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS error_logs_file_id_fingerprint_idx ON error_logs (file_id, fingerprint) WHERE fingerprint IS NOT NULL`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS error_embeddings_error_id_idx ON error_embeddings (error_id)`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_analysis_results_error_log_id_idx ON ai_analysis_results (error_log_id)`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS suggestion_feedback_error_id_idx ON suggestion_feedback (error_id)`,
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_response_evaluations_error_id_idx ON ai_response_evaluations (error_id)`,
];

let indexesReady: Promise<void> | null = null;

export function ensureRetentionIndexes(): Promise<void> {
  if (!indexesReady) {
    indexesReady = (async () => {
      for (const sql of INDEXES) {
        try {
          await pool.query(sql);
        } catch (err: any) {
          // A missing table (an older database) only means there is nothing to protect there.
          if (err?.code !== "42P01") console.warn("[ingest retention] could not create index:", err?.message ?? err);
        }
      }
    })();
  }
  return indexesReady;
}

export interface SourceCleanup {
  sourceId: number;
  name: string;
  retentionDays: number;
  deleted: number;
  /**
   * Older than the limit and still stored after this run: kept because they have analysis, evaluations
   * or feedback, or left for the next run when the per-run cap was reached.
   */
  stillOlder: number;
}

/** Deletes expired errors of one source. Returns how many were deleted. */
async function cleanSource(src: { id: number; logFileId: number; retentionDays: number }): Promise<number> {
  let total = 0;
  while (total < MAX_PER_SOURCE_PER_RUN) {
    const client = await pool.connect();
    let deleted = 0;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '5s'");
      const { rows: ids } = await client.query(
        `SELECT e.id FROM error_logs e
          WHERE e.file_id = $1
            AND e.created_at < NOW() - make_interval(days => $2)
            AND COALESCE(e.last_seen_at, e.created_at) < NOW() - make_interval(days => $2)
            AND NOT EXISTS (SELECT 1 FROM ai_analysis_results a WHERE a.error_log_id = e.id)
            AND NOT EXISTS (SELECT 1 FROM ai_response_evaluations v WHERE v.error_id = e.id)
            AND NOT EXISTS (SELECT 1 FROM suggestion_feedback f WHERE f.error_id = e.id)
          ORDER BY e.id
          LIMIT $3
          FOR UPDATE SKIP LOCKED`,
        [src.logFileId, src.retentionDays, Math.min(BATCH_SIZE, MAX_PER_SOURCE_PER_RUN - total)],
      );
      if (ids.length === 0) {
        await client.query("COMMIT");
        break;
      }
      const idList = ids.map((r) => r.id);
      await client.query(`DELETE FROM error_embeddings WHERE error_id = ANY($1::int[])`, [idList]);
      const { rows: bySeverity } = await client.query(
        `WITH d AS (DELETE FROM error_logs WHERE id = ANY($1::int[]) RETURNING severity)
         SELECT severity, COUNT(*)::int AS n FROM d GROUP BY severity`,
        [idList],
      );
      const n = (sev: string) => bySeverity.find((r) => r.severity === sev)?.n ?? 0;
      deleted = bySeverity.reduce((sum, r) => sum + r.n, 0);
      // Keep the file's totals in step with what is left.
      await client.query(
        `UPDATE log_files SET
           total_errors = GREATEST(COALESCE(total_errors, 0) - $2, 0),
           critical_errors = GREATEST(COALESCE(critical_errors, 0) - $3, 0),
           high_errors = GREATEST(COALESCE(high_errors, 0) - $4, 0),
           medium_errors = GREATEST(COALESCE(medium_errors, 0) - $5, 0),
           low_errors = GREATEST(COALESCE(low_errors, 0) - $6, 0)
         WHERE id = $1`,
        [src.logFileId, deleted, n("critical"), n("high"), n("medium"), n("low")],
      );
      await client.query(`UPDATE ingest_sources SET errors_expired = errors_expired + $2 WHERE id = $1`, [src.id, deleted]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    total += deleted;
    if (deleted < BATCH_SIZE) break;
  }
  return total;
}

async function countOlder(src: { logFileId: number; retentionDays: number }): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM error_logs e
      WHERE e.file_id = $1 AND e.created_at < NOW() - make_interval(days => $2)
            AND COALESCE(e.last_seen_at, e.created_at) < NOW() - make_interval(days => $2)`,
    [src.logFileId, src.retentionDays],
  );
  return rows[0]?.n ?? 0;
}

/** One pass over every source with a retention limit. */
export async function runRetention(): Promise<SourceCleanup[]> {
  await ensureRetentionIndexes();
  const { rows: sources } = await pool.query(
    `SELECT id, name, log_file_id AS "logFileId", retention_days AS "retentionDays"
       FROM ingest_sources WHERE retention_days > 0 AND log_file_id IS NOT NULL ORDER BY id`,
  );
  const results: SourceCleanup[] = [];
  for (const src of sources) {
    try {
      const deleted = await cleanSource(src);
      const stillOlder = await countOlder(src);
      await pool.query(`UPDATE ingest_sources SET last_cleanup_at = NOW() WHERE id = $1`, [src.id]);
      results.push({ sourceId: src.id, name: src.name, retentionDays: src.retentionDays, deleted, stillOlder });
    } catch (err: any) {
      console.error(`[ingest retention] source ${src.name}:`, err?.message ?? err);
    }
  }
  const deleted = results.reduce((s, r) => s + r.deleted, 0);
  if (deleted > 0) console.log(`🧹 [ingest retention] removed ${deleted} expired errors from ${results.filter((r) => r.deleted).length} source(s)`);
  return results;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

/** Starts the hourly job (INGEST_RETENTION_INTERVAL_MINUTES; 0 turns it off). Safe to call once at startup. */
export function startRetentionJob(): void {
  if (timer || INTERVAL_MIN <= 0) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runRetention();
    } catch (err: any) {
      console.error("[ingest retention] run failed:", err?.message ?? err);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, FIRST_RUN_DELAY_MS).unref();
  timer = setInterval(tick, INTERVAL_MIN * 60 * 1000);
  timer.unref();
}
