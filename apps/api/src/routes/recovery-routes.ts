import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { pool } from "../database/db.js";
import { RecoveryError, decideApproval, requestDiagnostics, requestReturnToService } from "../services/recovery/recovery-engine.js";
import { dryRunReport } from "../services/recovery/dry-run-report.js";
import { briefComparison, earlyWarningReport, incidentsCsv, recoveryAnalytics } from "../services/recovery/analytics.js";
import { computeBaselines } from "../services/incidents/baselines.js";
import { investigatorState, setInvestigatorSwitch } from "../services/incidents/investigator.js";
import { ProposalError, proposalTypes, setProposeType } from "../services/incidents/proposals.js";
import { commandKeyHandovers, commandPublicKey, keyFingerprint, rotateCommandKey } from "../services/recovery/signing.js";

/**
 * Recovery for operators (plan §6 phase 3): playbooks, approvals, Return to service, the circuit
 * breaker and maintenance windows. Mounted at /api/recovery; the API gate has checked the login.
 * Anything that changes what recovery may do needs an admin.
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

function fail(res: Response, err: unknown, what: string) {
  if (err instanceof RecoveryError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error(`❌ [Recovery] ${what} failed:`, err);
  res.status(500).json({ error: `${what} failed` });
}

const intId = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// ---------- playbooks (editor v0) ----------

router.get("/playbooks", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.*, u.username AS updated_by_name,
              (SELECT COUNT(*)::int FROM recovery_executions x WHERE x.playbook_id = p.id AND x.created_at > NOW() - INTERVAL '7 days') AS runs_7d
         FROM playbooks p LEFT JOIN users u ON u.id = p.updated_by
        ORDER BY p.id`,
    );
    res.json({ playbooks: rows });
  } catch (err) {
    fail(res, err, "Playbook list");
  }
});

const playbookPatch = z
  .object({
    enabled: z.boolean(),
    dry_run: z.boolean(),
    approval_mode: z.enum(["auto", "approval", "never"]),
    requires_payment_lock: z.boolean(),
    correlation_delay_sec: z.number().int().min(0).max(3600),
    cooldown_sec: z.number().int().min(0).max(86400),
    result_timeout_sec: z.number().int().min(15).max(1800),
    approval_timeout_min: z.number().int().min(1).max(240),
    payment_retry_sec: z.number().int().min(0).max(1800),
  })
  .partial()
  .strict();

router.patch("/playbooks/:id", requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  const parsed = playbookPatch.safeParse(req.body ?? {});
  if (!id || !parsed.success || Object.keys(parsed.data).length === 0) {
    res.status(400).json({ error: "Invalid playbook change", details: parsed.success ? undefined : parsed.error.flatten() });
    return;
  }
  const fields = Object.entries(parsed.data);
  // A playbook whose action restarts something can't drop the payment safeguard (plan §5 rule 2).
  if (parsed.data.requires_payment_lock === false) {
    const pb = await pool.query(`SELECT action FROM playbooks WHERE id = $1`, [id]);
    if (pb.rows[0] && pb.rows[0].action !== "none") {
      res.status(400).json({ error: "This playbook's action needs the maintenance lock and payment check" });
      return;
    }
  }
  try {
    const sets = fields.map(([k], i) => `${k} = $${i + 2}`).join(", ");
    const r = await pool.query(
      `UPDATE playbooks SET ${sets}, updated_by = $${fields.length + 2}, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, ...fields.map(([, v]) => v), req.user?.id ?? null],
    );
    if (r.rowCount === 0) {
      res.status(404).json({ error: "Playbook not found" });
      return;
    }
    console.log(`🛠️ [Recovery] Playbook ${id} changed by ${req.user?.username ?? req.user?.id}: ${JSON.stringify(parsed.data)}`);
    res.json({ playbook: r.rows[0] });
  } catch (err) {
    fail(res, err, "Playbook update");
  }
});

// ---------- approvals ----------

router.get("/approvals", async (req, res) => {
  const pending = String(req.query.status ?? "pending") === "pending";
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.requested_at, a.expires_at, a.context, a.decision, a.decided_at, a.reason, u.username AS decided_by,
              x.id AS execution_id, x.incident_id, x.status AS execution_status, x.kind,
              p.name AS playbook, p.action, i.title, i.severity, i.type, k.id AS kiosk_id, k.kiosk_number, s.store_number
         FROM approvals a
         JOIN recovery_executions x ON x.id = a.execution_id
         JOIN playbooks p ON p.id = x.playbook_id
         JOIN incidents i ON i.id = x.incident_id
         JOIN kiosks k ON k.id = x.kiosk_id
         LEFT JOIN stores s ON s.id = k.store_id
         LEFT JOIN users u ON u.id = a.decided_by
        WHERE ${pending ? "a.decision IS NULL" : "TRUE"}
        ORDER BY a.requested_at DESC
        LIMIT 100`,
    );
    res.json({ approvals: rows });
  } catch (err) {
    fail(res, err, "Approval list");
  }
});

const decision = z.object({ reason: z.string().max(500).optional() }).strict();

for (const verb of ["approve", "reject"] as const) {
  router.post(`/approvals/:id/${verb}`, requireAdmin, async (req, res) => {
    const id = intId(req.params.id);
    const parsed = decision.safeParse(req.body ?? {});
    if (!id || !parsed.success) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }
    try {
      const result = await decideApproval(id, req.user?.id ?? null, verb === "approve", parsed.data.reason);
      // A superseded approval sends nothing (plan §5 rule 8, T13); say so plainly.
      res.status(result.status === "superseded" ? 409 : 200).json(result);
    } catch (err) {
      fail(res, err, `Approval ${verb}`);
    }
  });
}

// ---------- kiosk controls ----------

/** Return to service: releases the StackLens lock after a fresh validation (plan §5 rule 17). */
router.post("/kiosks/:id/return-to-service", requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid kiosk id" });
    return;
  }
  try {
    const r = await requestReturnToService(id, req.user?.id ?? null);
    console.log(`🔓 [Recovery] Return to service for kiosk ${id} requested by ${req.user?.username ?? req.user?.id}`);
    res.status(202).json(r);
  } catch (err) {
    fail(res, err, "Return to service");
  }
});

router.post("/kiosks/:id/reset-breaker", requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid kiosk id" });
    return;
  }
  try {
    const r = await pool.query(
      `UPDATE kiosks SET breaker_open_at = NULL, breaker_reason = NULL WHERE id = $1 AND breaker_open_at IS NOT NULL RETURNING id`,
      [id],
    );
    if (r.rowCount === 0) {
      res.status(409).json({ error: "The circuit breaker isn't open" });
      return;
    }
    console.log(`🔁 [Recovery] Circuit breaker reset for kiosk ${id} by ${req.user?.username ?? req.user?.id}`);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, "Breaker reset");
  }
});

const maintenance = z.object({ minutes: z.number().int().min(0).max(24 * 60) }).strict();

/** Automatic recovery doesn't run on a kiosk in a maintenance window (plan §5 rule 1). */
router.put("/kiosks/:id/maintenance", requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  const parsed = maintenance.safeParse(req.body ?? {});
  if (!id || !parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }
  try {
    const r = await pool.query(
      `UPDATE kiosks SET maintenance_until = CASE WHEN $2 > 0 THEN NOW() + make_interval(mins => $2) END WHERE id = $1
       RETURNING maintenance_until`,
      [id, parsed.data.minutes],
    );
    if (r.rowCount === 0) {
      res.status(404).json({ error: "Kiosk not found" });
      return;
    }
    res.json({ maintenance_until: r.rows[0].maintenance_until });
  } catch (err) {
    fail(res, err, "Maintenance window");
  }
});

// ---------- remote support (plan §6 phase 4) ----------

/** Refresh diagnostics from the kiosk page. Read-only, so any signed-in user may ask. */
router.post("/kiosks/:id/diagnostics", async (req, res) => {
  const id = intId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid kiosk id" });
    return;
  }
  try {
    const r = await requestDiagnostics(id, req.user?.id ?? null, null);
    res.status(202).json({ execution_id: r.executionId, reused: r.reused, kiosk_online: r.kioskOnline });
  } catch (err) {
    fail(res, err, "Diagnostics request");
  }
});

/** The latest diagnostics for a kiosk (kiosk page). */
router.get("/kiosks/:id/diagnostics", async (req, res) => {
  const id = intId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid kiosk id" });
    return;
  }
  try {
    const { rows } = await pool.query(
      `SELECT x.id, x.status, x.skip_reason, x.created_at, x.finished_at, x.incident_id, u.username AS requested_by,
              s.status AS step_status, s.result_received_at, s.output->'diagnostics' AS diagnostics
         FROM recovery_executions x
         JOIN recovery_steps s ON s.execution_id = x.id
         LEFT JOIN users u ON u.id = x.requested_by_user
        WHERE x.kiosk_id = $1 AND x.kind = 'diagnostics'
        ORDER BY x.id DESC LIMIT 5`,
      [id],
    );
    // Full data only for the newest collected result, so it stays visible while a new request runs.
    const newest = rows.findIndex((r) => r.diagnostics);
    res.json({ requests: rows.map(({ diagnostics, ...r }, i) => (i === newest ? { ...r, diagnostics } : r)) });
  } catch (err) {
    fail(res, err, "Diagnostics list");
  }
});

/** The current approved runbook for each incident type. */
router.get("/runbooks", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (incident_type) * FROM runbooks ORDER BY incident_type, version DESC`,
    );
    res.json({ runbooks: rows });
  } catch (err) {
    fail(res, err, "Runbook list");
  }
});

/** Dry-run evidence: what each playbook would have done compared with what happened next. */
router.get("/reports/dry-run", async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days ?? 7) || 7, 1), 90);
  try {
    res.json(await dryRunReport(days));
  } catch (err) {
    fail(res, err, "Dry-run report");
  }
});

// ---------- POC measurement (plan §6 phase 4, §8) ----------

const reportDays = (v: unknown) => Math.min(Math.max(Number(v ?? 7) || 7, 1), 90);

router.get("/reports/early-warning", async (req, res) => {
  try {
    res.json(await earlyWarningReport(reportDays(req.query.days)));
  } catch (err) {
    fail(res, err, "Early-warning report");
  }
});

router.get("/reports/briefs", async (req, res) => {
  try {
    res.json(await briefComparison(reportDays(req.query.days)));
  } catch (err) {
    fail(res, err, "Brief comparison");
  }
});

router.get("/reports/recovery", async (req, res) => {
  try {
    res.json(await recoveryAnalytics(reportDays(req.query.days)));
  } catch (err) {
    fail(res, err, "Recovery analytics");
  }
});

/** Incident history export (CSV). Text fields are redacted and guarded against spreadsheet formulas. */
router.get("/reports/incidents.csv", async (req, res) => {
  const days = reportDays(req.query.days);
  try {
    const csv = await incidentsCsv(days);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="stacklens-incidents-${days}d.csv"`);
    res.send(csv);
  } catch (err) {
    fail(res, err, "Incident export");
  }
});

/** Recompute the S5 baselines now (they also recompute every 10 minutes). */
router.post("/baselines/refresh", requireAdmin, async (_req, res) => {
  try {
    res.json({ updated: await computeBaselines() });
  } catch (err) {
    fail(res, err, "Baseline refresh");
  }
});

// ---------- AI investigator switch (plan §6 phase 5a) ----------

router.get("/investigator", async (_req, res) => {
  try {
    res.json(await investigatorState());
  } catch (err) {
    fail(res, err, "Investigator state");
  }
});

/** The kill switch: off stops new investigations and running ones at their next turn. */
router.put("/investigator", requireAdmin, async (req, res) => {
  const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }
  try {
    await setInvestigatorSwitch(parsed.data.enabled, req.user?.id ?? null);
    console.log(`🔎 [Investigator] Switched ${parsed.data.enabled ? "on" : "off"} by ${req.user?.username ?? req.user?.id}`);
    res.json(await investigatorState());
  } catch (err) {
    fail(res, err, "Investigator switch");
  }
});

// ---------- investigator proposals, step 5b (plan §6 phase 5, D11) ----------

/** Per incident type: may the investigator propose kiosk actions, the D11 gate, and what its proposals led to. */
router.get("/investigator/proposals", async (_req, res) => {
  try {
    res.json(await proposalTypes());
  } catch (err) {
    fail(res, err, "Investigator proposals");
  }
});

const proposeBody = z.object({ propose: z.boolean(), override_reason: z.string().trim().min(5).max(300).optional() }).strict();

/** Switch proposals on or off for one incident type. On before the gate needs a reason, which is recorded. */
router.put("/investigator/types/:type", requireAdmin, async (req, res) => {
  const parsed = proposeBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.flatten() });
    return;
  }
  try {
    const r = await setProposeType(String(req.params.type), parsed.data.propose, req.user?.id ?? null,
      parsed.data.override_reason ? { reason: parsed.data.override_reason } : undefined);
    console.log(`🔎 [Investigator] Proposals for ${r.incident_type} switched ${r.propose ? "on" : "off"} by ${req.user?.username ?? req.user?.id}` +
      (r.propose && !r.gate_met ? " before the gate was met" : "") + (r.withdrawn ? `; ${r.withdrawn} waiting proposal(s) withdrawn` : ""));
    res.json(r);
  } catch (err) {
    if (err instanceof ProposalError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    fail(res, err, "Investigator proposal switch");
  }
});

// ---------- key rotation (plan §6 phase 4, hardening) ----------

/** The command signing key, and which kiosks have switched to it. */
router.get("/keys", requireAdmin, async (_req, res) => {
  try {
    const fp = keyFingerprint(commandPublicKey());
    const { rows } = await pool.query(
      `SELECT k.id, k.kiosk_number, s.store_number, k.command_key_fp, k.command_key_seen_at, k.device_key_rotated_at, k.rotate_key_requested,
              (SELECT MAX(created_at) FROM device_credentials dc WHERE dc.kiosk_id = k.id AND dc.confirmed_at IS NOT NULL) AS device_key_since
         FROM kiosks k LEFT JOIN stores s ON s.id = k.store_id WHERE k.device_uid IS NOT NULL ORDER BY s.store_number, k.kiosk_number`,
    );
    res.json({
      command_key: { fingerprint: fp, handovers: commandKeyHandovers().length, from_env: !!process.env.STACKLENS_COMMAND_SIGNING_KEY?.trim() },
      kiosks: rows.map((r) => ({ ...r, on_current_command_key: r.command_key_fp === fp })),
    });
  } catch (err) {
    fail(res, err, "Key status");
  }
});

/** New command signing key. Agents switch through the handover signed by the old key. */
router.post("/keys/rotate", requireAdmin, async (req, res) => {
  try {
    const r = rotateCommandKey();
    console.log(`🔑 [Recovery] Command signing key rotated by ${req.user?.username ?? req.user?.id}: ${r.old_fp}… → ${r.new_fp}…`);
    res.json(r);
  } catch (err: any) {
    if (err?.status) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    fail(res, err, "Key rotation");
  }
});

/** Ask a kiosk's agent to rotate its device key at its next config check. */
router.post("/kiosks/:id/rotate-key", requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid kiosk id" });
    return;
  }
  try {
    const r = await pool.query(`UPDATE kiosks SET rotate_key_requested = TRUE WHERE id = $1 RETURNING id`, [id]);
    if (r.rowCount === 0) {
      res.status(404).json({ error: "Kiosk not found" });
      return;
    }
    res.status(202).json({ ok: true });
  } catch (err) {
    fail(res, err, "Device key rotation request");
  }
});

// ---------- audit trail for one incident ----------

export async function recoveryForIncident(incidentId: number) {
  const executions = await pool.query(
    `SELECT x.*, p.name AS playbook, p.action AS playbook_action, ua.username AS approved_by_name, ur.username AS requested_by_name,
            row_to_json(a.*) AS approval
       FROM recovery_executions x
       LEFT JOIN playbooks p ON p.id = x.playbook_id
       LEFT JOIN users ua ON ua.id = x.approved_by
       LEFT JOIN users ur ON ur.id = x.requested_by_user
       LEFT JOIN approvals a ON a.execution_id = x.id
      WHERE x.incident_id = $1 AND x.kind <> 'diagnostics'
      ORDER BY x.id`,
    [incidentId],
  );
  const ids = executions.rows.map((x) => x.id);
  const steps = ids.length
    ? await pool.query(
        `SELECT id, execution_id, seq, action, params, status, nonce, issued_at, expires_at, sent_at, claimed_at, lock_request_id,
                lock_acquired_at, lock_released_at, begin_checked_at, begin_result, in_flight_at, go_expires_at, payment_check,
                precheck_result, result_deadline, result, result_received_at, late, output
           FROM recovery_steps WHERE execution_id = ANY($1::int[]) ORDER BY id`,
        [ids],
      )
    : { rows: [] as any[] };
  return executions.rows.map((x) => ({ ...x, steps: steps.rows.filter((s) => s.execution_id === x.id) }));
}

export default router;
