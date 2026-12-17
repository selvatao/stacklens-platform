/**
 * Incidents: serious errors from log sources that happen close together are grouped into one incident, so
 * a single failure that shows up as several errors across services is seen as one problem, in the order
 * the errors first appeared.
 *
 * Grouping is rule-based (no AI):
 *  - a new error at one of INCIDENT_SEVERITIES (default critical,high) joins the ongoing incident that last
 *    gained a new error within INCIDENT_JOIN_MINUTES (default 5), or starts a new incident
 *  - repeats of an error keep its own incident ongoing; an incident ends once none of its errors has occurred
 *    for INCIDENT_QUIET_MINUTES (default 10)
 *  - members are ordered by when they first occurred in the incident (log time), so the first one is
 *    where the trouble started
 * Only incidents with at least two different errors are listed; one error on its own is just an error.
 *
 * The AI explanation (first failure vs knock-on effects vs unrelated) runs only when someone asks for it,
 * and is saved; see explainIncident.
 */
import { incidentResolutionNote } from "../ai/past-fixes.js";
import { pool } from "../../database/db.js";
import { aiService } from "../ai-service.js";
import { findRiskyCommands } from "../ai/suggestion-checks.js";

export const MIN_MEMBERS = 2;

function settings() {
  return {
    quietMinutes: Math.max(1, Number(process.env.INCIDENT_QUIET_MINUTES || 10)),
    joinMinutes: Math.max(1, Number(process.env.INCIDENT_JOIN_MINUTES || 5)),
    severities: (process.env.INCIDENT_SEVERITIES || "critical,high").split(",").map((s) => s.trim().toLowerCase()),
  };
}

export class IncidentError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface IncidentTouch {
  errorId: number;
  severity: string;
  /** When it was logged (falls back to when it arrived). */
  at: Date;
  /** How many times it occurred in this batch. */
  count: number;
}

/** Merges touches of the same error: earliest time, summed count. Exported for tests. */
export function mergeTouches(touches: IncidentTouch[], severities: string[]): IncidentTouch[] {
  const byId = new Map<number, IncidentTouch>();
  for (const t of touches) {
    if (!severities.includes(t.severity.toLowerCase())) continue;
    const at = isNaN(t.at.getTime()) ? new Date() : t.at;
    const seen = byId.get(t.errorId);
    if (!seen) byId.set(t.errorId, { ...t, at });
    else {
      seen.count += t.count;
      if (at < seen.at) seen.at = at;
    }
  }
  return [...byId.values()];
}

/**
 * Records serious errors from one intake batch. An error already in an ongoing incident keeps that incident
 * going. A new error joins the ongoing incident that last gained a new error within the join window, or
 * starts a new incident, so a problem that begins long after an earlier one is not lumped into it.
 */
export async function trackIncidents(touches: IncidentTouch[]): Promise<number[]> {
  const { quietMinutes, joinMinutes, severities } = settings();
  const items = mergeTouches(touches, severities);
  if (items.length === 0) return [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One writer at a time, so two sources reporting at once do not start two incidents.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('stacklens-incidents'))`);

    // Ongoing incidents these errors already belong to.
    const { rows: known } = await client.query(
      `SELECT DISTINCT ON (ie.error_log_id) ie.error_log_id AS "errorId", i.id
         FROM log_incident_errors ie JOIN log_incidents i ON i.id = ie.incident_id
        WHERE ie.error_log_id = ANY($1::int[]) AND i.status = 'ongoing'
          AND i.last_seen_at > NOW() - make_interval(mins => $2)
        ORDER BY ie.error_log_id, i.id DESC`,
      [items.map((i) => i.errorId), quietMinutes],
    );
    const home = new Map<number, number>(known.map((r: any) => [r.errorId, r.id]));
    const fresh = items.filter((i) => !home.has(i.errorId));

    if (fresh.length) {
      const { rows: open } = await client.query(
        `SELECT id FROM log_incidents
          WHERE status = 'ongoing' AND last_seen_at > NOW() - make_interval(mins => $1)
            AND last_joined_at > NOW() - make_interval(mins => $2)
          ORDER BY last_joined_at DESC LIMIT 1`,
        [quietMinutes, joinMinutes],
      );
      let target: number = open[0]?.id;
      if (!target) {
        const minAt = new Date(Math.min(...fresh.map((i) => i.at.getTime())));
        const { rows } = await client.query(
          `INSERT INTO log_incidents (status, started_at, last_seen_at, last_joined_at)
           VALUES ('ongoing', LEAST($1::timestamptz, NOW()), NOW(), NOW()) RETURNING id`,
          [minAt],
        );
        target = rows[0].id;
      }
      for (const f of fresh) home.set(f.errorId, target);
    }

    const byIncident = new Map<number, IncidentTouch[]>();
    for (const item of items) {
      const id = home.get(item.errorId)!;
      byIncident.set(id, [...(byIncident.get(id) ?? []), item]);
    }
    for (const [incidentId, group] of byIncident) {
      const { rows: upserted } = await client.query(
        `INSERT INTO log_incident_errors (incident_id, error_log_id, first_seen_at, last_seen_at, occurrences)
         SELECT $1, v.id, LEAST(v.at, NOW()), NOW(), v.n
           FROM unnest($2::int[], $3::timestamptz[], $4::int[]) AS v(id, at, n)
         ON CONFLICT (incident_id, error_log_id) DO UPDATE SET
           last_seen_at = NOW(),
           occurrences = log_incident_errors.occurrences + EXCLUDED.occurrences
         RETURNING (xmax = 0) AS inserted`,
        [incidentId, group.map((i) => i.errorId), group.map((i) => i.at), group.map((i) => i.count)],
      );
      const joined = upserted.some((r: any) => r.inserted);
      const minAt = new Date(Math.min(...group.map((i) => i.at.getTime())));
      await client.query(
        `UPDATE log_incidents SET last_seen_at = NOW()
           ${joined ? ", last_joined_at = NOW(), started_at = LEAST(started_at, $2::timestamptz)" : ""}
         WHERE id = $1`,
        joined ? [incidentId, minAt] : [incidentId],
      );
    }
    await client.query("COMMIT");
    const ids = [...byIncident.keys()];
    // Slack alerts run after the data is saved, and never hold up intake.
    import("./incident-alerts.js")
      .then(({ alertIncidents }) => alertIncidents(ids))
      .catch((err) => console.warn("[incidents] alert failed:", err?.message ?? err));
    return ids;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Marks incidents ended once none of their errors has occurred for the quiet period. */
export async function endQuietIncidents(): Promise<number> {
  const { quietMinutes } = settings();
  const { rows } = await pool.query(
    `UPDATE log_incidents SET status = 'ended', ended_at = last_seen_at
      WHERE status = 'ongoing' AND last_seen_at < NOW() - make_interval(mins => $1)
      RETURNING id`,
    [quietMinutes],
  );
  if (rows.length) {
    const { alertIncidentClosed } = await import("./incident-alerts.js");
    for (const r of rows) await alertIncidentClosed(r.id, "ended").catch((err) => console.warn("[incidents] alert failed:", err?.message));
  }
  return rows.length;
}

export function startIncidentJob(intervalMs = 60_000) {
  const tick = () => endQuietIncidents().catch((err) => console.warn("[incidents] could not end quiet incidents:", err?.message));
  tick();
  return setInterval(tick, intervalMs);
}

// ---------- reading ----------

export interface IncidentMember {
  errorId: number;
  message: string;
  service: string | null;
  severity: string;
  errorType: string;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrences: number;
  resolved: boolean;
  aiRootCause?: string;
}

export interface IncidentSummary {
  id: number;
  status: "ongoing" | "ended" | "resolved";
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  members: number;
  services: string[];
  first: { errorId: number; message: string; service: string | null } | null;
  explained: boolean;
}

const LIST_SQL = `
  SELECT i.id, i.status, i.started_at AS "startedAt", i.last_seen_at AS "lastSeenAt", i.ended_at AS "endedAt",
         (i.ai_summary IS NOT NULL) AS explained,
         m.members, m.services, f.error_id AS "firstId", f.message AS "firstMessage", f.service AS "firstService"
    FROM log_incidents i
    JOIN LATERAL (
      SELECT COUNT(*)::int AS members,
             COALESCE(array_agg(DISTINCT e.service) FILTER (WHERE e.service IS NOT NULL), '{}') AS services
        FROM log_incident_errors ie JOIN error_logs e ON e.id = ie.error_log_id
       WHERE ie.incident_id = i.id
    ) m ON TRUE
    LEFT JOIN LATERAL (
      SELECT e.id AS error_id, e.message, e.service
        FROM log_incident_errors ie JOIN error_logs e ON e.id = ie.error_log_id
       WHERE ie.incident_id = i.id
       ORDER BY ie.first_seen_at, e.id LIMIT 1
    ) f ON TRUE`;

function toSummary(r: any): IncidentSummary {
  return {
    id: r.id,
    status: r.status,
    startedAt: new Date(r.startedAt).toISOString(),
    lastSeenAt: new Date(r.lastSeenAt).toISOString(),
    endedAt: r.endedAt ? new Date(r.endedAt).toISOString() : null,
    members: r.members,
    services: r.services ?? [],
    first: r.firstId ? { errorId: r.firstId, message: r.firstMessage, service: r.firstService } : null,
    explained: !!r.explained,
  };
}

export async function listIncidents(opts: { status?: string; limit?: number } = {}): Promise<IncidentSummary[]> {
  const params: any[] = [MIN_MEMBERS, Math.min(Math.max(opts.limit ?? 50, 1), 200)];
  let where = `WHERE m.members >= $1`;
  if (opts.status && ["ongoing", "ended", "resolved"].includes(opts.status)) {
    params.push(opts.status);
    where += ` AND i.status = $3`;
  }
  const { rows } = await pool.query(`${LIST_SQL} ${where} ORDER BY i.last_seen_at DESC LIMIT $2`, params);
  return rows.map(toSummary);
}

export async function getIncident(id: number) {
  const { rows } = await pool.query(`${LIST_SQL} WHERE i.id = $1`, [id]);
  if (!rows[0]) throw new IncidentError(404, "Incident not found");
  const { rows: extra } = await pool.query(
    `SELECT i.ai_summary, i.summarized_at, i.summarized_members, i.resolved_at, i.resolution_note, u.username AS resolved_by
       FROM log_incidents i LEFT JOIN users u ON u.id = i.resolved_by WHERE i.id = $1`,
    [id],
  );
  const { rows: members } = await pool.query(
    `SELECT e.id AS "errorId", e.message, e.service, e.severity, e.error_type AS "errorType",
            ie.first_seen_at AS "firstSeenAt", ie.last_seen_at AS "lastSeenAt", ie.occurrences,
            COALESCE(e.resolved, FALSE) AS resolved, e.ai_suggestion AS "aiSuggestion"
       FROM log_incident_errors ie JOIN error_logs e ON e.id = ie.error_log_id
      WHERE ie.incident_id = $1
      ORDER BY ie.first_seen_at, e.id`,
    [id],
  );
  const x = extra[0] ?? {};
  let explanation: any = null;
  try {
    explanation = x.ai_summary ? JSON.parse(x.ai_summary) : null;
  } catch {
    explanation = null;
  }
  return {
    ...toSummary(rows[0]),
    members: members.map(toMember),
    explanation,
    explainedAt: x.summarized_at ? new Date(x.summarized_at).toISOString() : null,
    explainedMembers: x.summarized_members ?? 0,
    resolution: x.resolved_at
      ? { at: new Date(x.resolved_at).toISOString(), by: x.resolved_by ?? undefined, note: x.resolution_note ?? undefined }
      : null,
  };
}

function toMember(r: any): IncidentMember {
  let aiRootCause: string | undefined;
  try {
    const s = r.aiSuggestion ? JSON.parse(r.aiSuggestion) : null;
    if (s && s.provider !== "fallback" && typeof s.rootCause === "string") aiRootCause = s.rootCause;
  } catch {
    /* not JSON: ignore */
  }
  return {
    errorId: r.errorId,
    message: r.message,
    service: r.service ?? null,
    severity: r.severity,
    errorType: r.errorType,
    firstSeenAt: new Date(r.firstSeenAt).toISOString(),
    lastSeenAt: new Date(r.lastSeenAt).toISOString(),
    occurrences: r.occurrences,
    resolved: !!r.resolved,
    aiRootCause,
  };
}

/** The most recent listed incident (2+ errors) that this error belongs to, if any. */
export async function incidentForError(errorId: number): Promise<IncidentSummary | null> {
  const { rows } = await pool.query(
    `${LIST_SQL}
      WHERE m.members >= $2 AND i.id IN (SELECT incident_id FROM log_incident_errors WHERE error_log_id = $1)
      ORDER BY i.last_seen_at DESC LIMIT 1`,
    [errorId, MIN_MEMBERS],
  );
  return rows[0] ? toSummary(rows[0]) : null;
}

// ---------- resolving ----------

/**
 * Marks the incident resolved and its still-open errors resolved with the same note, so the note shows as a
 * past fix the next time any of those errors appears.
 */
export async function resolveIncident(id: number, userId: number | undefined, note: string) {
  const text = note.trim().slice(0, 2000);
  if (!text) throw new IncidentError(400, "Say what fixed it, so the next person can reuse it");
  const { rowCount } = await pool.query(
    `UPDATE log_incidents SET status = 'resolved', resolved_at = NOW(), resolved_by = $2, resolution_note = $3,
       ended_at = COALESCE(ended_at, NOW())
     WHERE id = $1`,
    [id, userId ?? null, text],
  );
  if (!rowCount) throw new IncidentError(404, "Incident not found");
  await pool.query(
    `UPDATE error_logs SET resolved = TRUE, resolved_at = $3, resolved_by = $2, resolution_note = $4
      WHERE resolved IS NOT TRUE AND id IN (SELECT error_log_id FROM log_incident_errors WHERE incident_id = $1)`,
    [id, userId ?? null, new Date(), incidentResolutionNote(id, text)],
  );
  import("./incident-alerts.js")
    .then(({ alertIncidentClosed }) => alertIncidentClosed(id, "resolved"))
    .catch((err) => console.warn("[incidents] alert failed:", err?.message ?? err));
  return getIncident(id);
}

// ---------- AI explanation (on request only) ----------

const MAX_MEMBERS_IN_PROMPT = 25;

/** Exported for tests. */
export function explainPrompt(members: IncidentMember[]): string {
  const start = members.length ? new Date(members[0].firstSeenAt).getTime() : 0;
  const lines = members.slice(0, MAX_MEMBERS_IN_PROMPT).map((m) => {
    const offset = Math.round((new Date(m.firstSeenAt).getTime() - start) / 1000);
    const known = m.aiRootCause ? `\n    Earlier analysis of this error alone: ${m.aiRootCause.slice(0, 300)}` : "";
    return `- errorId ${m.errorId} | +${offset}s | service ${m.service ?? "unknown"} | ${m.severity} ${m.errorType} | ×${m.occurrences} | ${m.message.slice(0, 300)}${known}`;
  });
  return `You are an SRE looking at one incident: these errors from the same system started within minutes of each other.
They are listed in the order they first appeared (+seconds from the first one).

${lines.join("\n")}

Work out which error is most likely the original failure, which ones are knock-on effects of it, and which ones probably
happened at the same time by coincidence (unrelated). Base it on the order, the services and what the messages say;
do not assume an error is the cause only because it came first.

SAFETY RULES for resolutionSteps: start with read-only checks; never suggest commands that permanently delete data
(volumes, tables, buckets, backups) as a routine step; if a destructive step is truly needed, put it last and start it with
"WARNING:". Do not invent names that are not in the errors; use placeholders like <container>.

Reply with only this JSON:
{
  "summary": "2-3 sentences: what happened, in plain words",
  "rootCause": { "errorId": <number>, "why": "why this is the likely original failure" },
  "knockOn": [ { "errorId": <number>, "why": "how it follows from the root cause" } ],
  "unrelated": [ { "errorId": <number>, "why": "why it looks independent" } ],
  "resolutionSteps": ["step 1", "step 2", "..."],
  "confidence": <0.0-1.0, how sure you are about the root cause>
}`;
}

export async function explainIncident(id: number) {
  const incident = await getIncident(id);
  if (incident.members.length < MIN_MEMBERS) throw new IncidentError(400, "This incident has only one error; use the error's own AI suggestion");
  let result;
  try {
    result = await aiService.generateJSON(explainPrompt(incident.members));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    const busy = /\b(503|429)\b|high demand|overloaded|busy/i.test(why);
    throw new IncidentError(
      503,
      busy
        ? "The AI provider is overloaded right now (Google reports high demand). Nothing was saved; try again in a few minutes."
        : "The AI provider did not answer. Nothing was saved; try again in a minute.",
    );
  }
  const ids = new Set(incident.members.map((m) => m.errorId));
  const d = result.data;
  const pick = (x: any) => (x && ids.has(Number(x.errorId)) ? { errorId: Number(x.errorId), why: String(x.why ?? "") } : null);
  const steps: string[] = Array.isArray(d.resolutionSteps) ? d.resolutionSteps.filter((s: any) => typeof s === "string") : [];
  const explanation = {
    summary: typeof d.summary === "string" ? d.summary : "",
    rootCause: pick(d.rootCause),
    knockOn: (Array.isArray(d.knockOn) ? d.knockOn : []).map(pick).filter(Boolean),
    unrelated: (Array.isArray(d.unrelated) ? d.unrelated : []).map(pick).filter(Boolean),
    resolutionSteps: steps,
    warnings: findRiskyCommands(steps),
    // The AI's own rating, capped: it has only the error lines to go on.
    confidence: Math.min(Number(d.confidence) || 0, 0.9),
    provider: result.provider,
  };
  if (!explanation.rootCause && !explanation.summary) {
    throw new IncidentError(503, "The AI answer could not be used. Nothing was saved; try again.");
  }
  await pool.query(
    `UPDATE log_incidents SET ai_summary = $2, summarized_at = NOW(), summarized_members = $3 WHERE id = $1`,
    [id, JSON.stringify(explanation), incident.members.length],
  );
  return getIncident(id);
}
