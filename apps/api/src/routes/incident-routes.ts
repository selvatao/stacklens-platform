import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { pool } from "../database/db.js";
import { recoveryForIncident } from "./recovery-routes.js";
import { RecoveryError, requestDiagnostics } from "../services/recovery/recovery-engine.js";
import { requestBrief } from "../services/incidents/brief.js";
import { redactText } from "../services/redact.js";
import { InvestigatorError, investigatorState, requestInvestigation } from "../services/incidents/investigator.js";
import { ProposalError, decideAdvice, proposalsForIncident } from "../services/incidents/proposals.js";
import { sessionsFor } from "../services/remote/remote-sessions.js";
import { approveCloseoutDraft, draftCloseout, latestCloseoutDraft } from "../services/knowledge/drafts.js";
import { KnowledgeError } from "../services/knowledge/knowledge.js";

/**
 * Kiosk and store incidents (plan §6 phase 2). Mounted at /api/incidents; the API gate has
 * already checked the user login.
 */
const router = Router();

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const role = req.user?.role;
  if (role !== "admin" && role !== "super_admin") {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

const LIST_COLUMNS = `
  i.id, i.scope, i.kiosk_id, i.store_id, i.parent_incident_id, i.rule_id, i.type, i.severity, i.status,
  i.source, i.occurred_offline, i.title, i.details, i.event_count, i.opened_at, i.alerted_at,
  i.last_fault_at, i.resolved_at, i.resolution, i.hold_active, i.rca_status, i.brief_status,
  s.store_number, k.kiosk_number,
  (SELECT COUNT(*)::int FROM incidents c WHERE c.parent_incident_id = i.id) AS child_count,
  (SELECT COALESCE(jsonb_object_agg(o.channel || ':' || o.notification_type, o.status), '{}'::jsonb)
     FROM notification_outbox o WHERE o.incident_id = i.id) AS notifications`;

router.get("/", async (req, res) => {
  const status = String(req.query.status ?? "active");
  const kioskId = req.query.kiosk_id ? Number(req.query.kiosk_id) : null;
  const limit = Math.min(Number(req.query.limit ?? 100) || 100, 500);
  const where: string[] = [];
  const params: unknown[] = [];
  if (status === "active") where.push("i.resolved_at IS NULL");
  else if (status === "resolved") where.push("i.resolved_at IS NOT NULL");
  if (kioskId !== null && Number.isInteger(kioskId)) {
    params.push(kioskId);
    where.push(`i.kiosk_id = $${params.length}`);
  }
  params.push(limit);
  try {
    const { rows } = await pool.query(
      `SELECT ${LIST_COLUMNS}
         FROM incidents i
         LEFT JOIN stores s ON s.id = i.store_id
         LEFT JOIN kiosks k ON k.id = i.kiosk_id
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY (i.resolved_at IS NULL) DESC, i.opened_at DESC
        LIMIT $${params.length}`,
      params,
    );
    const counts = await pool.query(
      `SELECT severity, COUNT(*)::int AS n FROM incidents
        WHERE resolved_at IS NULL AND parent_incident_id IS NULL GROUP BY severity`,
    );
    res.json({
      incidents: rows,
      active_by_severity: Object.fromEntries(counts.rows.map((r) => [r.severity, r.n])),
    });
  } catch (err) {
    console.error("❌ [Incidents] List failed:", err);
    res.status(500).json({ error: "Failed to load incidents" });
  }
});

router.get("/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid incident id" });
    return;
  }
  try {
    const inc = await pool.query(
      `SELECT ${LIST_COLUMNS}, i.rca, i.hold_released_at, u.username AS hold_released_by,
              i.brief, i.brief_requested_at, i.confirmed_cause, i.action_taken, i.outcome, i.outcome_at, uo.username AS outcome_by,
              (SELECT f.rating FROM brief_feedback f WHERE f.incident_id = i.id AND f.user_id IS NOT DISTINCT FROM $2
                  AND f.brief_generated_at = (i.brief->>'generated_at')::timestamptz ORDER BY f.id DESC LIMIT 1) AS my_brief_rating
         FROM incidents i
         LEFT JOIN stores s ON s.id = i.store_id
         LEFT JOIN kiosks k ON k.id = i.kiosk_id
         LEFT JOIN users u ON u.id = i.hold_released_by
         LEFT JOIN users uo ON uo.id = i.outcome_by
        WHERE i.id = $1`,
      [id, req.user?.id ?? null],
    );
    if (inc.rows.length === 0) {
      res.status(404).json({ error: "Incident not found" });
      return;
    }
    const [children, timeline, outbox, recovery, support, investigations] = await Promise.all([
      pool.query(
        `SELECT ${LIST_COLUMNS} FROM incidents i
           LEFT JOIN stores s ON s.id = i.store_id LEFT JOIN kiosks k ON k.id = i.kiosk_id
          WHERE i.parent_incident_id = $1 ORDER BY i.opened_at`,
        [id],
      ),
      pool.query(`SELECT at, kind, detail FROM incident_timeline WHERE incident_id = $1 ORDER BY at, id`, [id]),
      pool.query(
        `SELECT channel, notification_type, status, attempts, ambiguous, provider_ref, last_error, delivered_at, created_at
           FROM notification_outbox WHERE incident_id = $1 ORDER BY id`,
        [id],
      ),
      recoveryForIncident(id),
      supportSnapshot(inc.rows[0]),
      investigationsFor(id, req.user?.id ?? null),
    ]);
    const remote_sessions = await sessionsFor({ incidentId: id });
    res.json({ incident: inc.rows[0], children: children.rows, timeline: timeline.rows, notifications: outbox.rows, recovery, support, investigations, remote_sessions });
  } catch (err) {
    console.error("❌ [Incidents] Detail failed:", err);
    res.status(500).json({ error: "Failed to load incident" });
  }
});

// ---------- remote support (plan §6 phase 4) ----------

const LIVE_FRESH_SEC = 60;

/**
 * Everything support needs on one screen: the kiosk as last seen, its latest live sample (marked
 * stale when old), the latest diagnostics and the playbook's state. Replayed data is labelled so it
 * can't be mistaken for live state (plan §5 rule 15).
 */
async function supportSnapshot(inc: any) {
  if (inc.scope === "store") {
    const k = await pool.query(
      `SELECT k.id, k.kiosk_number, k.status, k.last_seen_at, k.app_version, k.screen_state, k.lock_state
         FROM kiosks k WHERE k.store_id = $1 AND k.device_uid IS NOT NULL ORDER BY k.kiosk_number`,
      [inc.store_id],
    );
    return { scope: "store", store_kiosks: k.rows };
  }
  if (!inc.kiosk_id) return null;
  const [kiosk, live, replayed, diags, errors, playbook] = await Promise.all([
    pool.query(
      `SELECT id, kiosk_number, status, last_seen_at, agent_version, app_version, app_version_at, screen_state, screen_state_at,
              lock_state, lock_checked_at, payment_state, payment_state_at, last_validation, last_validation_at,
              breaker_open_at, maintenance_until
         FROM kiosks WHERE id = $1`,
      [inc.kiosk_id],
    ),
    pool.query(
      `SELECT observed_at, received_at, cpu, mem, disk, net_ok, app_ready, app_health_ms, printer_state, spooler_state, extra
         FROM telemetry_samples WHERE kiosk_id = $1 AND delivery = 'live' ORDER BY observed_at DESC LIMIT 1`,
      [inc.kiosk_id],
    ),
    pool.query(
      `SELECT MAX(observed_at) AS observed_at, MAX(received_at) AS received_at, COUNT(*)::int AS n
         FROM telemetry_samples WHERE kiosk_id = $1 AND delivery = 'replayed' AND received_at > NOW() - INTERVAL '1 hour'`,
      [inc.kiosk_id],
    ),
    pool.query(
      `SELECT x.id, x.status, x.skip_reason, x.created_at, x.finished_at, x.incident_id, u.username AS requested_by,
              s.status AS step_status, s.result, s.sent_at, s.result_received_at, s.output->'diagnostics' AS diagnostics
         FROM recovery_executions x
         JOIN recovery_steps s ON s.execution_id = x.id
         LEFT JOIN users u ON u.id = x.requested_by_user
        WHERE x.kiosk_id = $1 AND x.kind = 'diagnostics'
        ORDER BY x.id DESC LIMIT 5`,
      [inc.kiosk_id],
    ),
    pool.query(
      `SELECT observed_at, delivery, payload->>'line' AS line FROM device_events
        WHERE kiosk_id = $1 AND type = 'app_error' AND observed_at > NOW() - INTERVAL '24 hours'
        ORDER BY observed_at DESC LIMIT 10`,
      [inc.kiosk_id],
    ),
    pool.query(`SELECT name, scenario, action, approval_mode, enabled, dry_run FROM playbooks WHERE incident_type = $1`, [inc.type]),
  ]);
  const sample = live.rows[0] ?? null;
  const ageSec = sample ? Math.round((Date.now() - new Date(sample.observed_at).getTime()) / 1000) : null;
  // An offline kiosk has no live state, however recent its last sample.
  const offline = !["online", "degraded"].includes(kiosk.rows[0]?.status);
  const latest = diags.rows.find((r) => r.diagnostics) ?? null; // newest collected, even while a new one runs
  return {
    scope: "kiosk",
    kiosk: kiosk.rows[0] ?? null,
    live_sample: sample ? { ...sample, age_sec: ageSec, stale: offline || ageSec === null || ageSec > LIVE_FRESH_SEC } : null,
    // A backlog uploaded after a reconnect: history, not current state.
    replayed_recently: replayed.rows[0]?.n ? replayed.rows[0] : null,
    diagnostics: latest,
    diagnostics_requests: diags.rows.map(({ diagnostics, ...r }) => r),
    error_timeline: errors.rows.map((e) => ({ ...e, line: e.line ? redactText(e.line) : null })),
    playbook: playbook.rows[0] ?? null,
  };
}

function incidentId(req: Request, res: Response): number | null {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "Invalid incident id" });
    return null;
  }
  return id;
}

/** Refresh diagnostics: a read-only signed command to the incident's kiosk (T26, T28). */
router.post("/:id/diagnostics", async (req, res) => {
  const id = incidentId(req, res);
  if (!id) return;
  try {
    const inc = await pool.query(`SELECT kiosk_id, scope FROM incidents WHERE id = $1`, [id]);
    if (!inc.rows[0]) {
      res.status(404).json({ error: "Incident not found" });
      return;
    }
    if (!inc.rows[0].kiosk_id) {
      res.status(400).json({ error: "This is a store incident: refresh diagnostics from one of its kiosks" });
      return;
    }
    const r = await requestDiagnostics(inc.rows[0].kiosk_id, req.user?.id ?? null, id);
    res.status(202).json({ execution_id: r.executionId, reused: r.reused, kiosk_online: r.kioskOnline });
  } catch (err) {
    if (err instanceof RecoveryError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("❌ [Incidents] Diagnostics request failed:", err);
    res.status(500).json({ error: "Failed to request diagnostics" });
  }
});

/** Ask for a new brief, e.g. after something changed that StackLens can't see. */
router.post("/:id/brief", async (req, res) => {
  const id = incidentId(req, res);
  if (!id) return;
  try {
    await requestBrief(null, id);
    res.status(202).json({ ok: true });
  } catch (err) {
    console.error("❌ [Incidents] Brief request failed:", err);
    res.status(500).json({ error: "Failed to request a brief" });
  }
});

// ---------- AI investigator (plan §6 phase 5a) ----------

async function investigationsFor(incidentId: number, userId: number | null) {
  const v = await pool.query(
    `SELECT v.id, v.trigger, v.status, v.model, v.findings, v.classification, v.stop_reason, v.error, v.tool_calls,
            v.input_tokens, v.output_tokens, v.cache_read_tokens, v.created_at, v.started_at, v.finished_at, u.username AS requested_by,
            (SELECT f.rating FROM brief_feedback f WHERE f.incident_id = v.incident_id AND f.brief_arm = 'investigator'
                AND f.user_id IS NOT DISTINCT FROM $2 AND f.brief_generated_at = v.finished_at ORDER BY f.id DESC LIMIT 1) AS my_rating
       FROM investigations v LEFT JOIN users u ON u.id = v.requested_by
      WHERE v.incident_id = $1 ORDER BY v.id DESC LIMIT 5`,
    [incidentId, userId],
  );
  const latest = v.rows[0];
  const steps = latest
    ? await pool.query(
        `SELECT seq, tool, input, ok, result, result_bytes, duration_ms, at FROM investigation_steps WHERE investigation_id = $1 ORDER BY seq`,
        [latest.id],
      )
    : { rows: [] as any[] };
  const [state, proposals] = await Promise.all([investigatorState(), proposalsForIncident(incidentId)]);
  return { state: { enabled: state.enabled, env_on: state.env_on, key_set: state.key_set, switch_on: state.switch_on }, runs: v.rows, steps: steps.rows, proposals };
}

/** Accept or decline a store staff or technician proposal (phase 5b). Kiosk actions go through approvals. */
router.post("/:id/proposals/:pid/decision", async (req, res) => {
  const id = incidentId(req, res);
  const pid = Number(req.params.pid);
  if (!id) return;
  const parsed = z.object({ accept: z.boolean(), reason: z.string().trim().max(300).optional() }).strict().safeParse(req.body ?? {});
  if (!Number.isInteger(pid) || pid <= 0 || !parsed.success) {
    res.status(400).json({ error: "Invalid decision" });
    return;
  }
  try {
    res.json(await decideAdvice(id, pid, parsed.data.accept, req.user?.id ?? null, parsed.data.reason ? redactText(parsed.data.reason) : undefined));
  } catch (err) {
    if (err instanceof ProposalError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("❌ [Incidents] Proposal decision failed:", err);
    res.status(500).json({ error: "Failed to save the decision" });
  }
});

/** Investigate: start a read-only AI investigation now. Any signed-in user may ask. */
router.post("/:id/investigate", async (req, res) => {
  const id = incidentId(req, res);
  if (!id) return;
  try {
    const investigationId = await requestInvestigation(id, req.user?.id ?? null);
    res.status(202).json({ investigation_id: investigationId });
  } catch (err) {
    if (err instanceof InvestigatorError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("❌ [Incidents] Investigation request failed:", err);
    res.status(500).json({ error: "Failed to start an investigation" });
  }
});

/** Rating of an investigation's findings, counted as the "investigator" arm of the T27 comparison. */
router.post("/:id/investigations/:iid/feedback", async (req, res) => {
  const id = incidentId(req, res);
  const iid = Number(req.params.iid);
  if (!id) return;
  const parsed = z.object({ rating: z.enum(["helpful", "wrong_cause", "unsafe_next_step", "not_useful"]) }).strict().safeParse(req.body ?? {});
  if (!Number.isInteger(iid) || !parsed.success) {
    res.status(400).json({ error: "Invalid feedback" });
    return;
  }
  try {
    const v = await pool.query(`SELECT model, finished_at FROM investigations WHERE id = $1 AND incident_id = $2 AND status = 'done'`, [iid, id]);
    if (!v.rows[0]) {
      res.status(409).json({ error: "No finished investigation with that id on this incident" });
      return;
    }
    // The run is keyed by its finished_at, copied in SQL: a JS Date would drop the microseconds and never match again.
    await pool.query(
      `DELETE FROM brief_feedback WHERE incident_id = $1 AND brief_arm = 'investigator' AND user_id IS NOT DISTINCT FROM $2
          AND brief_generated_at = (SELECT finished_at FROM investigations WHERE id = $3)`,
      [id, req.user?.id ?? null, iid],
    );
    await pool.query(
      `INSERT INTO brief_feedback (incident_id, brief_source, brief_arm, brief_generated_at, rating, user_id)
       SELECT $1, $2, 'investigator', finished_at, $4, $5 FROM investigations WHERE id = $3`,
      [id, v.rows[0].model ?? "investigator", iid, parsed.data.rating, req.user?.id ?? null],
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ [Incidents] Investigation feedback failed:", err);
    res.status(500).json({ error: "Failed to save feedback" });
  }
});

const briefFeedbackBody = z.object({
  rating: z.enum(["helpful", "wrong_cause", "unsafe_next_step", "not_useful"]),
  comment: z.string().trim().max(500).optional(),
}).strict();

/** Operator feedback on the brief shown now (T27: rules vs AI). One rating per person per brief. */
router.post("/:id/brief-feedback", async (req, res) => {
  const id = incidentId(req, res);
  if (!id) return;
  const parsed = briefFeedbackBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid feedback", details: parsed.error.flatten() });
    return;
  }
  try {
    const inc = await pool.query(`SELECT brief FROM incidents WHERE id = $1`, [id]);
    const brief = inc.rows[0]?.brief;
    if (!brief) {
      res.status(409).json({ error: "This incident has no brief yet" });
      return;
    }
    await pool.query(
      `DELETE FROM brief_feedback WHERE incident_id = $1 AND user_id IS NOT DISTINCT FROM $2 AND brief_generated_at = $3::timestamptz`,
      [id, req.user?.id ?? null, brief.generated_at],
    );
    await pool.query(
      `INSERT INTO brief_feedback (incident_id, brief_source, brief_arm, brief_generated_at, rating, comment, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, brief.source ?? "rules", brief.arm ?? "rules", brief.generated_at, parsed.data.rating,
       parsed.data.comment ? redactText(parsed.data.comment) : null, req.user?.id ?? null],
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ [Incidents] Brief feedback failed:", err);
    res.status(500).json({ error: "Failed to save feedback" });
  }
});

const outcomeBody = z.object({
  confirmed_cause: z.string().trim().min(3).max(300),
  action_taken: z.string().trim().max(300).optional().default(""),
  outcome: z.enum(["fixed", "not_fixed", "self_resolved", "other"]),
  /** The close-out draft this outcome was edited from (phase 6c), to record how much it changed. */
  draft_id: z.number().int().positive().optional(),
}).strict();

/** A proposed close-out from the incident's own record (plan §6 phase 6c). The operator edits it. */
router.post("/:id/closeout-draft", async (req, res) => {
  const id = incidentId(req, res);
  if (!id) return;
  try {
    res.status(201).json(await draftCloseout(id, req.user?.id ?? null));
  } catch (err) {
    if (err instanceof KnowledgeError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("❌ [Incidents] Close-out draft failed:", err);
    res.status(500).json({ error: "Failed to draft the close-out" });
  }
});

router.get("/:id/closeout-draft", async (req, res) => {
  const id = incidentId(req, res);
  if (!id) return;
  try {
    res.json({ draft: await latestCloseoutDraft(id) });
  } catch (err) {
    console.error("❌ [Incidents] Reading the close-out draft failed:", err);
    res.status(500).json({ error: "Failed to read the close-out draft" });
  }
});

/**
 * The operator's confirmed cause, action and outcome. Later briefs cite resolved incidents with an
 * outcome, and the dry-run report uses them (plan §6 phase 4).
 */
router.post("/:id/outcome", async (req, res) => {
  const id = incidentId(req, res);
  if (!id) return;
  const parsed = outcomeBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid outcome", details: parsed.error.flatten() });
    return;
  }
  const o = parsed.data;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `UPDATE incidents SET confirmed_cause = $2, action_taken = NULLIF($3, ''), outcome = $4, outcome_by = $5, outcome_at = NOW(), updated_at = NOW()
        WHERE id = $1 RETURNING id`,
      [id, redactText(o.confirmed_cause), redactText(o.action_taken), o.outcome, req.user?.id ?? null],
    );
    if (r.rowCount !== 1) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Incident not found" });
      return;
    }
    const fromDraft = o.draft_id
      ? await approveCloseoutDraft(client, o.draft_id, id,
        { confirmed_cause: redactText(o.confirmed_cause), action_taken: redactText(o.action_taken), outcome: o.outcome }, req.user?.id ?? null)
      : null;
    await client.query(`INSERT INTO incident_timeline (incident_id, kind, detail) VALUES ($1, 'outcome_recorded', $2)`, [
      id,
      { by: req.user?.username ?? req.user?.id, outcome: o.outcome, ...(fromDraft ? { draft_id: o.draft_id, draft_edits: fromDraft.edit_class } : {}) },
    ]);
    await client.query("COMMIT");
    res.json({ ok: true, ...(fromDraft ? { draft: fromDraft } : {}) });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err instanceof KnowledgeError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("❌ [Incidents] Outcome failed:", err);
    res.status(500).json({ error: "Failed to record the outcome" });
  } finally {
    client.release();
  }
});

/** An operator can release a store-wide hold before the store incident resolves (plan §3, D4). */
router.post("/:id/release-hold", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid incident id" });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `UPDATE incidents SET hold_active = FALSE, hold_released_by = $2, hold_released_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND scope = 'store' AND hold_active RETURNING id`,
      [id, req.user?.id ?? null],
    );
    if (r.rowCount !== 1) {
      await client.query("ROLLBACK");
      res.status(409).json({ error: "No active hold on this incident" });
      return;
    }
    await client.query(`INSERT INTO incident_timeline (incident_id, kind, detail) VALUES ($1, 'hold_released', $2)`, [
      id,
      { by: req.user?.username ?? req.user?.id },
    ]);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("❌ [Incidents] Release hold failed:", err);
    res.status(500).json({ error: "Failed to release hold" });
  } finally {
    client.release();
  }
});

export default router;
