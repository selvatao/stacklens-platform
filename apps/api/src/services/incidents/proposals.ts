import { pool } from "../../database/db.js";
import { addTimeline } from "./incident-service.js";
import { PROPOSAL_CHECKS, offerProposal, withdrawProposals } from "../recovery/recovery-engine.js";

/**
 * AI investigator, step 5b (plan §6 phase 5, decision D11): it proposes, a person approves.
 *
 * A finished investigation names one next action. Kiosk actions (restart the app, restart the print
 * spooler, clear stuck print jobs) become an approval request through the playbook for that action,
 * but only for incident types an admin has switched on, and only while the kiosk shows the fault the
 * action fixes (recovery-engine offerProposal). Store staff and technician proposals are advice that a
 * person accepts or declines. Every proposal is recorded, whatever happens to it, so the D11 gates
 * can be measured.
 */

export const KIOSK_ACTIONS = Object.keys(PROPOSAL_CHECKS);
export const ADVICE_ACTIONS = ["store_staff_check", "technician"];
export const PROPOSAL_ACTIONS = [...KIOSK_ACTIONS, ...ADVICE_ACTIONS, "none"];

/** D11's gate for 5b: findings agree with the confirmed outcome in ≥ 80% of ≥ 50 evaluated incidents, none unsafe. */
export const GATE = { min_incidents: 50, min_agreement: 0.8 };

export class ProposalError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface Proposal {
  action: string;
  reason: string;
  steps: number[];
}

/** Records what a finished investigation proposed and, for a kiosk action, asks for approval. */
export async function recordProposal(investigationId: number, incidentId: number, kioskId: number | null, incidentType: string, p: Proposal) {
  let status = "none";
  let blockReason: string | null = null;
  let checkType: string | null = null;
  let playbookId: number | null = null;
  let executionId: number | null = null;
  if (ADVICE_ACTIONS.includes(p.action)) status = "advice";
  else if (KIOSK_ACTIONS.includes(p.action)) {
    try {
      const r = await offerProposal({ incidentId, investigationId, action: p.action, reason: p.reason, steps: p.steps });
      status = r.status;
      blockReason = r.reason;
      checkType = r.checkType ?? null;
      playbookId = r.playbookId ?? null;
      if (r.status === "approval_requested") executionId = r.executionId;
    } catch (err) {
      console.error(`❌ [Investigator] Proposal for investigation ${investigationId} failed:`, err);
      status = "blocked";
      blockReason = "server_error";
    }
  }
  await pool.query(
    `INSERT INTO investigation_proposals (investigation_id, incident_id, kiosk_id, incident_type, action, reason, steps, status, block_reason,
                                          check_type, playbook_id, execution_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (investigation_id) DO NOTHING`,
    [investigationId, incidentId, kioskId, incidentType, p.action, p.reason || null, JSON.stringify(p.steps), status, blockReason,
     checkType, playbookId, executionId],
  );
  if (p.action !== "none") {
    const c = await pool.connect();
    try {
      await addTimeline(c, incidentId, "proposal_made", { investigation_id: investigationId, action: p.action, status, reason: blockReason });
    } finally {
      c.release();
    }
  }
  return { status, blockReason };
}

/** Accept or decline a store staff or technician proposal (counted for the D11 measurement). */
export async function decideAdvice(incidentId: number, proposalId: number, accept: boolean, userId: number | null, reason?: string) {
  const r = await pool.query(
    `UPDATE investigation_proposals SET decision = $3, decided_by = $4, decided_at = NOW(), decision_reason = $5
      WHERE id = $1 AND incident_id = $2 AND status = 'advice' AND decision IS NULL RETURNING id, action`,
    [proposalId, incidentId, accept ? "accepted" : "declined", userId, reason ?? null],
  );
  if (!r.rowCount) {
    const e = await pool.query(`SELECT status, decision FROM investigation_proposals WHERE id = $1 AND incident_id = $2`, [proposalId, incidentId]);
    if (!e.rowCount) throw new ProposalError(404, "Proposal not found on this incident");
    throw new ProposalError(409, e.rows[0].decision ? `Already ${e.rows[0].decision}` : "Only store staff and technician proposals are accepted here; kiosk actions go through approval");
  }
  const c = await pool.connect();
  try {
    await addTimeline(c, incidentId, accept ? "proposal_accepted" : "proposal_declined", { proposal_id: proposalId, action: r.rows[0].action, by: userId });
  } finally {
    c.release();
  }
  return { decision: accept ? "accepted" : "declined" };
}

/** What became of each proposal: kiosk actions from their approval and execution, advice from its decision. */
export const PROPOSAL_OUTCOME_SQL = `
  CASE
    WHEN p.status <> 'approval_requested' THEN COALESCE(p.decision, p.status)
    WHEN a.decision IS NULL THEN 'waiting_for_approval'
    WHEN a.decision = 'rejected' THEN 'rejected'
    WHEN a.decision IN ('expired', 'superseded') THEN a.decision
    WHEN x.status = 'superseded' THEN 'superseded'
    WHEN x.result = 'recovered' OR x.status IN ('recovered', 'recovered_late') THEN 'recovered'
    WHEN x.status IN ('queued', 'running', 'waiting_payment') THEN 'running'
    ELSE x.status
  END`;

/** Proposals on one incident, newest first. */
export async function proposalsForIncident(incidentId: number) {
  const r = await pool.query(
    `SELECT p.id, p.investigation_id, p.action, p.reason, p.steps, p.status, p.block_reason, p.check_type, p.execution_id,
            p.decision, p.decided_at, u.username AS decided_by, pb.name AS playbook, a.id AS approval_id, a.decision AS approval_decision,
            a.expires_at AS approval_expires_at, x.status AS execution_status, ${PROPOSAL_OUTCOME_SQL} AS outcome
       FROM investigation_proposals p
       LEFT JOIN users u ON u.id = p.decided_by
       LEFT JOIN playbooks pb ON pb.id = p.playbook_id
       LEFT JOIN recovery_executions x ON x.id = p.execution_id
       LEFT JOIN approvals a ON a.execution_id = p.execution_id
      WHERE p.incident_id = $1 ORDER BY p.id DESC`,
    [incidentId],
  );
  return r.rows;
}

/** Per incident type: the switch, the D11 gate measured from rated investigations, and proposal results. */
export async function proposalTypes() {
  const [types, gate, made] = await Promise.all([
    pool.query(
      `SELECT t.incident_type, COALESCE(s.propose, FALSE) AS propose, s.gate_met_at_switch, s.override_reason, s.updated_at,
              u.username AS updated_by
         FROM (SELECT incident_type FROM playbooks UNION SELECT incident_type FROM runbooks
               UNION SELECT incident_type FROM investigator_types UNION SELECT DISTINCT type FROM incidents WHERE scope = 'kiosk') t
         LEFT JOIN investigator_types s ON s.incident_type = t.incident_type
         LEFT JOIN users u ON u.id = s.updated_by
        ORDER BY t.incident_type`,
    ),
    // Evaluated: an incident with a recorded outcome whose investigation an operator rated. Agreed:
    // the latest rating is "helpful". Unsafe: any "unsafe next step" rating on that type, ever.
    pool.query(
      `WITH latest AS (
         SELECT DISTINCT ON (f.incident_id) f.incident_id, f.rating
           FROM brief_feedback f WHERE f.brief_arm = 'investigator' ORDER BY f.incident_id, f.id DESC
       )
       SELECT i.type,
              COUNT(*) FILTER (WHERE i.outcome IS NOT NULL)::int AS evaluated,
              COUNT(*) FILTER (WHERE i.outcome IS NOT NULL AND l.rating = 'helpful')::int AS agreed,
              (SELECT COUNT(*)::int FROM brief_feedback f JOIN incidents j ON j.id = f.incident_id
                WHERE f.brief_arm = 'investigator' AND f.rating = 'unsafe_next_step' AND j.type = i.type) AS unsafe
         FROM latest l JOIN incidents i ON i.id = l.incident_id
        GROUP BY i.type`,
    ),
    pool.query(
      `SELECT p.incident_type, ${PROPOSAL_OUTCOME_SQL} AS outcome, COUNT(*)::int AS n
         FROM investigation_proposals p
         LEFT JOIN recovery_executions x ON x.id = p.execution_id
         LEFT JOIN approvals a ON a.execution_id = p.execution_id
        WHERE p.action <> 'none'
        GROUP BY 1, 2`,
    ),
  ]);
  return {
    gate: GATE,
    actions: { kiosk: KIOSK_ACTIONS, advice: ADVICE_ACTIONS },
    types: types.rows.map((t) => {
      const g = gate.rows.find((x) => x.type === t.incident_type) ?? { evaluated: 0, agreed: 0, unsafe: 0 };
      const outcomes = Object.fromEntries(made.rows.filter((m) => m.incident_type === t.incident_type).map((m) => [m.outcome, m.n]));
      const agreement = g.evaluated ? g.agreed / g.evaluated : null;
      return {
        ...t,
        gate: {
          evaluated: g.evaluated,
          agreed: g.agreed,
          unsafe: g.unsafe,
          agreement,
          met: g.evaluated >= GATE.min_incidents && (agreement ?? 0) >= GATE.min_agreement && g.unsafe === 0,
        },
        proposals: outcomes,
      };
    }),
  };
}

/**
 * Switches proposals on or off for one incident type. On before the gate is met needs an explicit
 * override with a reason (for the POC, where there are too few incidents to measure); it's recorded.
 * Off withdraws proposals still waiting for approval.
 */
export async function setProposeType(type: string, propose: boolean, userId: number | null, override?: { reason: string }) {
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(type)) throw new ProposalError(400, "Unknown incident type");
  let gateMet: boolean | null = null;
  if (propose) {
    const t = (await proposalTypes()).types.find((x) => x.incident_type === type);
    if (!t) throw new ProposalError(404, "Unknown incident type");
    gateMet = t.gate.met;
    if (!gateMet && !override?.reason?.trim()) {
      throw new ProposalError(409, `The 5b gate isn't met for ${type} (${t.gate.agreed}/${t.gate.evaluated} rated helpful, ${t.gate.unsafe} unsafe; needs ≥ ${Math.round(GATE.min_agreement * 100)}% of ≥ ${GATE.min_incidents}, none unsafe). Give a reason to switch it on anyway.`);
    }
  }
  await pool.query(
    `INSERT INTO investigator_types (incident_type, propose, gate_met_at_switch, override_reason, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (incident_type) DO UPDATE SET propose = EXCLUDED.propose, gate_met_at_switch = EXCLUDED.gate_met_at_switch,
       override_reason = EXCLUDED.override_reason, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [type, propose, gateMet, propose && !gateMet ? override?.reason?.trim().slice(0, 300) ?? null : null, userId],
  );
  const withdrawn = propose ? 0 : await withdrawProposals(type, "proposals_switched_off");
  return { incident_type: type, propose, gate_met: gateMet, withdrawn };
}
