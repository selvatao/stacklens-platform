import { createHash, randomBytes } from "crypto";
import { pool } from "../../database/db.js";
import { storage } from "../../database/database-storage.js";
import { LogParser } from "../log-parser.js";
import { logWatcher } from "../log-watcher.js";
import { classify, type ClassifiedError, type LineParser, type MinLevel } from "./classify.js";
import { publish, type LiveOutcome } from "./live-tail.js";
import type { DecodedBody } from "./decode.js";

export const SOURCE_KINDS = ["cloudwatch", "fluentbit", "generic"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export const MIN_LEVELS: MinLevel[] = ["warning", "error", "critical"];

export interface IngestSource {
  id: number;
  name: string;
  kind: SourceKind;
  tokenPrefix: string;
  minLevel: MinLevel;
  logFileId: number | null;
  isActive: boolean;
  createdAt: string;
  lastSeenAt: string | null;
  eventsReceived: number;
  errorsStored: number;
  lastError: string | null;
  /** Days to keep received errors; 0 keeps them forever. */
  retentionDays: number;
  errorsExpired: number;
  lastCleanupAt: string | null;
}

/** Retention for new sources, in days (0 = keep forever). */
export const DEFAULT_RETENTION_DAYS = (() => {
  const n = Number(process.env.INGEST_RETENTION_DAYS ?? 30);
  return Number.isInteger(n) && n >= 0 ? n : 30;
})();
export const MAX_RETENTION_DAYS = 3650;

export interface IngestResult {
  received: number;
  stored: number;
  /** Repeats of an error already stored in the last minute. */
  repeats: number;
  /** Lines that were not errors, or below the source's minimum level. */
  skipped: number;
  controlMessages: number;
}

export class IngestError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const MAX_EVENTS_PER_REQUEST = Number(process.env.INGEST_MAX_EVENTS_PER_REQUEST || 50_000);
const MAX_EVENTS_PER_MINUTE = Number(process.env.INGEST_MAX_EVENTS_PER_MINUTE || 120_000);
const REPEAT_WINDOW_MS = Number(process.env.INGEST_REPEAT_WINDOW_MS || 60_000);
/** Most live-feed events sent per request, so one burst cannot flood the Real-time page. */
const MAX_LIVE_EVENTS = 200;

const COLUMNS = `id, name, kind, token_prefix AS "tokenPrefix", min_level AS "minLevel", log_file_id AS "logFileId",
  is_active AS "isActive", created_at AS "createdAt", last_seen_at AS "lastSeenAt",
  events_received::float8 AS "eventsReceived", errors_stored::float8 AS "errorsStored", last_error AS "lastError",
  retention_days AS "retentionDays", errors_expired::float8 AS "errorsExpired", last_cleanup_at AS "lastCleanupAt"`;

// ---------- tokens ----------

export function newToken(): string {
  return `slk_${randomBytes(24).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// ---------- sources ----------

export async function listSources(): Promise<IngestSource[]> {
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ingest_sources ORDER BY created_at DESC`);
  return rows;
}

export async function createSource(input: {
  name: string;
  kind: SourceKind;
  minLevel: MinLevel;
  retentionDays?: number;
  userId?: number;
}) {
  const token = newToken();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Errors from a source are stored like the errors of an uploaded file, under this log_files row.
    const file = await client.query(
      `INSERT INTO log_files (filename, original_name, file_type, file_size, mime_type, uploaded_by, status, upload_timestamp)
       VALUES ($1, $2, 'stream', 0, 'application/x-ndjson', $3, 'completed', NOW()) RETURNING id`,
      [`stream-${input.name}`, `${input.name} (live source)`, input.userId ?? null],
    );
    const { rows } = await client.query(
      `INSERT INTO ingest_sources (name, kind, token_hash, token_prefix, min_level, log_file_id, created_by, retention_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLUMNS}`,
      [
        input.name,
        input.kind,
        hashToken(token),
        token.slice(0, 12),
        input.minLevel,
        file.rows[0].id,
        input.userId ?? null,
        input.retentionDays ?? DEFAULT_RETENTION_DAYS,
      ],
    );
    await client.query("COMMIT");
    return { source: rows[0] as IngestSource, token };
  } catch (err: any) {
    await client.query("ROLLBACK");
    if (err?.code === "23505") throw new IngestError(409, "A source with this name already exists");
    throw err;
  } finally {
    client.release();
  }
}

export async function updateSource(
  id: number,
  patch: { name?: string; minLevel?: MinLevel; isActive?: boolean; retentionDays?: number },
) {
  try {
    const { rows } = await pool.query(
      `UPDATE ingest_sources SET name = COALESCE($2, name), min_level = COALESCE($3, min_level),
         is_active = COALESCE($4, is_active), retention_days = COALESCE($5, retention_days), updated_at = NOW()
       WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, patch.name ?? null, patch.minLevel ?? null, patch.isActive ?? null, patch.retentionDays ?? null],
    );
    if (!rows[0]) throw new IngestError(404, "Source not found");
    return rows[0] as IngestSource;
  } catch (err: any) {
    if (err?.code === "23505") throw new IngestError(409, "A source with this name already exists");
    throw err;
  }
}

/** Replaces the token. The old one stops working at once. */
export async function rotateToken(id: number) {
  const token = newToken();
  const { rows } = await pool.query(
    `UPDATE ingest_sources SET token_hash = $2, token_prefix = $3, updated_at = NOW() WHERE id = $1 RETURNING ${COLUMNS}`,
    [id, hashToken(token), token.slice(0, 12)],
  );
  if (!rows[0]) throw new IngestError(404, "Source not found");
  return { source: rows[0] as IngestSource, token };
}

/** Removes the source and its token. Errors it already sent stay in error_logs. */
export async function deleteSource(id: number) {
  const { rowCount } = await pool.query(`DELETE FROM ingest_sources WHERE id = $1`, [id]);
  if (!rowCount) throw new IngestError(404, "Source not found");
}

export async function findSourceByToken(token: string): Promise<IngestSource | null> {
  if (!/^slk_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ingest_sources WHERE token_hash = $1`, [hashToken(token)]);
  return rows[0] ?? null;
}

export async function recordSourceError(id: number, message: string) {
  await pool.query(`UPDATE ingest_sources SET last_error = $2 WHERE id = $1`, [id, message.slice(0, 500)]).catch(() => {});
}

// ---------- intake ----------

let parserCache: { parser: LineParser; at: number } | null = null;

/** The same parser and error patterns that uploaded files use, refreshed every 5 minutes. */
async function getParser(): Promise<LineParser> {
  if (parserCache && Date.now() - parserCache.at < 5 * 60_000) return parserCache.parser;
  let patterns: any[] = [];
  try {
    patterns = await storage.getActiveErrorPatterns();
  } catch (err) {
    console.warn("[ingest] Could not load error patterns, using keyword detection only:", err);
  }
  parserCache = { parser: new LogParser(patterns), at: Date.now() };
  return parserCache.parser;
}

const minuteWindow = new Map<number, { start: number; count: number }>();
const recent = new Map<string, number>();

function checkRate(sourceId: number, n: number) {
  const now = Date.now();
  const w = minuteWindow.get(sourceId);
  if (!w || now - w.start >= 60_000) {
    minuteWindow.set(sourceId, { start: now, count: n });
    return;
  }
  if (w.count + n > MAX_EVENTS_PER_MINUTE) {
    throw new IngestError(429, `Rate limit: at most ${MAX_EVENTS_PER_MINUTE} events per minute per source`);
  }
  w.count += n;
}

function isRepeat(sourceId: number, fp: string, now: number): boolean {
  const key = `${sourceId}|${fp}`;
  const until = recent.get(key);
  if (until && until > now) return true;
  recent.set(key, now + REPEAT_WINDOW_MS);
  if (recent.size > 50_000) {
    for (const [k, t] of recent) if (t <= now) recent.delete(k);
  }
  return false;
}

/** Classifies a decoded batch, stores the errors and pushes them to the live feed. */
export async function ingest(source: IngestSource, body: DecodedBody): Promise<IngestResult> {
  const events = body.events;
  if (events.length > MAX_EVENTS_PER_REQUEST) {
    throw new IngestError(413, `Too many events in one request (max ${MAX_EVENTS_PER_REQUEST})`);
  }
  checkRate(source.id, events.length);

  const parser = await getParser();
  const now = Date.now();
  const errors: ClassifiedError[] = [];
  const errorIndex: number[] = [];
  const outcomes = new Map<number, LiveOutcome>();
  let repeats = 0;
  events.forEach((ev, i) => {
    const c = classify(ev, parser, source.minLevel);
    if (!c) return;
    if (isRepeat(source.id, c.fingerprint, now)) {
      repeats++;
      outcomes.set(i, { severity: c.severity, stored: "repeat" });
    } else {
      errors.push(c);
      errorIndex.push(i);
      outcomes.set(i, { severity: c.severity, stored: "stored" });
    }
  });

  // Reserve line numbers and update the counters in one statement.
  const { rows } = await pool.query(
    `UPDATE ingest_sources SET events_received = events_received + $2, errors_stored = errors_stored + $3,
       last_seen_at = NOW(), last_error = NULL
     WHERE id = $1 RETURNING errors_stored::float8 AS stored`,
    [source.id, events.length, errors.length],
  );
  const firstLine = (rows[0]?.stored ?? errors.length) - errors.length + 1;

  if (errors.length > 0 && source.logFileId) {
    const receivedAt = new Date();
    const stored = await storage.createErrorLogsBatch(
      errors.map((e, i) => ({
        fileId: source.logFileId!,
        lineNumber: firstLine + i,
        timestamp: e.timestamp ?? receivedAt,
        severity: e.severity,
        errorType: e.errorType,
        message: e.message,
        fullText: e.fullText,
        pattern: e.pattern,
        resolved: false,
      })) as any,
    );
    await updateFileTotals(source.logFileId, errors);
    stored.forEach((row: any, i: number) => {
      const o = outcomes.get(errorIndex[i]);
      if (o) o.errorId = row.id;
    });

    // Same event the file watcher sends: the Real-time page and the KPI analytics pick it up.
    stored.slice(0, MAX_LIVE_EVENTS).forEach((row: any, i: number) => {
      const e = errors[i];
      logWatcher.emit("error-detected", {
        file: `stream:${source.name}`,
        error: {
          id: row.id,
          lineNumber: row.lineNumber,
          timestamp: row.timestamp ?? e.timestamp,
          severity: e.severity,
          errorType: e.errorType,
          message: e.message,
          fullText: e.fullText,
        },
        source: { id: source.id, name: source.name, kind: source.kind },
        timestamp: new Date().toISOString(),
      });
    });
  }

  // Every line, not only errors, goes to the live view on the Real-time page (memory only).
  publish({ id: source.id, name: source.name }, events, outcomes);

  return {
    received: events.length,
    stored: errors.length,
    repeats,
    skipped: events.length - errors.length - repeats,
    controlMessages: body.controlMessages,
  };
}

async function updateFileTotals(fileId: number, errors: ClassifiedError[]) {
  const count = (s: string) => errors.filter((e) => e.severity === s).length;
  await pool.query(
    `UPDATE log_files SET total_errors = COALESCE(total_errors,0) + $2, critical_errors = COALESCE(critical_errors,0) + $3,
       high_errors = COALESCE(high_errors,0) + $4, medium_errors = COALESCE(medium_errors,0) + $5,
       low_errors = COALESCE(low_errors,0) + $6, analysis_timestamp = NOW()
     WHERE id = $1`,
    [fileId, errors.length, count("critical"), count("high"), count("medium"), count("low")],
  );
}

/** For tests. */
export function _resetIngestState() {
  minuteWindow.clear();
  recent.clear();
  parserCache = null;
}
