/**
 * Slack alerts for incidents (no AI involved):
 *  - "new incident" once, when an incident first has two or more different errors
 *  - "incident growing" when more errors join it, at most once every INCIDENT_ALERT_UPDATE_MINUTES (default 15)
 *  - "incident ended" when it goes quiet, or "incident resolved" with the note, once
 *
 * Where alerts go: SLACK_WEBHOOK_URL (or SLACK_BOT_TOKEN with INCIDENT_SLACK_CHANNEL) if set, otherwise the Slack
 * connection an admin saved in StackLens. With neither, nothing is sent.
 * Settings: INCIDENT_SLACK_ALERTS=off turns alerts off; STACKLENS_URL adds a "View incident" link.
 */
import { pool } from "../../database/db.js";
import { slackService } from "../slack-integration.js";
import { getIncident, MIN_MEMBERS } from "./incident-service.js";

type Incident = Awaited<ReturnType<typeof getIncident>>;

const MAX_LISTED = 8;
const RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };

function settings() {
  return {
    enabled: !/^(off|false|0|no)$/i.test(process.env.INCIDENT_SLACK_ALERTS ?? ""),
    updateMinutes: Math.max(1, Number(process.env.INCIDENT_ALERT_UPDATE_MINUTES || 15)),
    channel: process.env.INCIDENT_SLACK_CHANNEL || "",
    baseUrl: (process.env.STACKLENS_URL || "").replace(/\/+$/, ""),
  };
}

/** Slack treats &, < and > as markup. */
function esc(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clip(text: string, max: number) {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function offset(fromIso: string, toIso: string) {
  const s = Math.max(0, Math.round((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 1000));
  return s < 60 ? `+${s}s` : s < 3600 ? `+${Math.round(s / 60)}m` : `+${(s / 3600).toFixed(1)}h`;
}

function worst(incident: Incident) {
  return incident.members.reduce((w, m) => ((RANK[m.severity] ?? 0) > (RANK[w] ?? 0) ? m.severity : w), "low");
}

export type AlertKind = "opened" | "grew" | "ended" | "resolved";

/** The Slack message for an incident. Exported for tests. */
export function buildIncidentMessage(incident: Incident, kind: AlertKind, opts: { baseUrl?: string; newErrors?: number } = {}) {
  const members = incident.members;
  const first = members[0];
  const services = incident.services.length ? incident.services.join(", ") : "unknown service";
  const severity = worst(incident);
  const icon = kind === "resolved" ? "✅" : kind === "ended" ? "⚪" : severity === "critical" ? "🔴" : "🟠";
  const title =
    kind === "opened"
      ? `New incident #${incident.id}: ${members.length} errors across ${incident.services.length || 1} service${incident.services.length === 1 ? "" : "s"}`
      : kind === "grew"
        ? `Incident #${incident.id} is growing: ${opts.newErrors ?? 0} more error${opts.newErrors === 1 ? "" : "s"} (${members.length} in all)`
        : kind === "ended"
          ? `Incident #${incident.id} has gone quiet (no errors for a while)`
          : `Incident #${incident.id} resolved${incident.resolution?.by ? ` by ${incident.resolution.by}` : ""}`;

  const blocks: any[] = [{ type: "section", text: { type: "mrkdwn", text: `${icon} *${esc(title)}*` } }];

  if (kind === "opened" || kind === "grew") {
    const lines = members
      .slice(0, MAX_LISTED)
      .map(
        (m, i) =>
          `${i === 0 ? "*Started here* " : ""}\`${offset(first.firstSeenAt, m.firstSeenAt)}\` ${m.service ? `*${esc(m.service)}* ` : ""}(${m.severity}) ${esc(clip(m.message, 160))}${m.occurrences > 1 ? ` ×${m.occurrences}` : ""}`,
      );
    if (members.length > MAX_LISTED) lines.push(`…and ${members.length - MAX_LISTED} more`);
    blocks.push(
      { type: "context", elements: [{ type: "mrkdwn", text: `Services: ${esc(services)} · worst: ${severity} · started <!date^${Math.floor(new Date(incident.startedAt).getTime() / 1000)}^{date_short_pretty} {time}|${incident.startedAt}>` }] },
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
    );
  } else if (kind === "resolved" && incident.resolution?.note) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `> ${esc(clip(incident.resolution.note, 500))}` } });
  } else if (kind === "ended") {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `${members.length} errors across ${esc(services)}. Still open in StackLens until someone resolves it.` }] });
  }

  if (opts.baseUrl) {
    blocks.push({
      type: "actions",
      elements: [{ type: "button", text: { type: "plain_text", text: "View incident" }, url: `${opts.baseUrl}/incidents?id=${incident.id}` }],
    });
  }
  // Plain text for notifications and clients without blocks.
  const text = `${title}${first ? ` — started with ${first.service ? `${first.service}: ` : ""}${clip(first.message, 120)}` : ""}`;
  return { text, blocks };
}

/** An admin's saved Slack connection, used when no Slack setting is in the environment. */
async function adminSlackUser(): Promise<number | undefined> {
  const { rows } = await pool.query(
    `SELECT c.user_id FROM slack_integration_config c JOIN users u ON u.id = c.user_id
      WHERE c.is_active AND u.role IN ('admin','super_admin')
        AND (COALESCE(c.slack_webhook_url,'') <> '' OR COALESCE(c.slack_bot_token,'') <> '')
      ORDER BY c.updated_at DESC NULLS LAST LIMIT 1`,
  );
  return rows[0]?.user_id;
}

let warnedNoSlack = false;

async function send(message: { text: string; blocks: any[] }): Promise<boolean> {
  const { channel } = settings();
  const fromEnv = !!(process.env.SLACK_WEBHOOK_URL || (process.env.SLACK_BOT_TOKEN && channel));
  const userId = fromEnv ? undefined : await adminSlackUser().catch(() => undefined);
  if (!fromEnv && !userId) {
    if (!warnedNoSlack) console.log("[incidents] Slack is not connected; incident alerts are not sent");
    warnedNoSlack = true;
    return false;
  }
  warnedNoSlack = false;
  return slackService.postMessage({ channel, text: message.text, blocks: message.blocks }, userId);
}

/** Announces incidents that now have enough errors, and growth since the last alert. */
export async function alertIncidents(ids: number[]): Promise<void> {
  const { enabled, updateMinutes, baseUrl } = settings();
  if (!enabled) return;
  for (const id of ids) {
    const incident = await getIncident(id);
    const count = incident.members.length;
    if (count < MIN_MEMBERS || incident.status === "resolved") continue;

    // Claim the alert first, so two intake batches at once do not both send it.
    const opened = await pool.query(
      `UPDATE log_incidents SET alerted_at = NOW(), alerted_members = $2, last_alert_at = NOW()
        WHERE id = $1 AND alerted_at IS NULL RETURNING id`,
      [id, count],
    );
    if (opened.rowCount) {
      if (!(await send(buildIncidentMessage(incident, "opened", { baseUrl })))) {
        // Not sent: let the next batch try again.
        await pool.query(`UPDATE log_incidents SET alerted_at = NULL, alerted_members = 0, last_alert_at = NULL WHERE id = $1`, [id]);
      }
      continue;
    }

    const grew = await pool.query(
      `UPDATE log_incidents l SET alerted_members = $2, last_alert_at = NOW()
         FROM (SELECT alerted_members AS before FROM log_incidents WHERE id = $1) b
        WHERE l.id = $1 AND l.alerted_at IS NOT NULL AND l.alerted_members < $2
          AND l.last_alert_at < NOW() - make_interval(mins => $3)
        RETURNING b.before`,
      [id, count, updateMinutes],
    );
    if (grew.rowCount) {
      await send(buildIncidentMessage(incident, "grew", { baseUrl, newErrors: count - grew.rows[0].before }));
    }
  }
}

/** Says once that an announced incident has ended or been resolved. */
export async function alertIncidentClosed(id: number, kind: "ended" | "resolved"): Promise<void> {
  const { enabled, baseUrl } = settings();
  if (!enabled) return;
  const claimed = await pool.query(
    `UPDATE log_incidents SET end_alerted = TRUE WHERE id = $1 AND alerted_at IS NOT NULL AND NOT end_alerted RETURNING id`,
    [id],
  );
  if (!claimed.rowCount) return;
  await send(buildIncidentMessage(await getIncident(id), kind, { baseUrl }));
}
