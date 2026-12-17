import { createHash, randomBytes } from "crypto";
import { pool } from "../../database/db.js";
import { storage } from "../../database/database-storage.js";
import { LogParser } from "../log-parser.js";
import { logWatcher } from "../log-watcher.js";
import { classify, type ClassifiedError, type LineParser, type MinLevel } from "./classify.js";
import { publish, type LiveOutcome } from "./live-tail.js";
import { proposeForErrors } from "../heal/heal-service.js";
import { queueAutoAnalysis } from "../ai/auto-analyze.js";
import { trackIncidents } from "../incidents/incident-service.js";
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
  /** Occurrences of an error that is already saved and still recurring: counted on that row, not saved again. */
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
/**
 * An error that recurs within this many minutes of when it was last seen is counted on the row already
 * saved (occurrences, last_seen_at) instead of being saved again. After a quiet spell it is saved afresh.
 */
export const REPEAT_WINDOW_MINUTES = Math.max(1, Number(process.env.INGEST_REPEAT_WINDOW_MINUTES || 60));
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

export async function findSourceById(id: number): Promise<IngestSource | null> {
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ingest_sources WHERE id = $1`, [id]);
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

/** One distinct error in a batch: its first occurrence and how many times it appeared. */
export interface ErrorGroup {
  error: ClassifiedError;
  /** Set once the group is saved as a new error row. */
  savedId?: number;
  savedLine?: number;
  /** Positions in the batch, first occurrence first. */
  indexes: number[];
}

/** Groups a batch's errors by fingerprint, keeping arrival order. */
export function groupByFingerprint(errors: { index: number; error: ClassifiedError }[]): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  for (const { index, error } of errors) {
    const g = groups.get(error.fingerprint);
    if (g) g.indexes.push(index);
    else groups.set(error.fingerprint, { error, indexes: [index] });
  }
  return [...groups.values()];
}

/** One batch at a time per source in this process, so two batches cannot both save the same new error. */
const sourceQueues = new Map<number, Promise<unknown>>();
function serialised<T>(sourceId: number, fn: () => Promise<T>): Promise<T> {
  const prev = sourceQueues.get(sourceId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  sourceQueues.set(sourceId, next);
  next.finally(() => {
    if (sourceQueues.get(sourceId) === next) sourceQueues.delete(sourceId);
  }).catch(() => undefined);
  return next;
}

/** Unresolved errors of this source seen within the repeat window, by fingerprint. */
async function findRecurring(fileId: number, fingerprints: string[]): Promise<Map<string, number>> {
  if (fingerprints.length === 0) return new Map();
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (fingerprint) id, fingerprint FROM error_logs
      WHERE file_id = $1 AND fingerprint = ANY($2::text[]) AND resolved IS NOT TRUE
        AND COALESCE(last_seen_at, created_at) > NOW() - make_interval(mins => $3)
      ORDER BY fingerprint, id DESC`,
    [fileId, fingerprints, REPEAT_WINDOW_MINUTES],
  );
  return new Map(rows.map((r: any) => [r.fingerprint as string, r.id as number]));
}

/** Adds occurrences to rows already saved, or sets them on rows just saved, and marks them seen now. */
async function recordOccurrences(updates: { id: number; add: number; fingerprint: string; service?: string }[], fresh: boolean) {
  if (updates.length === 0) return;
  await pool.query(
    `UPDATE error_logs e SET
        occurrences = ${fresh ? "v.n" : "e.occurrences + v.n"},
        fingerprint = v.fp,
        service = COALESCE(NULLIF(v.svc, ''), e.service),
        last_seen_at = NOW()
      FROM unnest($1::int[], $2::int[], $3::text[], $4::text[]) AS v(id, n, fp, svc)
      WHERE e.id = v.id`,
    [updates.map((u) => u.id), updates.map((u) => u.add), updates.map((u) => u.fingerprint), updates.map((u) => u.service ?? "")],
  );
}

/**
 * The checks made when a batch arrives, before it is queued or processed: size and per-source rate.
 * Throws IngestError (413/429) so the sender is told straight away, not after a queued job fails.
 */
export function admitBatch(source: IngestSource, eventCount: number) {
  if (eventCount > MAX_EVENTS_PER_REQUEST) {
    throw new IngestError(413, `Too many events in one request (max ${MAX_EVENTS_PER_REQUEST})`);
  }
  checkRate(source.id, eventCount);
}

/** Admits and processes a batch in this request (used when no queue is set up). */
export async function ingest(source: IngestSource, body: DecodedBody): Promise<IngestResult> {
  admitBatch(source, body.events.length);
  return processBatch(source, body);
}

/** Classifies an admitted batch, stores the errors and pushes them to the live feed. */
export async function processBatch(source: IngestSource, body: DecodedBody): Promise<IngestResult> {
  const events = body.events;
  const parser = await getParser();
  const classified: { index: number; error: ClassifiedError }[] = [];
  events.forEach((ev, i) => {
    const c = classify(ev, parser, source.minLevel);
    if (c) classified.push({ index: i, error: c });
  });
  const groups = groupByFingerprint(classified);
  const outcomes = new Map<number, LiveOutcome>();

  const newGroups = await serialised(source.id, async () => {
    const recurring = source.logFileId ? await findRecurring(source.logFileId, groups.map((g) => g.error.fingerprint)) : new Map();
    const fresh = groups.filter((g) => !recurring.has(g.error.fingerprint));

    // Still-recurring errors: count them on the row already saved.
    const known = groups.filter((g) => recurring.has(g.error.fingerprint));
    await recordOccurrences(
      known.map((g) => ({ id: recurring.get(g.error.fingerprint)!, add: g.indexes.length, fingerprint: g.error.fingerprint })),
      false,
    );
    for (const g of known) {
      for (const i of g.indexes) outcomes.set(i, { severity: g.error.severity, stored: "repeat", errorId: recurring.get(g.error.fingerprint) });
    }

    // Reserve line numbers and update the counters in one statement.
    const { rows } = await pool.query(
      `UPDATE ingest_sources SET events_received = events_received + $2, errors_stored = errors_stored + $3,
         last_seen_at = NOW(), last_error = NULL
       WHERE id = $1 RETURNING errors_stored::float8 AS stored`,
      [source.id, events.length, fresh.length],
    );
    const firstLine = (rows[0]?.stored ?? fresh.length) - fresh.length + 1;

    if (fresh.length > 0 && source.logFileId) {
      const receivedAt = new Date();
      const stored = await storage.createErrorLogsBatch(
        fresh.map(({ error: e }, i) => ({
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
      await recordOccurrences(
        stored.map((row: any, i: number) => ({
          id: row.id,
          add: fresh[i].indexes.length,
          fingerprint: fresh[i].error.fingerprint,
          service: fresh[i].error.service,
        })),
        true,
      );
      await updateFileTotals(source.logFileId, fresh.map((g) => g.error));
      stored.forEach((row: any, i: number) => {
        const [first, ...rest] = fresh[i].indexes;
        outcomes.set(first, { severity: fresh[i].error.severity, stored: "stored", errorId: row.id });
        for (const r of rest) outcomes.set(r, { severity: fresh[i].error.severity, stored: "repeat", errorId: row.id });
        fresh[i].savedId = row.id;
        fresh[i].savedLine = row.lineNumber ?? row.line_number;
      });
    }
    return fresh;
  });

  // Same event the file watcher sends: the Real-time page and the KPI analytics pick it up. Once per saved error.
  newGroups.filter((g) => g.savedId).slice(0, MAX_LIVE_EVENTS).forEach((g) => {
    const e = g.error;
    logWatcher.emit("error-detected", {
      file: `stream:${source.name}`,
      error: {
        id: g.savedId,
        lineNumber: g.savedLine,
        timestamp: e.timestamp ?? new Date(),
        severity: e.severity,
        errorType: e.errorType,
        message: e.message,
        fullText: e.fullText,
      },
      source: { id: source.id, name: source.name, kind: source.kind },
      timestamp: new Date().toISOString(),
    });
  });

  // Every line, not only errors, goes to the live view on the Real-time page (memory only).
  publish({ id: source.id, name: source.name }, events, outcomes);

  // Auto-heal: propose any runbook that matches these errors, new or recurring. Runs after the reply is
  // decided so shippers are never slowed down or failed by it.
  const healCandidates = groups.flatMap((g) => {
    const errorId = outcomes.get(g.indexes[0])?.errorId;
    return errorId ? [{ errorId, message: g.error.message, service: g.error.service }] : [];
  });
  proposeForErrors(healCandidates).catch((err) => console.error("[heal] could not propose actions:", err));

  // Serious errors that happen close together, across services, are grouped into an incident (rule-based).
  const touches = groups.flatMap((g) => {
    const errorId = outcomes.get(g.indexes[0])?.errorId;
    return errorId ? [{ errorId, severity: g.error.severity, at: g.error.timestamp ?? new Date(), count: g.indexes.length }] : [];
  });
  trackIncidents(touches).catch((err) => console.error("[incidents] could not record:", err?.message ?? err));

  // New serious errors get their AI suggestion in the background (limited per day; see auto-analyze.ts).
  queueAutoAnalysis(newGroups.flatMap((g) => (g.savedId ? [{ errorId: g.savedId, severity: g.error.severity }] : [])));

  return {
    received: events.length,
    stored: newGroups.filter((g) => g.savedId).length,
    repeats: classified.length - newGroups.length,
    skipped: events.length - classified.length,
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
  sourceQueues.clear();
  parserCache = null;
}
