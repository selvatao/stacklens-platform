/**
 * What the AI is told about where and how often an error happened, beyond the error line itself.
 *
 * For errors that came in through a log source this adds the source (CloudWatch, containers, HTTP sender),
 * the service, how many times it has happened and over what period, the log lines from the same service just
 * before it, and any auto-heal runbook already set up for it. Errors from uploaded files get only the counts.
 *
 * Everything here is best effort: a failed lookup leaves that part out rather than failing the suggestion.
 */
import { parseStackTrace, stackForPrompt } from "@shared/stack-trace";
import { pool } from "../../database/db.js";
import { linesBefore } from "../ingest/live-tail.js";
import { ACTION_LABELS, matchingRunbooks } from "../heal/heal-service.js";

const NEARBY_LINES = 15;
const MAX_LINE = 300;

const KIND_LABELS: Record<string, string> = {
  cloudwatch: "AWS CloudWatch Logs",
  fluentbit: "container logs (Docker via Fluent Bit)",
  generic: "an application sending logs over HTTP",
};

export interface ErrorContext {
  source?: { name: string; kind: string; label: string };
  service?: string;
  logGroup?: string;
  occurrences: number;
  firstSeen?: string;
  lastSeen?: string;
  nearbyLines: { time: string; level: string; message: string }[];
  runbooks: { name: string; action: string }[];
  /** Top frames of the error's stack trace, when it has one, as prompt text. */
  stack?: string;
}

function iso(value: unknown): string | undefined {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(String(value));
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}

export async function buildErrorContext(errorId: number, message: string): Promise<ErrorContext> {
  const ctx: ErrorContext = { occurrences: 1, nearbyLines: [], runbooks: [] };

  try {
    const { rows } = await pool.query(
      `SELECT e.occurrences, e.full_text, e.created_at, e.last_seen_at, e.fingerprint, e.service, s.name AS source_name, s.kind AS source_kind
         FROM error_logs e LEFT JOIN ingest_sources s ON s.log_file_id = e.file_id
        WHERE e.id = $1`,
      [errorId],
    );
    const row = rows[0];
    if (row) {
      ctx.occurrences = Number(row.occurrences) || 1;
      ctx.stack = stackForPrompt(parseStackTrace(row.full_text)) || undefined;
      ctx.firstSeen = iso(row.created_at);
      ctx.lastSeen = iso(row.last_seen_at) ?? ctx.firstSeen;
      if (row.source_name) {
        ctx.source = { name: row.source_name, kind: row.source_kind, label: KIND_LABELS[row.source_kind] ?? row.source_kind };
        // Stored since the service column was added; older rows: fingerprints are "service|errorType|message shape".
        const service = row.service || (typeof row.fingerprint === "string" ? row.fingerprint.split("|")[0] : "");
        if (service) ctx.service = service;
      }
    }
  } catch (err) {
    console.warn("[ai-context] Could not look up where the error came from:", (err as Error)?.message);
  }

  if (ctx.source) {
    const lines = linesBefore(errorId, NEARBY_LINES);
    ctx.nearbyLines = lines.map((l) => ({
      time: l.time,
      level: l.level,
      message: l.message.length > MAX_LINE ? `${l.message.slice(0, MAX_LINE)}…` : l.message,
    }));
    ctx.logGroup = [...lines].reverse().find((l) => l.logGroup)?.logGroup;

    try {
      ctx.runbooks = (await matchingRunbooks({ message, service: ctx.service })).map((rb) => ({
        name: rb.name,
        action: `${ACTION_LABELS[rb.action]} ${rb.target}${rb.path ? ` (${rb.path})` : ""}`,
      }));
    } catch (err) {
      console.warn("[ai-context] Could not check auto-heal runbooks:", (err as Error)?.message);
    }
  }

  return ctx;
}

/** The context as a prompt section. Empty when there is nothing beyond the error line. */
export function contextPrompt(ctx: ErrorContext): string {
  const parts: string[] = [];
  if (ctx.source) {
    parts.push(`Source: ${ctx.source.label} (log source "${ctx.source.name}")`);
    if (ctx.service) parts.push(`Service / container: ${ctx.service}`);
    if (ctx.logGroup) parts.push(`Log group: ${ctx.logGroup}`);
  }
  if (ctx.occurrences > 1) {
    parts.push(`Occurrences: ${ctx.occurrences} times between ${ctx.firstSeen ?? "?"} and ${ctx.lastSeen ?? "?"} (UTC) — this is recurring, not a one-off`);
  } else if (ctx.firstSeen) {
    parts.push(`Occurrences: once, at ${ctx.firstSeen} (UTC)`);
  }
  if (ctx.nearbyLines.length) {
    parts.push(
      `Log lines from the same ${ctx.service ? "service" : "source"} just before the error (oldest first):\n` +
        ctx.nearbyLines.map((l) => `[${l.time}] ${l.level.toUpperCase()} ${l.message}`).join("\n"),
    );
  }
  if (ctx.stack) parts.push(ctx.stack);
  if (ctx.runbooks.length) {
    parts.push(
      `An approved auto-heal runbook already exists for this error in StackLens: ${ctx.runbooks.map((r) => `"${r.name}" (${r.action})`).join("; ")}. ` +
        `Mention it as the first resolution step ("Approve the auto-heal action …"), then explain how to fix the underlying cause.`,
    );
  }
  return parts.length ? `Where and how often it happened:\n${parts.join("\n")}` : "";
}
