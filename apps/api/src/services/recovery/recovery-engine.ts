import { randomBytes } from "crypto";
import type { PoolClient } from "pg";
import { pool } from "../../database/db.js";
import { addTimeline, enqueueNotifications, findActiveKioskIncident, openKioskIncident, resolveIncident } from "../incidents/incident-service.js";
import { EVENT_RULES, TELEMETRY_RULES, thresholdsFrom, type Sample } from "../incidents/rules.js";
import { signCommand, type CommandBody } from "./signing.js";
import { redactDeep } from "../redact.js";

/**
 * Guarded self-healing (plan §3, §5, §6 phase 3).
 *
 * The server decides whether a playbook may run and queues a signed, expiring, single-use command.
 * The agent re-checks the fault, takes and confirms the maintenance lock, reads the independent
 * payment source and then calls `begin`, the last check before it acts. Results come back through
 * the agent's durable event delivery. Every decision, including skips, holds, dry runs and late
 * results, is written to recovery_executions (plan §5 rule 12).
 */

export const COMMAND_TTL_SEC = 60;
export const GO_WINDOW_SEC = 5;
export const VALIDATION_FRESH_SEC = 60;
const PAYMENT_RETRY_EVERY_SEC = 15;
const RELEASE_TIMEOUT_SEC = 60;
const BREAKER_FAILURES = 3; // more than this many failed attempts per device and playbook in 1 hour
const BREAKER_RECOVERIES = 5; // more than this many recoveries of any kind per device in 1 hour

/** Step states that mean a command is waiting for or held by the agent. */
const ACTIVE_STEP = ["queued", "sent", "claimed", "in_flight"];
/** Execution states that are still in progress. */
const OPEN_EXECUTION = ["pending_approval", "queued", "running", "waiting_payment"];
const FAILED_ATTEMPT = ["failed", "failed_late", "outcome_unknown", "interrupted"];
/** Kinds that act on the kiosk to fix an incident: a playbook's own run, or an approved investigator proposal (phase 5b). */
const FIX_KINDS = ["playbook", "proposal"];
const isFix = (kind: string | null | undefined) => kind === "playbook" || kind === "proposal";

async function inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export class RecoveryError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// ---------- shared helpers ----------

/**
 * Escalates an incident (plan §5 rule 10): status `escalated`, the reason on the incident, and the
 * escalation notifications (PagerDuty and Jira, rule 13). Escalating twice notifies once.
 */
export async function escalate(client: PoolClient, incidentId: number | null, reason: string, detail: Record<string, unknown> = {}) {
  if (!incidentId) return;
  const r = await client.query(
    `UPDATE incidents SET status = 'escalated', updated_at = NOW(),
            brief_status = 'pending', brief_requested_at = NOW(), -- the brief should say why it escalated
            details = COALESCE(details, '{}') || jsonb_build_object('escalation', $2::jsonb)
      WHERE id = $1 AND resolved_at IS NULL AND status <> 'escalated' RETURNING id`,
    [incidentId, JSON.stringify({ reason, at: new Date().toISOString(), ...detail })],
  );
  await addTimeline(client, incidentId, "escalated", { reason, ...detail });
  if (r.rowCount === 1) await enqueueNotifications(client, incidentId, "escalated");
}

/** A late result updates an escalation that already went out (plan §5 rule 9). */
async function updateEscalation(client: PoolClient, incidentId: number | null, note: string) {
  if (!incidentId) return;
  await client.query(
    `UPDATE incidents SET details = COALESCE(details, '{}') || jsonb_build_object('escalation_update', $2::jsonb), updated_at = NOW()
      WHERE id = $1`,
    [incidentId, JSON.stringify({ note, at: new Date().toISOString() })],
  );
  await addTimeline(client, incidentId, "escalation_updated", { note });
  await enqueueNotifications(client, incidentId, "escalation_update");
}

async function setIncidentStatus(client: PoolClient, incidentId: number | null, status: string) {
  if (!incidentId) return;
  await client.query(
    `UPDATE incidents SET status = $2, updated_at = NOW()
      WHERE id = $1 AND resolved_at IS NULL AND status <> 'escalated'`,
    [incidentId, status],
  );
}

async function storeHoldActive(client: PoolClient, storeId: number | null): Promise<number | null> {
  if (!storeId) return null;
  const r = await client.query(
    `SELECT id FROM incidents WHERE scope = 'store' AND store_id = $1 AND hold_active AND resolved_at IS NULL ORDER BY id LIMIT 1`,
    [storeId],
  );
  return r.rows[0]?.id ?? null;
}

interface NewExecution {
  kind?: "playbook" | "return_to_service" | "diagnostics" | "remote_session" | "proposal";
  incidentId: number | null;
  kioskId: number;
  storeId: number | null;
  playbookId: number | null;
  status: string;
  skipReason?: string | null;
  requestedBy?: "system" | "user";
  requestedByUser?: number | null;
  evidence?: Record<string, unknown>;
  checkType?: string | null;
}

async function recordExecution(client: PoolClient, x: NewExecution): Promise<number> {
  const terminal = !OPEN_EXECUTION.includes(x.status);
  const r = await client.query(
    `INSERT INTO recovery_executions (kind, incident_id, kiosk_id, store_id, playbook_id, status, skip_reason, requested_by,
                                      requested_by_user, evidence, finished_at, check_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $11 THEN NOW() END, $12) RETURNING id`,
    [x.kind ?? "playbook", x.incidentId, x.kioskId, x.storeId, x.playbookId, x.status, x.skipReason ?? null,
     x.requestedBy ?? "system", x.requestedByUser ?? null, x.evidence ?? null, terminal, x.checkType ?? null],
  );
  // The brief cites the recovery decision, so rebuild it (plan §6 phase 4).
  if (x.incidentId && isFix(x.kind ?? "playbook")) {
    await client.query(
      `UPDATE incidents SET brief_status = 'pending', brief_requested_at = NOW() WHERE id = $1 AND resolved_at IS NULL`,
      [x.incidentId],
    );
  }
  return r.rows[0].id;
}

async function finishExecution(client: PoolClient, executionId: number, status: string, skipReason?: string | null, result?: string | null) {
  await client.query(
    `UPDATE recovery_executions SET status = $2, skip_reason = COALESCE($3, skip_reason), result = COALESCE($4, result),
            finished_at = COALESCE(finished_at, NOW()), updated_at = NOW()
      WHERE id = $1`,
    [executionId, status, skipReason ?? null, result ?? null],
  );
}

async function queueStep(client: PoolClient, executionId: number, kioskId: number, action: string,
                         params: Record<string, unknown>, notBeforeSec = 0) {
  const seq = await client.query(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM recovery_steps WHERE execution_id = $1`, [executionId]);
  await client.query(
    `INSERT INTO recovery_steps (execution_id, kiosk_id, seq, action, params, status, not_before)
     VALUES ($1, $2, $3, $4, $5, 'queued', CASE WHEN $6 > 0 THEN NOW() + make_interval(secs => $6) END)`,
    [executionId, kioskId, seq.rows[0].n, action, params, notBeforeSec],
  );
}

async function latestLiveSample(client: PoolClient, kioskId: number): Promise<Sample | null> {
  const r = await client.query(
    `SELECT event_id, observed_at, delivery, cpu, mem, disk, net_ok, app_ready, app_health_ms, printer_state, spooler_state, extra
       FROM telemetry_samples WHERE kiosk_id = $1 AND delivery = 'live' ORDER BY observed_at DESC LIMIT 1`,
    [kioskId],
  );
  return r.rows[0] ?? null;
}

/** Is the incident's fault still present in the kiosk's latest live sample? (plan §5 rule 8) */
async function faultStillPresent(client: PoolClient, kioskId: number, type: string): Promise<boolean> {
  const rule = TELEMETRY_RULES.find((r) => r.type === type);
  if (!rule) return false;
  const sample = await latestLiveSample(client, kioskId);
  if (!sample) return false;
  const prof = await client.query(
    `SELECT mp.thresholds FROM kiosks k LEFT JOIN monitoring_profiles mp ON mp.id = k.monitoring_profile_id WHERE k.id = $1`,
    [kioskId],
  );
  return rule.check(sample, thresholdsFrom(prof.rows[0]?.thresholds)) === true;
}

function kioskReachable(k: { kiosk_status: string | null; last_seen_at: Date | null; interval_sec: number }): boolean {
  if (k.kiosk_status === "offline" || !k.last_seen_at) return false;
  return Date.now() - new Date(k.last_seen_at).getTime() <= 3 * k.interval_sec * 1000;
}

// ---------- planning (plan §5 rules 1–7) ----------

interface Candidate {
  incident_id: number;
  kiosk_id: number;
  store_id: number | null;
  type: string;
  playbook_id: number;
  name: string;
  action: string;
  params: Record<string, unknown>;
  approval_mode: "auto" | "approval" | "never";
  requires_payment_lock: boolean;
  dry_run: boolean;
  cooldown_sec: number;
  approval_timeout_min: number;
  kiosk_status: string | null;
  last_seen_at: Date | null;
  maintenance_until: Date | null;
  breaker_open_at: Date | null;
  lock_state: string | null;
  interval_sec: number;
}

type Decision =
  | { kind: "queue" }
  | { kind: "approval" }
  | { kind: "skip"; reason: string; escalate: boolean };

async function decide(client: PoolClient, c: Candidate): Promise<Decision> {
  if (c.maintenance_until && new Date(c.maintenance_until).getTime() > Date.now()) {
    return { kind: "skip", reason: "maintenance_window", escalate: false };
  }
  if (c.breaker_open_at) return { kind: "skip", reason: "circuit_breaker_open", escalate: true };

  const history = await client.query(
    `SELECT
       COUNT(*) FILTER (WHERE playbook_id = $2 AND status = ANY($3::text[]))::int AS failed,
       COUNT(*) FILTER (WHERE started_at IS NOT NULL)::int AS recoveries,
       MAX(started_at) FILTER (WHERE playbook_id = $2) AS last_started
       FROM recovery_executions
      WHERE kiosk_id = $1 AND kind = ANY($4::text[]) AND created_at > NOW() - INTERVAL '1 hour'`,
    [c.kiosk_id, c.playbook_id, FAILED_ATTEMPT, FIX_KINDS],
  );
  const h = history.rows[0];
  if (h.failed > BREAKER_FAILURES || h.recoveries > BREAKER_RECOVERIES) {
    const reason = h.failed > BREAKER_FAILURES
      ? `${h.failed} failed attempts of this playbook in 1 hour`
      : `${h.recoveries} recoveries on this kiosk in 1 hour`;
    if (!c.dry_run) {
      await client.query(
        `UPDATE kiosks SET breaker_open_at = NOW(), breaker_reason = $2 WHERE id = $1 AND breaker_open_at IS NULL`,
        [c.kiosk_id, reason],
      );
    }
    return { kind: "skip", reason: "circuit_breaker_open", escalate: true };
  }
  if (h.last_started && Date.now() - new Date(h.last_started).getTime() < c.cooldown_sec * 1000) {
    return { kind: "skip", reason: "cooldown", escalate: true };
  }
  if (!kioskReachable(c)) return { kind: "skip", reason: "kiosk_unreachable", escalate: true };
  if (c.lock_state === "stacklens") return { kind: "skip", reason: "kiosk_out_of_service", escalate: true };
  return c.approval_mode === "approval" ? { kind: "approval" } : { kind: "queue" };
}

function guards(c: Pick<Candidate, "requires_payment_lock">) {
  return ["signed command", "device re-check", ...(c.requires_payment_lock ? ["maintenance lock", "independent payment check"] : []), "begin check"];
}

export async function planRecoveries(): Promise<number> {
  return inTransaction(async (client) => {
    const r = await client.query(
      `SELECT i.id AS incident_id, i.kiosk_id, i.store_id, i.type,
              p.id AS playbook_id, p.name, p.action, p.params, p.approval_mode, p.requires_payment_lock, p.dry_run,
              p.cooldown_sec, p.approval_timeout_min,
              k.status AS kiosk_status, k.last_seen_at, k.maintenance_until, k.breaker_open_at, k.lock_state,
              COALESCE(mp.interval_sec, 15) AS interval_sec
         FROM incidents i
         JOIN playbooks p ON p.incident_type = i.type AND p.enabled
         JOIN kiosks k ON k.id = i.kiosk_id
         LEFT JOIN monitoring_profiles mp ON mp.id = k.monitoring_profile_id
        WHERE i.scope = 'kiosk' AND i.resolved_at IS NULL AND NOT i.occurred_offline
          AND i.source = 'agent'                -- plan §5 rule 14: only device-authenticated faults
          AND i.status <> 'correlating'
          AND i.opened_at <= NOW() - make_interval(secs => p.correlation_delay_sec)
          AND NOT EXISTS (SELECT 1 FROM recovery_executions x
                           WHERE x.incident_id = i.id AND x.kind = 'playbook' AND x.status <> 'held')
          -- an investigator proposal waiting for approval or running (phase 5b): one fix at a time
          AND NOT EXISTS (SELECT 1 FROM recovery_executions x
                           WHERE x.incident_id = i.id AND x.kind = 'proposal' AND x.status = ANY($2::text[]))
          AND NOT EXISTS (SELECT 1 FROM recovery_steps s WHERE s.kiosk_id = i.kiosk_id AND s.status = ANY($1::text[]))
        ORDER BY i.opened_at
        LIMIT 50
        FOR UPDATE OF i SKIP LOCKED`,
      [ACTIVE_STEP, OPEN_EXECUTION],
    );
    let planned = 0;
    const kiosksDone = new Set<number>();
    for (const c of r.rows as Candidate[]) {
      if (kiosksDone.has(c.kiosk_id)) continue; // one command per kiosk at a time
      const hold = await storeHoldActive(client, c.store_id);
      if (hold) {
        const held = await client.query(`SELECT 1 FROM recovery_executions WHERE incident_id = $1 AND status = 'held'`, [c.incident_id]);
        if (held.rowCount === 0) {
          await recordExecution(client, {
            incidentId: c.incident_id, kioskId: c.kiosk_id, storeId: c.store_id, playbookId: c.playbook_id,
            status: "held", skipReason: "store_hold", evidence: { store_incident_id: hold },
          });
          await addTimeline(client, c.incident_id, "recovery_held", { store_incident_id: hold, playbook: c.name });
          planned++;
        }
        continue;
      }

      if (c.approval_mode === "never") {
        await recordExecution(client, {
          incidentId: c.incident_id, kioskId: c.kiosk_id, storeId: c.store_id, playbookId: c.playbook_id,
          status: "skipped", skipReason: "alert_only", evidence: { note: "No automatic action; the alert goes to store staff" },
        });
        await addTimeline(client, c.incident_id, "recovery_not_attempted", { reason: "alert_only", playbook: c.name });
        planned++;
        continue;
      }

      const d = await decide(client, c);
      const evidence = { action: c.action, params: c.params, mode: c.approval_mode, guards: guards(c) };

      if (c.dry_run) {
        const would = d.kind === "queue" ? `send ${c.action}` : d.kind === "approval" ? `ask for approval to run ${c.action}` : `skip (${d.reason})`;
        await recordExecution(client, {
          incidentId: c.incident_id, kioskId: c.kiosk_id, storeId: c.store_id, playbookId: c.playbook_id,
          status: "dry_run", skipReason: d.kind === "skip" ? d.reason : null, evidence: { ...evidence, would },
        });
        await addTimeline(client, c.incident_id, "recovery_dry_run", { playbook: c.name, would });
        planned++;
        continue;
      }

      if (d.kind === "skip") {
        await recordExecution(client, {
          incidentId: c.incident_id, kioskId: c.kiosk_id, storeId: c.store_id, playbookId: c.playbook_id,
          status: "skipped", skipReason: d.reason, evidence,
        });
        await addTimeline(client, c.incident_id, "recovery_skipped", { reason: d.reason, playbook: c.name });
        if (d.escalate) await escalate(client, c.incident_id, d.reason);
        planned++;
        continue;
      }

      if (d.kind === "approval") {
        const sample = await latestLiveSample(client, c.kiosk_id);
        const context = { ...evidence, playbook: c.name, print_jobs: sample?.extra?.print_jobs ?? null, observed_at: sample?.observed_at ?? null };
        const x = await recordExecution(client, {
          incidentId: c.incident_id, kioskId: c.kiosk_id, storeId: c.store_id, playbookId: c.playbook_id,
          status: "pending_approval", evidence,
        });
        await client.query(
          `INSERT INTO approvals (execution_id, expires_at, context) VALUES ($1, NOW() + make_interval(mins => $2), $3)`,
          [x, c.approval_timeout_min, context],
        );
        await setIncidentStatus(client, c.incident_id, "awaiting_approval");
        await addTimeline(client, c.incident_id, "approval_requested", { playbook: c.name, expires_in_min: c.approval_timeout_min });
        await enqueueNotifications(client, c.incident_id, "approval_requested");
        kiosksDone.add(c.kiosk_id);
        planned++;
        continue;
      }

      const x = await recordExecution(client, {
        incidentId: c.incident_id, kioskId: c.kiosk_id, storeId: c.store_id, playbookId: c.playbook_id,
        status: "queued", evidence,
      });
      await queueStep(client, x, c.kiosk_id, c.action, c.params);
      await setIncidentStatus(client, c.incident_id, "recovering");
      await addTimeline(client, c.incident_id, "recovery_queued", { playbook: c.name, action: c.action });
      kiosksDone.add(c.kiosk_id);
      planned++;
    }
    return planned;
  });
}

// ---------- store hold (plan §5 rule 6, T17) ----------

/**
 * Called in the transaction that starts a store hold: cancels queued commands in the store,
 * supersedes pending approvals, and records in-flight actions on the store incident (they finish).
 */
export async function applyStoreHold(client: PoolClient, storeId: number, storeIncidentId: number) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`store-recovery:${storeId}`]);
  const cancelled = await client.query(
    `UPDATE recovery_steps s SET status = 'cancelled'
       FROM recovery_executions x
      WHERE s.execution_id = x.id AND x.store_id = $1 AND s.status IN ('queued', 'sent', 'claimed')
        AND x.kind NOT IN ('diagnostics', 'remote_session') -- read-only / a technician's own session
      RETURNING s.execution_id, x.incident_id`,
    [storeId],
  );
  for (const row of cancelled.rows) {
    await client.query(
      `UPDATE recovery_executions SET status = 'cancelled_by_hold', skip_reason = 'store_hold', finished_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = ANY($2::text[])`,
      [row.execution_id, OPEN_EXECUTION],
    );
    await addTimeline(client, row.incident_id, "recovery_cancelled_by_hold", { store_incident_id: storeIncidentId });
  }
  const superseded = await client.query(
    `UPDATE approvals a SET decision = 'superseded', decided_at = NOW(), reason = 'store hold'
       FROM recovery_executions x
      WHERE a.execution_id = x.id AND x.store_id = $1 AND a.decision IS NULL
      RETURNING x.id, x.incident_id`,
    [storeId],
  );
  for (const row of superseded.rows) {
    await finishExecution(client, row.id, "superseded", "store_hold");
    await addTimeline(client, row.incident_id, "approval_superseded", { reason: "store hold", store_incident_id: storeIncidentId });
  }
  const inFlight = await client.query(
    `SELECT s.id, s.kiosk_id, x.incident_id FROM recovery_steps s JOIN recovery_executions x ON x.id = s.execution_id
      WHERE x.store_id = $1 AND s.status = 'in_flight'`,
    [storeId],
  );
  for (const row of inFlight.rows) {
    await addTimeline(client, storeIncidentId, "in_flight_action_continues", { command_id: Number(row.id), kiosk_id: row.kiosk_id, incident_id: row.incident_id });
  }
}

// ---------- command channel (agent side of the API) ----------

export interface SignedCommand {
  id: number;
  payload: string;
  signature: string;
}

/** Signs queued commands for this kiosk and returns every unclaimed, unexpired one. */
export async function deliverCommands(kioskId: number): Promise<SignedCommand[]> {
  return inTransaction(async (client) => {
    const r = await client.query(
      `SELECT s.id, s.status, s.action, s.params, s.payload, s.signature, x.incident_id, x.kind, x.check_type, i.type AS incident_type,
              COALESCE(p.requires_payment_lock, TRUE) AS requires_payment_lock, COALESCE(p.validation, '{}'::jsonb) AS validation,
              COALESCE(p.result_timeout_sec, $2) AS result_timeout_sec, k.device_uid
         FROM recovery_steps s
         JOIN recovery_executions x ON x.id = s.execution_id
         JOIN kiosks k ON k.id = s.kiosk_id
         LEFT JOIN incidents i ON i.id = x.incident_id
         LEFT JOIN playbooks p ON p.id = x.playbook_id
        WHERE s.kiosk_id = $1 AND s.claimed_at IS NULL AND s.result_received_at IS NULL
          AND ((s.status = 'queued' AND (s.not_before IS NULL OR s.not_before <= NOW()))
               OR (s.status = 'sent' AND s.expires_at > NOW()))
        ORDER BY s.id
        FOR UPDATE OF s`,
      [kioskId, RELEASE_TIMEOUT_SEC],
    );
    const out: SignedCommand[] = [];
    for (const row of r.rows) {
      if (row.status === "sent") {
        out.push({ id: Number(row.id), payload: row.payload, signature: row.signature });
        continue;
      }
      const issued = new Date();
      const expires = new Date(issued.getTime() + COMMAND_TTL_SEC * 1000);
      const body: CommandBody = {
        v: 1,
        command_id: Number(row.id),
        device_uid: row.device_uid,
        action: row.action,
        params: row.params ?? {},
        // A proposal re-checks the fault its action fixes, which may differ from the incident's type (phase 5b).
        check: row.kind === "playbook" ? row.incident_type : row.kind === "proposal" ? row.check_type : null,
        // Every proposal action restarts or clears something: always behind the lock and payment check.
        requires_payment_lock: row.kind === "playbook" ? !!row.requires_payment_lock : row.kind !== "diagnostics",
        validation: row.kind === "remote_session" ? { timeout_sec: 60 } : row.validation ?? {},
        issued_at: issued.toISOString(),
        expires_at: expires.toISOString(),
        nonce: randomBytes(16).toString("hex"),
      };
      const signed = signCommand(body);
      await client.query(
        `UPDATE recovery_steps SET status = 'sent', nonce = $2, issued_at = $3, expires_at = $4, payload = $5, signature = $6,
                sent_at = NOW(), result_deadline = NOW() + make_interval(secs => $7)
          WHERE id = $1`,
        [row.id, body.nonce, issued, expires, signed.payload, signed.signature,
         // A remote session's result comes after the session: the deadline covers its whole length.
         row.kind === "remote_session" ? Number(row.params?.minutes ?? 30) * 60 + 300 : row.result_timeout_sec],
      );
      await client.query(
        `UPDATE recovery_executions SET status = 'running', updated_at = NOW() WHERE id = (SELECT execution_id FROM recovery_steps WHERE id = $1) AND status IN ('queued', 'waiting_payment')`,
        [row.id],
      );
      if (row.incident_id) await addTimeline(client, row.incident_id, "command_sent", { command_id: Number(row.id), action: row.action });
      out.push({ id: Number(row.id), ...signed });
    }
    return out;
  });
}

/** The agent confirms it received and verified a command. Tells it if the command was cancelled. */
export async function claimCommand(kioskId: number, stepId: number): Promise<{ ok: boolean; reason?: string }> {
  const r = await pool.query(
    `UPDATE recovery_steps SET claimed_at = COALESCE(claimed_at, NOW()),
            status = CASE WHEN status = 'sent' THEN 'claimed' ELSE status END
      WHERE id = $1 AND kiosk_id = $2 RETURNING status`,
    [stepId, kioskId],
  );
  if (r.rowCount === 0) return { ok: false, reason: "unknown_command" };
  const status = r.rows[0].status;
  return status === "claimed" || status === "in_flight" ? { ok: true } : { ok: false, reason: `command_${status}` };
}

export interface BeginInput {
  precheck?: Record<string, unknown> | null;
  lock?: { request_id?: string; state?: string; acquired_at?: string } | null;
  payment_check?: Record<string, unknown> | null;
}

/**
 * `begin`, the last check before the agent acts (plan §3 step 5). Go only if the command is still
 * active, the incident is still open, there's no store hold and nothing else is in flight on the
 * kiosk. A go is valid for 5 seconds.
 */
export async function beginCommand(kioskId: number, stepId: number, input: BeginInput): Promise<{ go: boolean; reason?: string; go_expires_at?: string }> {
  return inTransaction(async (client) => {
    // Serialise with store holds starting (applyStoreHold takes the same lock). Taken before any row
    // lock, in the same order as applyStoreHold, so the two can't deadlock.
    const store = await client.query(`SELECT store_id FROM kiosks WHERE id = $1`, [kioskId]);
    if (store.rows[0]?.store_id) await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`store-recovery:${store.rows[0].store_id}`]);
    const r = await client.query(
      `SELECT s.id, s.status, s.execution_id, x.status AS execution_status, x.incident_id, x.kind, k.store_id,
              k.breaker_open_at, k.maintenance_until, i.resolved_at
         FROM recovery_steps s
         JOIN recovery_executions x ON x.id = s.execution_id
         JOIN kiosks k ON k.id = s.kiosk_id
         LEFT JOIN incidents i ON i.id = x.incident_id
        WHERE s.id = $1 AND s.kiosk_id = $2
        FOR UPDATE OF s, x`,
      [stepId, kioskId],
    );
    const row = r.rows[0];
    if (!row) return { go: false, reason: "unknown_command" };

    let reason: string | null = null;
    // A technician's remote session isn't an automatic action: store holds, the breaker and
    // maintenance windows don't stop it, but the session must still be wanted (plan §6 phase 4d).
    const remote = row.kind === "remote_session";
    let session: any = null;
    if (remote) {
      const rs = await client.query(`SELECT id, status FROM remote_sessions WHERE execution_id = $1 FOR UPDATE`, [row.execution_id]);
      session = rs.rows[0];
    }
    if (!["sent", "claimed"].includes(row.status)) reason = `command_${row.status}`;
    else if (!["running", "queued", "waiting_payment"].includes(row.execution_status)) reason = `execution_${row.execution_status}`;
    else if (remote && (!session || session.status !== "requested")) reason = `session_${session?.status ?? "missing"}`;
    else if (remote) {
      /* no automatic-action checks */
    } else if (isFix(row.kind) && (!row.incident_id || row.resolved_at)) reason = "incident_resolved";
    else if (await storeHoldActive(client, row.store_id)) reason = "store_hold";
    else if (row.breaker_open_at) reason = "circuit_breaker_open";
    else if (row.maintenance_until && new Date(row.maintenance_until).getTime() > Date.now()) reason = "maintenance_window";
    else {
      const other = await client.query(`SELECT 1 FROM recovery_steps WHERE kiosk_id = $1 AND status = 'in_flight' AND id <> $2`, [kioskId, stepId]);
      if (other.rowCount) reason = "another_action_in_flight";
    }

    const common = [stepId, input.precheck ?? null, input.payment_check ?? null, input.lock?.request_id ?? null,
                    input.lock?.acquired_at ?? null];
    if (reason) {
      await client.query(
        `UPDATE recovery_steps SET begin_checked_at = NOW(), begin_result = $6, precheck_result = $2, payment_check = $3,
                lock_request_id = COALESCE($4, lock_request_id), lock_acquired_at = COALESCE($5::timestamptz, lock_acquired_at)
          WHERE id = $1`,
        [...common, `no_go:${reason}`],
      );
      if (row.incident_id) await addTimeline(client, row.incident_id, "begin_no_go", { command_id: stepId, reason });
      return { go: false, reason };
    }

    const go = await client.query(
      `UPDATE recovery_steps SET status = 'in_flight', begin_checked_at = NOW(), begin_result = 'go', in_flight_at = NOW(),
              go_expires_at = NOW() + make_interval(secs => $6), precheck_result = $2, payment_check = $3,
              lock_request_id = COALESCE($4, lock_request_id), lock_acquired_at = COALESCE($5::timestamptz, lock_acquired_at)
        WHERE id = $1 RETURNING go_expires_at`,
      [...common, GO_WINDOW_SEC],
    );
    const attempt = await client.query(
      `SELECT COUNT(*)::int + 1 AS n FROM recovery_executions WHERE incident_id = $1 AND started_at IS NOT NULL AND id <> $2`,
      [row.incident_id, row.execution_id],
    );
    await client.query(
      `UPDATE recovery_executions SET status = 'running', started_at = COALESCE(started_at, NOW()), attempt = COALESCE(attempt, $2), updated_at = NOW()
        WHERE id = $1`,
      [row.execution_id, isFix(row.kind) ? attempt.rows[0].n : null],
    );
    if (remote) {
      await client.query(
        `UPDATE remote_sessions SET status = 'connecting', begin_at = NOW(), ends_at = NOW() + make_interval(mins => max_minutes) WHERE id = $1`,
        [session.id],
      );
    } else if (row.incident_id) await addTimeline(client, row.incident_id, "action_in_flight", { command_id: stepId });
    return { go: true, go_expires_at: new Date(go.rows[0].go_expires_at).toISOString() };
  });
}

// ---------- results (from the agent's durable event delivery) ----------

interface ResultPayload {
  command_id?: number;
  status?: string; // recovered | failed | skipped | interrupted | rejected | released | collected
  reason?: string;
  failed_step?: string;
  lock?: { request_id?: string; state_after?: string; acquired_at?: string; released_at?: string } | null;
  payment_check?: Record<string, unknown> | null;
  precheck?: Record<string, unknown> | null;
  validation?: { ok?: boolean; checks?: Record<string, unknown>; at?: string } | null;
  action_ran?: boolean;
  diagnostics?: Record<string, unknown> | null;
}

/** Skip reasons that leave nothing for the server to do except record them. */
const QUIET_SKIPS = new Set(["fault_cleared"]);

export async function handleCommandResult(client: PoolClient, kioskId: number, payload: ResultPayload, observedAt: Date) {
  const stepId = Number(payload.command_id);
  if (!Number.isInteger(stepId)) return;
  // A repeat delivery the agent refused says nothing about the original command's outcome.
  if (payload.status === "rejected" && payload.reason === "replayed") {
    const x = await client.query(
      `SELECT x.incident_id FROM recovery_steps s JOIN recovery_executions x ON x.id = s.execution_id WHERE s.id = $1 AND s.kiosk_id = $2`,
      [stepId, kioskId],
    );
    if (x.rows[0]?.incident_id) await addTimeline(client, x.rows[0].incident_id, "replay_rejected_by_agent", { command_id: stepId });
    console.warn(`⚠️ [Recovery] Kiosk ${kioskId} refused a repeat delivery of command ${stepId} (nonce already used)`);
    return;
  }
  const r = await client.query(
    `SELECT s.id, s.status, s.result_received_at, s.in_flight_at, s.lock_released_at,
            x.id AS execution_id, x.status AS execution_status, x.incident_id, x.kind, x.store_id, x.requested_by_user,
            x.payment_wait_started_at, p.payment_retry_sec, s.action, s.params, i.parent_incident_id, i.resolved_at
       FROM recovery_steps s
       JOIN recovery_executions x ON x.id = s.execution_id
       LEFT JOIN playbooks p ON p.id = x.playbook_id
       LEFT JOIN incidents i ON i.id = x.incident_id
      WHERE s.id = $1 AND s.kiosk_id = $2
      FOR UPDATE OF s, x`,
    [stepId, kioskId],
  );
  const st = r.rows[0];
  if (!st || st.result_received_at) return; // unknown, or a result already recorded (repeat-safe)
  // The agent redacts diagnostics before sending; this is the server's second pass (plan §6 phase 4).
  if (payload.diagnostics) payload = { ...payload, diagnostics: redactDeep(payload.diagnostics) };

  const late = st.status === "outcome_unknown";
  const status = String(payload.status ?? "failed");
  const lockAfter = st.kind === "diagnostics" ? null : payload.lock?.state_after ?? null;
  await client.query(
    `UPDATE recovery_steps SET status = 'done', result = $2, result_received_at = NOW(), late = $3, output = $4,
            lock_request_id = COALESCE(lock_request_id, $5),
            lock_acquired_at = COALESCE(lock_acquired_at, $6::timestamptz),
            lock_released_at = COALESCE(lock_released_at, $7::timestamptz),
            payment_check = COALESCE(payment_check, $8), precheck_result = COALESCE(precheck_result, $9)
      WHERE id = $1`,
    [stepId, payload.reason ? `${status}:${payload.reason}` : status, late, payload, payload.lock?.request_id ?? null,
     payload.lock?.acquired_at ?? null, payload.lock?.released_at ?? null, payload.payment_check ?? null, payload.precheck ?? null],
  );
  if (lockAfter) {
    const lockState = lockAfter === "held" ? "stacklens" : lockAfter === "unknown" || lockAfter === "requested" ? "unknown" : "none";
    await client.query(`UPDATE kiosks SET lock_state = $2, lock_checked_at = $3 WHERE id = $1`, [kioskId, lockState, observedAt]);
  }

  if (st.kind === "diagnostics") {
    await handleDiagnosticsResult(client, kioskId, st, status, payload);
    return;
  }

  const incidentId: number | null = st.incident_id;
  const detail = { command_id: stepId, status, reason: payload.reason ?? null, failed_step: payload.failed_step ?? null, late, lock_after: lockAfter };
  if (incidentId && st.kind !== "remote_session") await addTimeline(client, incidentId, "command_result", detail);
  // An action that was in flight when a store hold started is recorded on the store incident (T17c).
  if (st.in_flight_at && st.parent_incident_id) await addTimeline(client, st.parent_incident_id, "in_flight_action_result", { ...detail, incident_id: incidentId });

  if (st.kind === "return_to_service") {
    await handleReturnResult(client, kioskId, st, status, payload);
    return;
  }
  if (st.kind === "remote_session") {
    await handleRemoteResult(client, st, status, payload);
    return;
  }

  if (lockAfter === "released") {
    await client.query(
      `INSERT INTO service_returns (kiosk_id, incident_id, execution_id, released_by, validation_result, validated_at, released_at)
       VALUES ($1, $2, $3, 'agent', $4, $5, COALESCE($6::timestamptz, NOW()))`,
      [kioskId, incidentId, st.execution_id, payload.validation ?? null, payload.validation?.at ?? null, payload.lock?.released_at ?? null],
    );
  }

  // A command the store hold already cancelled stays cancelled; the agent's report is just recorded.
  if (["cancelled_by_hold", "superseded"].includes(st.execution_status)) return;

  switch (status) {
    case "recovered":
      await finishExecution(client, st.execution_id, late ? "recovered_late" : "recovered", null, "recovered");
      if (late) await updateEscalation(client, incidentId, "Late result: the kiosk recovered. The incident closes after a live health check confirms it.");
      // The incident itself resolves only when live checks confirm health (plan §5 rule 9).
      return;
    case "failed":
      await finishExecution(client, st.execution_id, late ? "failed_late" : "failed", payload.reason ?? "validation_failed", "failed");
      if (late) await updateEscalation(client, incidentId, `Late result: recovery failed (${payload.reason ?? "validation failed"}).`);
      else await escalate(client, incidentId, payload.reason ?? "validation_failed", { kiosk_locked: lockAfter === "held" || lockAfter === "unknown" });
      return;
    case "interrupted":
      if (late) {
        await client.query(`UPDATE recovery_executions SET result = 'interrupted', updated_at = NOW() WHERE id = $1`, [st.execution_id]);
        await updateEscalation(client, incidentId, `Late result: the agent restarted during the command (${payload.failed_step ?? "unknown step"}); the action wasn't run again.`);
      } else {
        await finishExecution(client, st.execution_id, "interrupted", payload.failed_step ?? "agent_restart", "interrupted");
        await escalate(client, incidentId, "interrupted", { failed_step: payload.failed_step ?? null });
      }
      return;
    case "rejected":
      await finishExecution(client, st.execution_id, "rejected", payload.reason ?? "rejected_by_agent", "rejected");
      await escalate(client, incidentId, `command_rejected: ${payload.reason ?? "unknown"}`);
      return;
    case "skipped":
    default: {
      const reason = payload.reason ?? "unknown";
      if (reason === "payment_open" && !late) {
        const startedAt = st.payment_wait_started_at ? new Date(st.payment_wait_started_at).getTime() : Date.now();
        const limit = (st.payment_retry_sec ?? 120) * 1000;
        if (!st.resolved_at && Date.now() - startedAt + PAYMENT_RETRY_EVERY_SEC * 1000 <= limit) {
          await client.query(
            `UPDATE recovery_executions SET status = 'waiting_payment', payment_wait_started_at = COALESCE(payment_wait_started_at, NOW()), updated_at = NOW()
              WHERE id = $1`,
            [st.execution_id],
          );
          await queueStep(client, st.execution_id, kioskId, st.action, st.params ?? {}, PAYMENT_RETRY_EVERY_SEC);
          if (incidentId) await addTimeline(client, incidentId, "payment_open_retry", { retry_in_sec: PAYMENT_RETRY_EVERY_SEC });
          return;
        }
        await finishExecution(client, st.execution_id, "skipped", "payment_open_timeout", "skipped");
        await escalate(client, incidentId, "payment_open_timeout");
        return;
      }
      await finishExecution(client, st.execution_id, "skipped", reason, "skipped");
      if (late) return;
      if (QUIET_SKIPS.has(reason)) return;
      if (reason.includes("store_hold")) return; // the store incident has alerted and holds the store
      await escalate(client, incidentId, reason, { failed_step: payload.failed_step ?? null });
    }
  }
}

async function handleReturnResult(client: PoolClient, kioskId: number, st: any, status: string, payload: ResultPayload) {
  if (status === "released") {
    await finishExecution(client, st.execution_id, "returned", null, "released");
    await client.query(
      `INSERT INTO service_returns (kiosk_id, incident_id, execution_id, released_by, released_by_user, validation_result, validated_at, released_at)
       VALUES ($1, $2, $3, 'user', $4, $5, $6, COALESCE($7::timestamptz, NOW()))`,
      [kioskId, st.incident_id, st.execution_id, st.requested_by_user, payload.validation ?? null, payload.validation?.at ?? null,
       payload.lock?.released_at ?? null],
    );
    await client.query(`UPDATE kiosks SET lock_state = 'none', lock_checked_at = NOW() WHERE id = $1`, [kioskId]);
    if (st.incident_id) await addTimeline(client, st.incident_id, "returned_to_service", { execution_id: st.execution_id });
    const oos = await findActiveKioskIncident(client, kioskId, EVENT_RULES.outOfService.type);
    if (oos) await resolveIncident(client, oos.id, "returned to service after a fresh validation");
    return;
  }
  await finishExecution(client, st.execution_id, "failed", payload.reason ?? "release_failed", status);
  if (st.incident_id) await addTimeline(client, st.incident_id, "return_to_service_failed", { reason: payload.reason ?? null });
}

/**
 * The agent reports no payment source and no journalled lock. A lock state of "unknown" can then
 * no longer be confirmed or released from StackLens (Return to service needs a payment source), so
 * it's cleared, with any out-of-service incident it holds open. "stacklens" (a lock the agent read
 * back as held) is left alone: it stays held where it was taken until a payment source is set up.
 */
export async function clearUnconfirmableLock(client: PoolClient, kioskId: number, at: string) {
  const r = await client.query(
    `UPDATE kiosks SET lock_state = 'none', lock_checked_at = $2, payment_state = NULL, payment_state_source = NULL, payment_state_at = NULL
      WHERE id = $1 AND lock_state = 'unknown' RETURNING id`,
    [kioskId, at],
  );
  if (r.rowCount !== 1) return false;
  const oos = await findActiveKioskIncident(client, kioskId, EVENT_RULES.outOfService.type);
  if (oos) {
    await addTimeline(client, oos.id, "lock_cleared_no_payment_source", { lock_state_before: "unknown" });
    await resolveIncident(client, oos.id, "the kiosk has no payment source and no journalled lock");
  }
  return true;
}

/**
 * The agent found a StackLens lock when it started (plan §3 "Lock ownership survives an agent
 * crash"). The kiosk stays out of service and the incident escalates; only Return to service
 * releases it.
 */
export async function handleLockFound(client: PoolClient, k: { kioskId: number; kioskNumber: string; storeId: number | null; storeNumber: string | null }, payload: Record<string, any>, at: Date) {
  const state = payload.state === "unknown" ? "unknown" : "stacklens";
  await client.query(`UPDATE kiosks SET lock_state = $2, lock_checked_at = $3 WHERE id = $1`, [k.kioskId, state, at]);
  let incidentId: number | null = null;
  const stepId = Number(payload.command_id);
  if (Number.isInteger(stepId) && stepId > 0) {
    const r = await client.query(
      `SELECT x.incident_id, i.resolved_at FROM recovery_steps s JOIN recovery_executions x ON x.id = s.execution_id
         LEFT JOIN incidents i ON i.id = x.incident_id WHERE s.id = $1 AND s.kiosk_id = $2`,
      [stepId, k.kioskId],
    );
    if (r.rows[0]?.incident_id && !r.rows[0].resolved_at) incidentId = r.rows[0].incident_id;
  }
  const rule = EVENT_RULES.outOfService;
  const opened = await openKioskIncident(client, {
    ctx: k, ruleId: rule.ruleId, type: rule.type, severity: rule.severity,
    details: { scenario: rule.scenario, lock_state: payload.state ?? "held", command_id: Number.isInteger(stepId) ? stepId : null, related_incident_id: incidentId },
    faultAt: at, alertDelaySec: 0,
  });
  await addTimeline(client, opened.id, "lock_found_on_startup", { lock_state: payload.state ?? "held", command_id: stepId || null });
  await escalate(client, opened.id, "lock_found_on_startup");
  if (incidentId) {
    await addTimeline(client, incidentId, "lock_found_on_startup", { lock_state: payload.state ?? "held", out_of_service_incident_id: opened.id });
    await escalate(client, incidentId, "lock_found_on_startup");
  }
}

// ---------- approvals (plan §5 rules 7 and 8) ----------

export async function decideApproval(approvalId: number, userId: number | null, approve: boolean, reason?: string) {
  return inTransaction(async (client) => {
    const r = await client.query(
      `SELECT a.id, a.decision, a.expires_at, x.id AS execution_id, x.status, x.incident_id, x.kiosk_id, x.store_id,
              x.kind, x.check_type, p.action, p.params, p.name, i.type, i.resolved_at,
              k.status AS kiosk_status, k.last_seen_at, COALESCE(mp.interval_sec, 15) AS interval_sec
         FROM approvals a
         JOIN recovery_executions x ON x.id = a.execution_id
         JOIN playbooks p ON p.id = x.playbook_id
         JOIN incidents i ON i.id = x.incident_id
         JOIN kiosks k ON k.id = x.kiosk_id
         LEFT JOIN monitoring_profiles mp ON mp.id = k.monitoring_profile_id
        WHERE a.id = $1
        FOR UPDATE OF a, x`,
      [approvalId],
    );
    const a = r.rows[0];
    if (!a) throw new RecoveryError(404, "Approval not found");
    if (a.decision || a.status !== "pending_approval") throw new RecoveryError(409, `Already decided (${a.decision ?? a.status})`);
    if (new Date(a.expires_at).getTime() < Date.now()) throw new RecoveryError(409, "Approval request has expired");

    if (!approve) {
      await client.query(`UPDATE approvals SET decision = 'rejected', decided_by = $2, decided_at = NOW(), reason = $3 WHERE id = $1`,
        [approvalId, userId, reason ?? null]);
      await finishExecution(client, a.execution_id, "skipped", "approval_rejected");
      await setIncidentStatus(client, a.incident_id, "open");
      await addTimeline(client, a.incident_id, "approval_rejected", { by: userId, reason: reason ?? null });
      return { status: "rejected" as const };
    }

    // Server re-check after approval (rule 8): online, still open, fault still present, no hold.
    let superseded: string | null = null;
    if (a.resolved_at) superseded = "incident_resolved";
    else if (!kioskReachable(a)) superseded = "kiosk_unreachable";
    else if (await storeHoldActive(client, a.store_id)) superseded = "store_hold";
    else if (a.kind === "proposal" && !(await proposalsAllowed(client, a.type))) superseded = "proposals_switched_off";
    // A proposal re-checks the fault its action fixes (phase 5b); a playbook, its incident's own fault.
    else if (!(await faultStillPresent(client, a.kiosk_id, a.kind === "proposal" ? a.check_type : a.type))) superseded = "fault_no_longer_present";

    await client.query(`UPDATE approvals SET decision = 'approved', decided_by = $2, decided_at = NOW(), reason = $3 WHERE id = $1`,
      [approvalId, userId, superseded ? `superseded: ${superseded}` : reason ?? null]);
    await client.query(`UPDATE recovery_executions SET approved_by = $2, requested_by = 'user', updated_at = NOW() WHERE id = $1`,
      [a.execution_id, userId]);

    if (superseded) {
      await finishExecution(client, a.execution_id, "superseded", superseded);
      await addTimeline(client, a.incident_id, "approval_superseded", { reason: superseded, by: userId });
      if (superseded !== "incident_resolved" && superseded !== "store_hold") await escalate(client, a.incident_id, `approval_superseded: ${superseded}`);
      return { status: "superseded" as const, reason: superseded };
    }

    await client.query(`UPDATE recovery_executions SET status = 'queued', updated_at = NOW() WHERE id = $1`, [a.execution_id]);
    await queueStep(client, a.execution_id, a.kiosk_id, a.action, a.params ?? {});
    await setIncidentStatus(client, a.incident_id, "recovering");
    await addTimeline(client, a.incident_id, "approved", { by: userId, playbook: a.name, ...(a.kind === "proposal" ? { source: "investigator" } : {}) });
    return { status: "approved" as const };
  });
}

// ---------- investigator proposals (plan §6 phase 5, step 5b, decision D11) ----------

/**
 * The kiosk actions an investigator may propose, and the detection checks that show each one's fault.
 * A proposal runs only while one of those checks is true on the kiosk's latest live sample, through
 * the enabled playbook for that check and action, after a person approves it. The playbook's guards
 * apply unchanged: breaker, cooldown, maintenance window, store hold, reachability, then on the
 * kiosk the re-check, maintenance lock, independent payment check and begin.
 */
export const PROPOSAL_CHECKS: Record<string, string[]> = {
  restart_app: ["app_crash", "app_freeze"],
  restart_spooler: ["spooler_stopped"],
  clear_print_queue: ["print_jobs_stuck"],
};

/** Proposals for this incident type are allowed: the investigator is on and the type is switched on. */
async function proposalsAllowed(client: PoolClient, incidentType: string): Promise<boolean> {
  if (process.env.STACKLENS_INVESTIGATOR !== "on") return false;
  const r = await client.query(
    `SELECT COALESCE((SELECT enabled FROM feature_switches WHERE name = 'investigator'), TRUE)
        AND COALESCE((SELECT propose FROM investigator_types WHERE incident_type = $1), FALSE) AS ok`,
    [incidentType],
  );
  return !!r.rows[0]?.ok;
}

export interface ProposalRequest {
  incidentId: number;
  investigationId: number;
  action: string;
  reason: string;
  steps: number[];
}

export type ProposalResult =
  | { status: "off" | "blocked" | "dry_run"; reason: string; checkType?: string | null; playbookId?: number | null }
  | { status: "approval_requested"; reason: null; checkType: string; playbookId: number; executionId: number };

/** Turns an investigator's kiosk-action proposal into an approval request, or says why it can't be one. */
export async function offerProposal(p: ProposalRequest): Promise<ProposalResult> {
  return inTransaction(async (client) => {
    const r = await client.query(
      `SELECT i.id, i.type, i.scope, i.kiosk_id, i.store_id, i.source, i.occurred_offline, i.resolved_at,
              k.status AS kiosk_status, k.last_seen_at, k.maintenance_until, k.breaker_open_at, k.lock_state,
              COALESCE(mp.interval_sec, 15) AS interval_sec
         FROM incidents i
         LEFT JOIN kiosks k ON k.id = i.kiosk_id
         LEFT JOIN monitoring_profiles mp ON mp.id = k.monitoring_profile_id
        WHERE i.id = $1
        FOR UPDATE OF i`,
      [p.incidentId],
    );
    const i = r.rows[0];
    const checks = PROPOSAL_CHECKS[p.action];
    if (!i || !checks) return { status: "blocked", reason: "not_a_kiosk_action" };
    if (!(await proposalsAllowed(client, i.type))) return { status: "off", reason: "proposals_off_for_type" };
    if (i.resolved_at) return { status: "blocked", reason: "incident_resolved" };
    // Only live faults a kiosk's own agent reported (plan §5 rule 14), as for playbooks.
    if (i.scope !== "kiosk" || !i.kiosk_id || i.source !== "agent" || i.occurred_offline) return { status: "blocked", reason: "not_a_live_kiosk_fault" };
    if (await storeHoldActive(client, i.store_id)) return { status: "blocked", reason: "store_hold" };

    // The fault the action fixes must show on the kiosk now: the incident's own check first.
    let checkType: string | null = null;
    for (const t of [...checks].sort((a, b) => (a === i.type ? -1 : b === i.type ? 1 : 0))) {
      if (await faultStillPresent(client, i.kiosk_id, t)) {
        checkType = t;
        break;
      }
    }
    if (!checkType) return { status: "blocked", reason: "fault_not_present" };
    const pb = await client.query(
      `SELECT id, name, action, params, approval_mode, requires_payment_lock, dry_run, cooldown_sec, approval_timeout_min
         FROM playbooks WHERE incident_type = $1 AND action = $2 AND enabled`,
      [checkType, p.action],
    );
    const play = pb.rows[0];
    if (!play) return { status: "blocked", reason: "no_enabled_playbook", checkType };

    const busy = await client.query(
      `SELECT 1 FROM recovery_executions WHERE incident_id = $1 AND kind = ANY($2::text[]) AND status = ANY($3::text[])
       UNION ALL SELECT 1 FROM recovery_steps WHERE kiosk_id = $4 AND status = ANY($5::text[])`,
      [i.id, FIX_KINDS, OPEN_EXECUTION, i.kiosk_id, ACTIVE_STEP],
    );
    if (busy.rowCount) return { status: "blocked", reason: "recovery_in_progress", checkType, playbookId: play.id };

    const c: Candidate = {
      incident_id: i.id, kiosk_id: i.kiosk_id, store_id: i.store_id, type: checkType, playbook_id: play.id, name: play.name,
      action: play.action, params: play.params, approval_mode: "approval", requires_payment_lock: true, dry_run: play.dry_run,
      cooldown_sec: play.cooldown_sec, approval_timeout_min: play.approval_timeout_min, kiosk_status: i.kiosk_status,
      last_seen_at: i.last_seen_at, maintenance_until: i.maintenance_until, breaker_open_at: i.breaker_open_at,
      lock_state: i.lock_state, interval_sec: i.interval_sec,
    };
    const d = await decide(client, c);
    if (d.kind === "skip") return { status: "blocked", reason: d.reason, checkType, playbookId: play.id };
    if (play.dry_run) {
      await addTimeline(client, i.id, "proposal_dry_run", { investigation_id: p.investigationId, action: p.action, playbook: play.name });
      return { status: "dry_run", reason: "playbook_in_dry_run", checkType, playbookId: play.id };
    }

    const evidence = {
      action: play.action, params: play.params, mode: "approval", guards: guards(c), source: "investigator",
      investigation_id: p.investigationId, reason: p.reason, steps: p.steps, check_type: checkType,
    };
    const sample = await latestLiveSample(client, i.kiosk_id);
    const x = await recordExecution(client, {
      kind: "proposal", incidentId: i.id, kioskId: i.kiosk_id, storeId: i.store_id, playbookId: play.id,
      status: "pending_approval", evidence, checkType,
    });
    await client.query(
      `INSERT INTO approvals (execution_id, expires_at, context) VALUES ($1, NOW() + make_interval(mins => $2), $3)`,
      [x, play.approval_timeout_min, { ...evidence, playbook: play.name, print_jobs: sample?.extra?.print_jobs ?? null, observed_at: sample?.observed_at ?? null }],
    );
    await setIncidentStatus(client, i.id, "awaiting_approval");
    await addTimeline(client, i.id, "approval_requested", {
      playbook: play.name, expires_in_min: play.approval_timeout_min, source: "investigator", investigation_id: p.investigationId,
    });
    await enqueueNotifications(client, i.id, "approval_requested");
    return { status: "approval_requested", reason: null, checkType, playbookId: play.id, executionId: x };
  });
}

/**
 * Withdraws investigator proposals still waiting for approval, when proposals are switched off for
 * their type (or the investigator altogether). Nothing has been sent to a kiosk for them yet.
 */
export async function withdrawProposals(incidentType: string | null, reason: string): Promise<number> {
  return inTransaction(async (client) => {
    const r = await client.query(
      `SELECT a.id, x.id AS execution_id, x.incident_id
         FROM approvals a JOIN recovery_executions x ON x.id = a.execution_id JOIN incidents i ON i.id = x.incident_id
        WHERE x.kind = 'proposal' AND x.status = 'pending_approval' AND a.decision IS NULL AND ($1::text IS NULL OR i.type = $1)
        FOR UPDATE OF a, x`,
      [incidentType],
    );
    for (const a of r.rows) {
      await client.query(`UPDATE approvals SET decision = 'superseded', decided_at = NOW(), reason = $2 WHERE id = $1`, [a.id, reason]);
      await finishExecution(client, a.execution_id, "superseded", reason);
      await setIncidentStatus(client, a.incident_id, "open");
      await addTimeline(client, a.incident_id, "approval_superseded", { reason, source: "investigator" });
    }
    return r.rows.length;
  });
}

// ---------- Return to service (plan §3, §5 rule 17) ----------

export async function requestReturnToService(kioskId: number, userId: number | null) {
  return inTransaction(async (client) => {
    const r = await client.query(
      `SELECT id, store_id, lock_state, last_validation, last_validation_at FROM kiosks WHERE id = $1 FOR UPDATE`,
      [kioskId],
    );
    const k = r.rows[0];
    if (!k) throw new RecoveryError(404, "Kiosk not found");
    if (!["stacklens", "unknown"].includes(k.lock_state)) throw new RecoveryError(409, "This kiosk isn't held out of service by a StackLens lock");
    const fresh = k.last_validation_at && Date.now() - new Date(k.last_validation_at).getTime() <= VALIDATION_FRESH_SEC * 1000;
    if (!fresh || k.last_validation?.ok !== true) throw new RecoveryError(409, "Needs a passing validation from the agent less than 60 s old");
    const active = await client.query(
      `SELECT 1 FROM recovery_steps s JOIN recovery_executions x ON x.id = s.execution_id
        WHERE s.kiosk_id = $1 AND s.status = ANY($2::text[]) AND x.kind <> 'diagnostics'`,
      [kioskId, ACTIVE_STEP],
    );
    if (active.rowCount) throw new RecoveryError(409, "An action is in flight on this kiosk");

    const inc = await client.query(
      `SELECT id FROM incidents WHERE kiosk_id = $1 AND resolved_at IS NULL ORDER BY (status = 'escalated') DESC, opened_at DESC LIMIT 1`,
      [kioskId],
    );
    const incidentId = inc.rows[0]?.id ?? null;
    const x = await recordExecution(client, {
      kind: "return_to_service", incidentId, kioskId, storeId: k.store_id, playbookId: null, status: "queued",
      requestedBy: "user", requestedByUser: userId, evidence: { validation: k.last_validation, validated_at: k.last_validation_at },
    });
    await queueStep(client, x, kioskId, "release_lock", {});
    if (incidentId) await addTimeline(client, incidentId, "return_to_service_requested", { by: userId });
    return { executionId: x };
  });
}

// ---------- remote diagnostics (plan §6 phase 4) ----------

const DIAGNOSTICS_PER_HOUR = 20;

/**
 * Queues a read-only `collect_diagnostics` command. It goes through the same signed channel but
 * takes no lock and no `begin`, isn't cancelled by a store hold and never escalates. A request
 * while one is still open returns the open one.
 */
export async function requestDiagnostics(kioskId: number, userId: number | null, incidentId: number | null) {
  return inTransaction(async (client) => {
    const k = await client.query(`SELECT id, store_id, status, last_seen_at FROM kiosks WHERE id = $1 FOR UPDATE`, [kioskId]);
    if (!k.rows[0]) throw new RecoveryError(404, "Kiosk not found");
    const open = await client.query(
      `SELECT x.id FROM recovery_executions x WHERE x.kiosk_id = $1 AND x.kind = 'diagnostics' AND x.status = ANY($2::text[])
        ORDER BY x.id DESC LIMIT 1`,
      [kioskId, OPEN_EXECUTION],
    );
    const online = k.rows[0].status === "online" || k.rows[0].status === "degraded";
    if (open.rows[0]) return { executionId: open.rows[0].id as number, reused: true, kioskOnline: online };
    const recent = await client.query(
      `SELECT COUNT(*)::int AS n FROM recovery_executions WHERE kiosk_id = $1 AND kind = 'diagnostics' AND created_at > NOW() - INTERVAL '1 hour'`,
      [kioskId],
    );
    if (recent.rows[0].n >= DIAGNOSTICS_PER_HOUR) throw new RecoveryError(429, `At most ${DIAGNOSTICS_PER_HOUR} diagnostics per kiosk per hour`);
    let incident = incidentId;
    if (incident) {
      const i = await client.query(`SELECT id FROM incidents WHERE id = $1 AND (kiosk_id = $2 OR store_id = $3)`, [incident, kioskId, k.rows[0].store_id]);
      if (!i.rows[0]) incident = null;
    }
    const x = await recordExecution(client, {
      kind: "diagnostics", incidentId: incident, kioskId, storeId: k.rows[0].store_id, playbookId: null, status: "queued",
      requestedBy: userId ? "user" : "system", requestedByUser: userId,
    });
    await queueStep(client, x, kioskId, "collect_diagnostics", {});
    if (incident) await addTimeline(client, incident, "diagnostics_requested", { by: userId, kiosk_online: online });
    return { executionId: x, reused: false, kioskOnline: online };
  });
}

async function handleDiagnosticsResult(client: PoolClient, kioskId: number, st: any, status: string, payload: ResultPayload) {
  if (status === "collected") {
    await finishExecution(client, st.execution_id, "collected", null, "collected");
    if (st.incident_id) await addTimeline(client, st.incident_id, "diagnostics_collected", { command_id: Number(payload.command_id) });
    // Fresh evidence: rebuild the brief of every open incident on this kiosk and its store incident.
    await client.query(
      `UPDATE incidents SET brief_status = 'pending', brief_requested_at = NOW(), updated_at = NOW()
        WHERE resolved_at IS NULL AND (kiosk_id = $1 OR id IN (SELECT parent_incident_id FROM incidents WHERE kiosk_id = $1 AND resolved_at IS NULL))`,
      [kioskId],
    );
    return;
  }
  const reason = payload.reason ?? status;
  await finishExecution(client, st.execution_id, "failed", reason, status);
  if (st.incident_id) await addTimeline(client, st.incident_id, "diagnostics_failed", { reason, failed_step: payload.failed_step ?? null });
}

// ---------- remote desktop (plan §6 phase 4d, D10) ----------

/**
 * Queues the signed `open_remote_session` command for a session the caller has already checked
 * (technician, authenticator code, incident, limits). The agent takes the lock, checks payments and
 * calls begin before it opens the tunnel.
 */
export async function queueRemoteSession(client: PoolClient, s: { sessionId: number; kioskId: number; storeId: number | null; incidentId: number | null;
  userId: number; minutes: number; protocol: string }): Promise<number> {
  const x = await recordExecution(client, {
    kind: "remote_session", incidentId: s.incidentId, kioskId: s.kioskId, storeId: s.storeId, playbookId: null, status: "queued",
    requestedBy: "user", requestedByUser: s.userId, evidence: { remote_session_id: s.sessionId },
  });
  await queueStep(client, x, s.kioskId, "open_remote_session", { session_id: s.sessionId, minutes: s.minutes, protocol: s.protocol });
  return x;
}

/** Cancels a session's command if the agent hasn't claimed it yet. Returns true if it did. */
export async function cancelRemoteCommand(client: PoolClient, executionId: number): Promise<boolean> {
  const r = await client.query(
    `UPDATE recovery_steps SET status = 'cancelled' WHERE execution_id = $1 AND status IN ('queued', 'sent') AND claimed_at IS NULL RETURNING id`,
    [executionId],
  );
  if (!r.rowCount) return false;
  await finishExecution(client, executionId, "cancelled", "session_ended_before_delivery");
  return true;
}

async function endRemoteSessionRow(client: PoolClient, executionId: number, status: string, reason: string, incidentId: number | null, result?: unknown) {
  const r = await client.query(
    `UPDATE remote_sessions SET status = $2, end_reason = COALESCE(end_reason, $3), ended_at = COALESCE(ended_at, NOW()), result = COALESCE($4, result)
      WHERE execution_id = $1 AND status NOT IN ('ended', 'refused', 'failed') RETURNING id`,
    [executionId, status, reason, result ?? null],
  );
  if (r.rows[0] && incidentId) await addTimeline(client, incidentId, "remote_session_ended", { session_id: r.rows[0].id, status, reason });
}

async function handleRemoteResult(client: PoolClient, st: any, status: string, payload: ResultPayload) {
  const reason = payload.reason ?? null;
  const ok = status === "ended";
  const refused = status === "skipped" || status === "rejected";
  await finishExecution(client, st.execution_id, ok ? "ended" : refused ? "skipped" : "failed", reason, status);
  const s = await client.query(`SELECT id, end_reason FROM remote_sessions WHERE execution_id = $1`, [st.execution_id]);
  const endReason = refused ? reason : s.rows[0]?.end_reason ?? reason ?? (ok ? "ended" : "failed");
  await client.query(
    `UPDATE remote_sessions SET status = $2, end_reason = $3, ended_at = COALESCE(ended_at, NOW()), result = $4 WHERE execution_id = $1`,
    [st.execution_id, ok ? "ended" : refused ? "refused" : "failed", endReason, payload],
  );
  const lockAfter = payload.lock?.state_after ?? null;
  if (st.incident_id) {
    await addTimeline(client, st.incident_id, "remote_session_ended", {
      session_id: s.rows[0]?.id ?? null, status: ok ? "ended" : refused ? "refused" : "failed", reason: endReason,
      health_check: payload.validation?.ok ?? null, lock_after: lockAfter,
    });
    // The kiosk failed its health check after the session: it stays out of service (plan §3).
    if (!ok && !refused && lockAfter && lockAfter !== "released" && lockAfter !== "none") {
      await escalate(client, st.incident_id, "remote_session_left_kiosk_locked", { reason });
    }
  }
}

// ---------- sweeps ----------

/** No result by the deadline → outcome_unknown and escalate; never a second command (rule 9, T14). */
export async function sweepDeadlines() {
  await inTransaction(async (client) => {
    const r = await client.query(
      `UPDATE recovery_steps SET status = 'outcome_unknown'
        WHERE status IN ('sent', 'claimed', 'in_flight') AND result_deadline < NOW()
        RETURNING id, execution_id, in_flight_at`,
    );
    for (const s of r.rows) {
      const x = await client.query(`SELECT incident_id, kind FROM recovery_executions WHERE id = $1`, [s.execution_id]);
      if (x.rows[0]?.kind === "remote_session") {
        await finishExecution(client, s.execution_id, "outcome_unknown", "no_result_by_deadline");
        await endRemoteSessionRow(client, s.execution_id, "failed", "no_result_from_kiosk", x.rows[0].incident_id);
        continue;
      }
      if (x.rows[0]?.kind === "diagnostics") {
        await finishExecution(client, s.execution_id, "failed", "no_result_by_deadline", "failed");
        if (x.rows[0].incident_id) await addTimeline(client, x.rows[0].incident_id, "diagnostics_failed", { command_id: Number(s.id), reason: "no_result_by_deadline" });
        continue;
      }
      await finishExecution(client, s.execution_id, "outcome_unknown", "no_result_by_deadline");
      const incidentId = x.rows[0]?.incident_id ?? null;
      if (incidentId) {
        await addTimeline(client, incidentId, "outcome_unknown", { command_id: Number(s.id), action_may_have_run: !!s.in_flight_at });
        if (isFix(x.rows[0].kind)) await escalate(client, incidentId, "outcome_unknown", { action_may_have_run: !!s.in_flight_at });
      }
    }
    // Commands that never reached the agent.
    const stale = await client.query(
      `UPDATE recovery_steps SET status = 'expired'
        WHERE status = 'queued' AND COALESCE(not_before, created_at) < NOW() - INTERVAL '2 minutes'
        RETURNING execution_id`,
    );
    for (const s of stale.rows) {
      const x = await client.query(`SELECT incident_id, kind FROM recovery_executions WHERE id = $1`, [s.execution_id]);
      await finishExecution(client, s.execution_id, "skipped", "not_delivered");
      if (x.rows[0]?.kind === "remote_session") await endRemoteSessionRow(client, s.execution_id, "failed", "kiosk_did_not_answer", x.rows[0].incident_id);
      if (x.rows[0]?.kind === "diagnostics" && x.rows[0].incident_id) {
        await addTimeline(client, x.rows[0].incident_id, "diagnostics_failed", { reason: "not_delivered" });
      }
      if (isFix(x.rows[0]?.kind)) await escalate(client, x.rows[0].incident_id, "kiosk_unreachable");
    }
  });
}

export async function sweepApprovals() {
  await inTransaction(async (client) => {
    const r = await client.query(
      `UPDATE approvals SET decision = 'expired', decided_at = NOW()
        WHERE decision IS NULL AND expires_at < NOW() RETURNING execution_id`,
    );
    for (const a of r.rows) {
      const x = await client.query(`SELECT incident_id FROM recovery_executions WHERE id = $1`, [a.execution_id]);
      await finishExecution(client, a.execution_id, "skipped", "approval_expired");
      await escalate(client, x.rows[0]?.incident_id ?? null, "approval_expired");
    }
  });
}

/** One recovery cycle; called from the rule engine loop. */
export async function runRecoveryCycle() {
  await sweepDeadlines();
  await sweepApprovals();
  await planRecoveries();
}
