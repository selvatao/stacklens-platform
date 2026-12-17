/**
 * What fixed this kind of error before, so people (and the AI) start from a fix that worked here.
 *
 * Two sources:
 *  - people: earlier occurrences of the same error that someone marked resolved, with their note. Notes copied
 *    from resolving a whole incident are left out: they say what fixed the incident, which is often another
 *    error in it (a disk-full fix on a gateway timeout that just happened at the same time).
 *  - auto-heal: runbook actions that StackLens verified stopped this error
 *
 * "The same error" means the same fingerprint (service + type + message shape, for errors from log sources),
 * or, for errors from uploaded files, the same type and message.
 */
import { pool } from "../../database/db.js";
import { ACTION_LABELS, type HealAction } from "../heal/heal-service.js";

export interface PastFix {
  /** Stable id, e.g. "r42" or "h7". */
  key: string;
  kind: "person" | "auto_heal";
  /** What was done, in the resolver's words or the runbook action. */
  note: string;
  by?: string;
  at?: string;
  errorId: number;
}

export interface ResolutionState {
  resolved: boolean;
  note?: string;
  by?: string;
  at?: string;
}

const MAX_PERSON = 5;
const MAX_HEAL = 3;
export const MAX_NOTE = 2000;

function iso(v: unknown): string | undefined {
  if (!v) return undefined;
  const d = v instanceof Date ? v : new Date(String(v));
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Start of the note an error gets when its incident is resolved; such notes are about the incident, not the error. */
export const INCIDENT_NOTE_PREFIX = "Resolved with incident #";

export function incidentResolutionNote(incidentId: number, text: string): string {
  return `${INCIDENT_NOTE_PREFIX}${incidentId}: ${text}`;
}

/** Rows that count as "the same error" as cur, written as a SQL condition on e (candidate) and cur. */
const SAME_ERROR = `(
  (cur.fingerprint IS NOT NULL AND e.fingerprint = cur.fingerprint)
  OR (cur.fingerprint IS NULL AND e.error_type = cur.error_type AND e.message = cur.message)
)`;

export async function findPastFixes(errorId: number): Promise<PastFix[]> {
  try {
    const [people, heals] = await Promise.all([
      pool.query(
        `SELECT e.id, e.resolution_note, e.resolved_at, u.username
           FROM error_logs cur
           JOIN error_logs e ON e.id <> cur.id AND ${SAME_ERROR}
           LEFT JOIN users u ON u.id = e.resolved_by
          WHERE cur.id = $1 AND e.resolved IS TRUE AND COALESCE(btrim(e.resolution_note), '') <> ''
            AND e.resolution_note NOT LIKE $2
          ORDER BY e.resolved_at DESC NULLS LAST
          LIMIT ${MAX_PERSON}`,
        [errorId, `${INCIDENT_NOTE_PREFIX}%`],
      ),
      pool.query(
        `SELECT a.id, a.error_log_id, a.runbook_name, a.action, a.target, a.path, a.verified_at
           FROM error_logs cur
           JOIN error_logs e ON (e.id = cur.id OR ${SAME_ERROR})
           JOIN heal_actions a ON a.error_log_id = e.id
          WHERE cur.id = $1 AND a.status = 'fixed'
          ORDER BY a.verified_at DESC NULLS LAST
          LIMIT ${MAX_HEAL}`,
        [errorId],
      ),
    ]);

    const fixes: PastFix[] = people.rows.map((r: any) => ({
      key: `r${r.id}`,
      kind: "person",
      note: r.resolution_note.trim(),
      by: r.username ?? undefined,
      at: iso(r.resolved_at),
      errorId: r.id,
    }));
    for (const r of heals.rows as any[]) {
      const label = ACTION_LABELS[r.action as HealAction] ?? r.action;
      fixes.push({
        key: `h${r.id}`,
        kind: "auto_heal",
        note: `Auto-heal runbook "${r.runbook_name}": ${label} ${r.target}${r.path ? ` (${r.path})` : ""}; the error stopped afterwards`,
        at: iso(r.verified_at),
        errorId: r.error_log_id,
      });
    }
    return fixes;
  } catch (err) {
    console.warn("[past-fixes] Could not look up earlier fixes:", (err as Error)?.message);
    return [];
  }
}

export function pastFixesPrompt(fixes: PastFix[]): string {
  if (!fixes.length) return "";
  const lines = fixes.map((f) => {
    const when = f.at ? f.at.slice(0, 10) : "earlier";
    return f.kind === "person"
      ? `- ${when}, resolved by ${f.by ?? "a team member"}: ${f.note}`
      : `- ${when}: ${f.note}`;
  });
  return (
    `Fixes that worked before for this same error in this system (most recent first):\n${lines.join("\n")}\n` +
    `Treat these as strong evidence: build the resolution steps on them, say which one you are reusing, and only suggest something different if this occurrence clearly differs.`
  );
}

export async function getResolution(errorId: number): Promise<ResolutionState | null> {
  const { rows } = await pool.query(
    `SELECT e.resolved, e.resolution_note, e.resolved_at, u.username
       FROM error_logs e LEFT JOIN users u ON u.id = e.resolved_by WHERE e.id = $1`,
    [errorId],
  );
  const r = rows[0];
  if (!r) return null;
  return r.resolved
    ? { resolved: true, note: r.resolution_note ?? undefined, by: r.username ?? undefined, at: iso(r.resolved_at) }
    : { resolved: false };
}

export async function resolveError(errorId: number, userId: number | undefined, note: string): Promise<ResolutionState | null> {
  const { rowCount } = await pool.query(
    // resolved_at has no time zone; writing the app's Date (as the rest of the app does) keeps times consistent.
    `UPDATE error_logs SET resolved = TRUE, resolved_at = $4, resolved_by = $2, resolution_note = $3 WHERE id = $1`,
    [errorId, userId ?? null, note.trim().slice(0, MAX_NOTE) || null, new Date()],
  );
  return rowCount ? getResolution(errorId) : null;
}

export async function reopenError(errorId: number): Promise<ResolutionState | null> {
  // The note stays on record; it only counts as a past fix while the error is resolved.
  const { rowCount } = await pool.query(
    `UPDATE error_logs SET resolved = FALSE, resolved_at = NULL, resolved_by = NULL WHERE id = $1`,
    [errorId],
  );
  return rowCount ? getResolution(errorId) : null;
}
