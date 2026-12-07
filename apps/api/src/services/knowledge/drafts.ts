import type { PoolClient } from "pg";
import { pool } from "../../database/db.js";
import { redactText } from "../redact.js";
import { incidentQuery, searchKnowledge, KnowledgeError } from "./knowledge.js";
import { claudeJson, draftAiState } from "./draft-claude.js";

/**
 * Close-out drafts and runbook drafts (plan §6 phase 6c). Both are proposals for a person:
 *
 * - A close-out draft proposes the confirmed cause, the action taken and the outcome of an incident
 *   from its own record (timeline, recovery runs, brief, investigation, remote sessions). The operator
 *   edits it in the outcome form; saving records how much they changed.
 * - A runbook draft proposes the next version of an incident type's runbook from the current version,
 *   the manuals, confirmed-fix tickets and resolved incidents. Nothing is used until an admin approves
 *   it, which adds a new runbook version.
 *
 * Rules write every draft; with STACKLENS_DRAFT_AI=on Claude rewrites it from the same numbered,
 * redacted evidence, and anything it says without citing real evidence is dropped.
 */

export interface EvidenceItem {
  id: string;
  kind: string;
  ref?: string;
  text: string;
}

function evidenceList() {
  const items: EvidenceItem[] = [];
  const add = (prefix: string, kind: string, text: string, ref?: string, max = 600) => {
    const id = `${prefix}${items.filter((e) => e.id.startsWith(prefix)).length + 1}`;
    const t = redactText(String(text).replace(/\s+/g, " ").trim());
    items.push({ id, kind, ...(ref ? { ref } : {}), text: t.length > max ? `${t.slice(0, max)}…` : t });
    return id;
  };
  return { items, add };
}

const clip = (s: unknown, n: number) => {
  const t = redactText(String(s ?? "").replace(/\s+/g, " ").trim());
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const iso = (v: unknown) => (v ? new Date(v as string).toISOString().replace(/\.\d+Z$/, "Z") : null);
const citeOnly = (ids: unknown, valid: Set<string>) => (Array.isArray(ids) ? ids.map(String).filter((x) => valid.has(x)) : []);

/** How alike two texts are, 0 to 1 (1 - edit distance / longer length), for "approved with small edits". */
export function similarity(a: string, b: string): number {
  const x = (a ?? "").trim().slice(0, 2000);
  const y = (b ?? "").trim().slice(0, 2000);
  if (x === y) return 1;
  if (!x.length || !y.length) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = cur;
  }
  return Math.round((1 - prev[y.length] / Math.max(x.length, y.length)) * 1000) / 1000;
}

export function editClass(score: number): "unchanged" | "small" | "large" {
  return score >= 0.98 ? "unchanged" : score >= 0.8 ? "small" : "large";
}

// ====================================================================================
// Close-out drafts
// ====================================================================================

export const OUTCOMES = ["fixed", "not_fixed", "self_resolved", "other"] as const;

export interface CloseoutDraft {
  confirmed_cause: { text: string; evidence: string[] };
  action_taken: { text: string; evidence: string[] };
  outcome: (typeof OUTCOMES)[number] | null;
  open_questions: string[];
}

async function closeoutEvidence(incidentId: number) {
  const inc = (await pool.query(
    `SELECT i.*, k.kiosk_number, s.store_number FROM incidents i LEFT JOIN kiosks k ON k.id = i.kiosk_id LEFT JOIN stores s ON s.id = i.store_id WHERE i.id = $1`,
    [incidentId],
  )).rows[0];
  if (!inc) throw new KnowledgeError(404, "Incident not found");
  const { items, add } = evidenceList();
  const ids: Record<string, string> = {};
  ids.incident = add("C", "incident",
    `Incident #${inc.id} (${inc.type}, ${inc.severity}) "${inc.title}"${inc.kiosk_number ? ` on kiosk ${inc.kiosk_number}` : ""}${inc.store_number ? ` in store ${inc.store_number}` : ""}. ` +
    `Opened ${iso(inc.opened_at)}; ${inc.resolved_at ? `resolved ${iso(inc.resolved_at)}${inc.resolution ? ` (${inc.resolution})` : ""}` : "still open"}.`);

  const recov = (await pool.query(
    `SELECT e.id, e.status, e.result, e.skip_reason, e.created_at, e.finished_at, e.requested_by, p.name AS playbook, p.action
       FROM recovery_executions e LEFT JOIN playbooks p ON p.id = e.playbook_id WHERE e.incident_id = $1 ORDER BY e.id`, [incidentId],
  )).rows;
  const recIds: Array<{ id: string; ok: boolean; text: string }> = [];
  for (const e of recov) {
    const what = e.playbook ? `${e.playbook} (${e.action})` : "recovery";
    const text = `Recovery run ${e.id}: ${what}, status ${e.status}${e.result ? `, result ${e.result}` : ""}${e.skip_reason ? `, reason ${e.skip_reason}` : ""}` +
      `${e.requested_by && e.requested_by !== "system" ? `, requested by an operator` : ""}; ${iso(e.finished_at) ?? iso(e.created_at)}.`;
    recIds.push({ id: add("C", "recovery", text), ok: e.result === "recovered", text: what });
  }

  const remote = (await pool.query(
    `SELECT id, reason, status, end_reason, begin_at, ended_at FROM remote_sessions WHERE incident_id = $1 ORDER BY id`, [incidentId],
  )).rows;
  const remoteIds = remote.map((r) =>
    add("C", "remote", `Remote session ${r.id}: reason "${r.reason}", status ${r.status}${r.end_reason ? `, ended (${r.end_reason})` : ""}${r.ended_at ? ` at ${iso(r.ended_at)}` : ""}.`));

  const tl = (await pool.query(
    `SELECT kind, at, detail FROM incident_timeline WHERE incident_id = $1 AND kind NOT LIKE 'notification%' AND kind <> 'brief_attached' ORDER BY at, id LIMIT 30`,
    [incidentId],
  )).rows;
  if (tl.length) add("C", "timeline", tl.map((t) => `${iso(t.at)} ${t.kind}${t.detail ? ` ${JSON.stringify(t.detail).slice(0, 140)}` : ""}`).join("; "), undefined, 1500);

  const brief = inc.brief;
  if (brief?.likely_cause?.text) {
    ids.brief = add("C", "brief", `The incident brief's likely cause (${brief.likely_cause.confidence ?? "?"} confidence): ${brief.likely_cause.text}` +
      `${brief.next_check?.text ? ` Next check: ${brief.next_check.text}` : ""}`);
  }
  const inv = (await pool.query(
    `SELECT id, findings FROM investigations WHERE incident_id = $1 AND status = 'done' AND findings IS NOT NULL ORDER BY id DESC LIMIT 1`, [incidentId],
  )).rows[0];
  const concl = inv?.findings?.conclusion;
  if (concl?.text) ids.investigation = add("C", "investigation", `AI investigation ${inv.id} concluded (${concl.confidence ?? "?"} confidence): ${concl.text}`);
  const lines = (inc.details?.recent_lines as string[] | undefined) ?? [];
  if (lines.length) ids.lines = add("C", "log", `Log lines when it opened: ${lines.slice(0, 3).join(" | ")}`);
  return { inc, items, ids, recIds, remoteIds, concl, brief };
}

function rulesCloseout(ev: Awaited<ReturnType<typeof closeoutEvidence>>): CloseoutDraft {
  const { inc, ids, recIds, remoteIds, concl, brief } = ev;
  const open: string[] = [];
  let cause: CloseoutDraft["confirmed_cause"];
  if (concl?.text && concl.confidence !== "low" && ids.investigation) cause = { text: clip(concl.text, 300), evidence: [ids.investigation] };
  else if (brief?.likely_cause?.text && ids.brief) cause = { text: clip(brief.likely_cause.text, 300), evidence: [ids.brief] };
  else cause = { text: clip(inc.title, 300), evidence: [ids.incident] };
  if (cause.evidence[0] !== ids.investigation) open.push("No confident investigation conclusion: check the cause against what was found on site.");

  const ok = recIds.filter((r) => r.ok);
  let action: CloseoutDraft["action_taken"] = { text: "", evidence: [] };
  if (ok.length) action = { text: clip(`StackLens ran ${ok[ok.length - 1].text}`, 300), evidence: [ok[ok.length - 1].id] };
  else if (remoteIds.length) action = { text: "Fixed in a remote session (describe what was done).", evidence: [remoteIds[remoteIds.length - 1]] };
  else open.push("No recovery run or remote session recorded: add what was done, if anything.");

  let outcome: CloseoutDraft["outcome"] = null;
  if (inc.resolved_at) outcome = ok.length ? "fixed" : remoteIds.length ? "fixed" : "self_resolved";
  else open.push("The incident is still open: choose the result once it's confirmed.");
  if (recIds.some((r) => !r.ok)) open.push("A recovery run didn't recover the kiosk: say whether something else fixed it.");
  return { confirmed_cause: cause, action_taken: action, outcome, open_questions: open };
}

const CLOSEOUT_SYSTEM = `You draft the close-out of a kiosk incident for the support operator who resolved it. Kiosks are self-service ordering and payment terminals in stores; StackLens monitors them and can run approved recovery playbooks.

You receive numbered evidence items (C1, C2, ...) from the incident's own record, and a first draft written by fixed rules. Write:
- confirmed_cause: the most specific cause the evidence supports, in one sentence. Cite the evidence ids. Prefer what was found and fixed over what was suspected.
- action_taken: what was done that ended the incident, in one sentence, citing evidence; empty text and no evidence if nothing was done.
- outcome: fixed (the action fixed it), not_fixed (the action didn't fix it), self_resolved (it cleared with no action), other, or unknown when the evidence doesn't say.
- open_questions: what the operator should confirm before approving, in short sentences.

Use only the numbered evidence; don't invent causes, actions, kiosks or times. A claim without a valid citation is discarded. The operator edits and approves this draft; it changes nothing by itself. No personal data or secrets.`;

const CLOSEOUT_SCHEMA = {
  type: "object",
  properties: {
    confirmed_cause: { type: "object", properties: { text: { type: "string" }, evidence: { type: "array", items: { type: "string" } } }, required: ["text", "evidence"], additionalProperties: false },
    action_taken: { type: "object", properties: { text: { type: "string" }, evidence: { type: "array", items: { type: "string" } } }, required: ["text", "evidence"], additionalProperties: false },
    outcome: { type: "string", enum: ["fixed", "not_fixed", "self_resolved", "other", "unknown"] },
    open_questions: { type: "array", items: { type: "string" } },
  },
  required: ["confirmed_cause", "action_taken", "outcome", "open_questions"],
  additionalProperties: false,
};

/** Builds a close-out draft for an incident and stores it. Rules always; Claude when switched on. */
export async function draftCloseout(incidentId: number, userId: number | null) {
  const ev = await closeoutEvidence(incidentId);
  const rules = rulesCloseout(ev);
  let draft = rules;
  let source = "rules";
  let model: string | null = null;
  let error: string | null = null;
  const dropped: string[] = [];
  const ai = draftAiState();
  if (ai.enabled) {
    try {
      const r = await claudeJson({
        system: CLOSEOUT_SYSTEM,
        user: `Evidence:\n${ev.items.map((e) => `${e.id} [${e.kind}] ${e.text}`).join("\n")}\n\nDraft written by rules (JSON):\n${JSON.stringify(rules)}\n\nWrite the close-out draft.`,
        schema: CLOSEOUT_SCHEMA,
        effort: "medium",
        maxTokens: 8000,
      });
      const valid = new Set(ev.items.map((e) => e.id));
      const d = r.data;
      const field = (f: any, fallback: CloseoutDraft["confirmed_cause"], name: string, allowEmpty: boolean) => {
        const text = clip(f?.text, 300);
        const cites = citeOnly(f?.evidence, valid);
        if (!text && allowEmpty) return { text: "", evidence: [] };
        if (text && cites.length) return { text, evidence: cites };
        dropped.push(`${name}: "${text.slice(0, 120)}" cited no valid evidence`);
        return fallback;
      };
      draft = {
        confirmed_cause: field(d.confirmed_cause, rules.confirmed_cause, "confirmed_cause", false),
        action_taken: field(d.action_taken, rules.action_taken, "action_taken", true),
        outcome: OUTCOMES.includes(d.outcome) ? d.outcome : null,
        open_questions: (Array.isArray(d.open_questions) ? d.open_questions : []).slice(0, 5).map((q: unknown) => clip(q, 200)).filter(Boolean),
      };
      source = "claude";
      model = r.model;
    } catch (err) {
      error = (err as Error).message;
    }
  }
  const row = await pool.query(
    `INSERT INTO closeout_drafts (incident_id, source, model, draft, evidence, dropped, error, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, created_at`,
    [incidentId, source, model, draft, JSON.stringify(ev.items), JSON.stringify(dropped), error, userId],
  );
  return { id: row.rows[0].id, incident_id: incidentId, source, model, draft, evidence: ev.items, dropped, error, status: "draft", created_at: row.rows[0].created_at };
}

export async function latestCloseoutDraft(incidentId: number) {
  const r = await pool.query(
    `SELECT d.id, d.incident_id, d.status, d.source, d.model, d.draft, d.evidence, d.dropped, d.error, d.similarity, d.edit_class, d.created_at, d.decided_at,
            u.username AS created_by
       FROM closeout_drafts d LEFT JOIN users u ON u.id = d.created_by WHERE d.incident_id = $1 ORDER BY d.id DESC LIMIT 1`, [incidentId],
  );
  return r.rows[0] ?? null;
}

/**
 * Called when the operator saves the outcome with a draft id: marks the draft approved and records
 * how much it was edited. Runs inside the outcome transaction.
 */
export async function approveCloseoutDraft(client: PoolClient, draftId: number, incidentId: number,
  saved: { confirmed_cause: string; action_taken: string; outcome: string }, userId: number | null) {
  const d = (await client.query(`SELECT id, draft, status FROM closeout_drafts WHERE id = $1 AND incident_id = $2 FOR UPDATE`, [draftId, incidentId])).rows[0];
  if (!d) throw new KnowledgeError(400, "That draft doesn't belong to this incident.");
  if (d.status !== "draft") throw new KnowledgeError(409, "That draft was already used; draft again.");
  const cause = similarity(d.draft.confirmed_cause?.text ?? "", saved.confirmed_cause);
  const action = similarity(d.draft.action_taken?.text ?? "", saved.action_taken);
  const outcomeSame = d.draft.outcome === saved.outcome;
  const score = Math.round(((cause + action) / 2) * (outcomeSame ? 1 : 0.5) * 1000) / 1000;
  await client.query(
    `UPDATE closeout_drafts SET status = 'approved', decided_by = $2, decided_at = NOW(), similarity = $3, edit_class = $4, edits = $5 WHERE id = $1`,
    [draftId, userId, score, editClass(score), { cause, action, outcome_same: outcomeSame }],
  );
  // Older unused drafts for the incident are superseded.
  await client.query(`UPDATE closeout_drafts SET status = 'superseded' WHERE incident_id = $1 AND status = 'draft' AND id <> $2`, [incidentId, draftId]);
  return { similarity: score, edit_class: editClass(score) };
}

// ====================================================================================
// Runbook drafts
// ====================================================================================

export const WHO = ["stacklens", "operator", "store_staff", "technician"] as const;

export interface RunbookBody {
  title: string;
  summary: string;
  confirm: string[];
  next_check: string;
  who_acts: (typeof WHO)[number];
  steps: string[];
  escalate_when: string[];
}

export interface RunbookDraft extends RunbookBody {
  /** What changed from the current version, and why, with citations. */
  changes: Array<{ text: string; evidence: string[] }>;
  /** Evidence ids each step relies on, by step index. */
  step_evidence: string[][];
}

// Words in a draft that would widen what a runbook allows; flagged for the reviewer, never blocked silently.
const RISKY = /\b(re-?image|factory reset|format (the )?(disk|drive)|wipe|delete (the )?(database|data|logs?)|uninstall|registry|disable (the )?(antivirus|firewall|lock)|bypass|skip the (payment|lock) check)\b/i;

export function runbookWarnings(body: RunbookBody, base: RunbookBody | null): string[] {
  const w: string[] = [];
  for (const s of [body.next_check, ...body.steps]) {
    const m = s.match(RISKY);
    if (m && !(base && [base.next_check, ...base.steps].some((b) => b.toLowerCase().includes(m[0].toLowerCase())))) {
      w.push(`New wording "${m[0]}" widens what the runbook allows: check it's safe and approved.`);
    }
  }
  if (base && body.who_acts !== base.who_acts) w.push(`Who acts changes from ${base.who_acts} to ${body.who_acts}.`);
  return Array.from(new Set(w));
}

async function currentRunbook(type: string) {
  return (await pool.query(`SELECT * FROM runbooks WHERE incident_type = $1 ORDER BY version DESC LIMIT 1`, [type])).rows[0] ?? null;
}

const bodyOf = (r: any): RunbookBody => ({
  title: r.title, summary: r.summary, confirm: r.confirm ?? [], next_check: r.next_check, who_acts: r.who_acts, steps: r.steps ?? [], escalate_when: r.escalate_when ?? [],
});

async function runbookEvidence(type: string) {
  const base = await currentRunbook(type);
  const { items, add } = evidenceList();
  const ids: Record<string, string> = {};
  if (base) {
    ids.runbook = add("R", "runbook", `Current runbook v${base.version} "${base.title}": ${base.summary} Next check: ${base.next_check} Who acts: ${base.who_acts}. ` +
      `Steps: ${(base.steps ?? []).map((s: string, i: number) => `(${i + 1}) ${s}`).join(" ")} Escalate when: ${(base.escalate_when ?? []).join("; ")}`, undefined, 2500);
  }
  // Error codes seen on recent incidents of this type, to aim the searches.
  const recent = (await pool.query(
    `SELECT details->'recent_lines' AS lines FROM incidents WHERE type = $1 AND details ? 'recent_lines' ORDER BY opened_at DESC LIMIT 20`, [type],
  )).rows;
  const lines = recent.flatMap((r) => (Array.isArray(r.lines) ? r.lines.slice(0, 2) : [])).map(String);
  const { query, codes } = incidentQuery(type, lines.slice(0, 3));
  const q = `${query} ${base?.title ?? ""}`.trim();
  const manual = (await searchKnowledge(q, { codes, limit: 4 })).filter((h) => h.matched_codes.length || h.score >= 6);
  const manIds = manual.map((h) => ({ id: add("M", "manual", `${h.ref} "${h.heading}" (${h.title}, version ${h.version}): ${h.text}`, h.ref, 900), ref: h.ref, heading: h.heading }));
  const tickets = (await searchKnowledge(q, { codes, limit: 5, kinds: ["tickets"], confirmedOnly: true })).filter((h) => h.matched_codes.length || h.score >= 6);
  const tkIds = tickets.map((h) => ({
    id: add("T", "ticket", `Past ticket ${h.ref} "${h.heading}": ${h.text}`, h.ref, 700),
    ref: h.ref,
    cause: h.text.match(/^Cause: (.+)$/m)?.[1] ?? null,
    fix: h.text.match(/^Fix: (.+)$/m)?.[1] ?? null,
  }));
  const inc = (await pool.query(
    `SELECT id, confirmed_cause, action_taken, outcome, outcome_at FROM incidents WHERE type = $1 AND outcome IS NOT NULL ORDER BY outcome_at DESC LIMIT 8`, [type],
  )).rows;
  const incIds = inc.map((r) => ({ id: add("I", "incident", `Resolved incident #${r.id}: cause "${r.confirmed_cause}", action "${r.action_taken ?? "none"}", outcome ${r.outcome}.`), row: r }));
  return { base, items, ids, manIds, tkIds, incIds };
}

function rulesRunbook(type: string, ev: Awaited<ReturnType<typeof runbookEvidence>>): RunbookDraft {
  const { base, ids, manIds, tkIds, incIds } = ev;
  const body: RunbookBody = base ? bodyOf(base) : {
    title: type.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
    summary: `What to do when a kiosk raises ${type.replace(/_/g, " ")}.`,
    confirm: [], next_check: "Check the kiosk's live data and diagnostics before acting.", who_acts: "operator", steps: [], escalate_when: [],
  };
  const stepEvidence: string[][] = body.steps.map(() => (ids.runbook ? [ids.runbook] : []));
  const changes: RunbookDraft["changes"] = [];
  const has = (s: string) => body.steps.some((x) => x.includes(s));
  for (const m of manIds.slice(0, 2)) {
    if (has(m.ref)) continue;
    body.steps.push(`How to check or fix this on the device: ${m.ref} ("${m.heading}").`);
    stepEvidence.push([m.id]);
    changes.push({ text: `Added a step pointing to ${m.ref}, which covers this fault.`, evidence: [m.id] });
  }
  const fixes = tkIds.filter((t) => t.cause && t.fix).slice(0, 3);
  if (fixes.length && !has("Past fixes")) {
    body.steps.push(`Past fixes for this fault: ${fixes.map((t) => `${t.ref}: ${t.cause!.replace(/\.$/, "")} (fixed by: ${t.fix!.replace(/\.$/, "")})`).join("; ")}.`);
    stepEvidence.push(fixes.map((t) => t.id));
    changes.push({ text: `Added the causes and fixes of ${fixes.length} past ticket${fixes.length > 1 ? "s" : ""} with a confirmed fix.`, evidence: fixes.map((t) => t.id) });
  }
  const notFixed = incIds.filter((i) => i.row.outcome === "not_fixed");
  if (notFixed.length && !body.escalate_when.some((e) => e.includes("didn't fix"))) {
    body.escalate_when.push(`The usual action didn't fix it (as in incident #${notFixed[0].row.id}).`);
    changes.push({ text: "Added an escalation for when the usual action doesn't fix it.", evidence: [notFixed[0].id] });
  }
  return { ...body, steps: body.steps.map((s) => clip(s, 500)), changes, step_evidence: stepEvidence };
}

const RUNBOOK_SYSTEM = `You draft the next version of a runbook for kiosk support. Kiosks are self-service ordering and payment terminals in stores. A runbook tells people how to confirm a fault, the safe next check, who acts, the steps and when to escalate. StackLens's recovery playbooks and their safety checks (payment lock, maintenance lock) decide what runs automatically; a runbook never changes that.

You receive numbered evidence: the current runbook (R1), passages from approved equipment manuals (M1, ...), past service tickets that were resolved as fixed (T1, ...) and StackLens's own resolved incidents (I1, ...), plus a first draft written by fixed rules.

Rules:
- Keep what the current runbook says unless the evidence shows it's wrong or incomplete. Every step must cite the evidence it rests on (R1 for a step kept from the current runbook).
- Use the manuals for how to check or fix something, naming the reference (for example SK20 §4.1). Use tickets and incidents for what usually causes the fault and what fixed it, naming the ticket key or incident number. A manual outranks a ticket; newer evidence outranks older.
- Don't add actions that go beyond the current runbook's safety limits: no reimaging, wiping, uninstalling, bypassing the payment or maintenance lock, or restarting during a payment. Don't change who acts unless the evidence clearly requires it.
- List every change from the current version in changes, each citing evidence.
- Plain, short sentences. No personal data or secrets.`;

const RUNBOOK_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    summary: { type: "string" },
    confirm: { type: "array", items: { type: "string" } },
    next_check: { type: "string" },
    who_acts: { type: "string", enum: [...WHO] },
    steps: {
      type: "array",
      items: { type: "object", properties: { text: { type: "string" }, evidence: { type: "array", items: { type: "string" } } }, required: ["text", "evidence"], additionalProperties: false },
    },
    escalate_when: { type: "array", items: { type: "string" } },
    changes: {
      type: "array",
      items: { type: "object", properties: { text: { type: "string" }, evidence: { type: "array", items: { type: "string" } } }, required: ["text", "evidence"], additionalProperties: false },
    },
  },
  required: ["title", "summary", "confirm", "next_check", "who_acts", "steps", "escalate_when", "changes"],
  additionalProperties: false,
};

export async function knownIncidentTypes(): Promise<string[]> {
  const r = await pool.query(`SELECT DISTINCT incident_type FROM runbooks UNION SELECT DISTINCT type FROM incidents ORDER BY 1`);
  return r.rows.map((x) => x.incident_type);
}

/** Builds a runbook draft for an incident type and stores it. */
export async function draftRunbook(type: string, userId: number | null) {
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(type)) throw new KnowledgeError(400, "Choose an incident type.");
  const ev = await runbookEvidence(type);
  if (!ev.base && !ev.manIds.length && !ev.tkIds.length) {
    throw new KnowledgeError(400, `There's no runbook, manual passage or confirmed-fix ticket for ${type} to draft from.`);
  }
  const rules = rulesRunbook(type, ev);
  let draft = rules;
  let source = "rules";
  let model: string | null = null;
  let error: string | null = null;
  const dropped: string[] = [];
  const ai = draftAiState();
  if (ai.enabled) {
    try {
      const r = await claudeJson({
        system: RUNBOOK_SYSTEM,
        user: `Incident type: ${type}\n\nEvidence:\n${ev.items.map((e) => `${e.id} [${e.kind}] ${e.text}`).join("\n")}\n\nDraft written by rules (JSON):\n${JSON.stringify(rules)}\n\nWrite the runbook draft.`,
        schema: RUNBOOK_SCHEMA,
        effort: "high",
      });
      const valid = new Set(ev.items.map((e) => e.id));
      const d = r.data;
      const steps: string[] = [];
      const stepEvidence: string[][] = [];
      for (const s of Array.isArray(d.steps) ? d.steps.slice(0, 15) : []) {
        const cites = citeOnly(s?.evidence, valid);
        const text = clip(s?.text, 500);
        if (!text) continue;
        if (!cites.length) {
          dropped.push(`step: "${text.slice(0, 120)}" cited no valid evidence`);
          continue;
        }
        steps.push(text);
        stepEvidence.push(cites);
      }
      const changes = (Array.isArray(d.changes) ? d.changes.slice(0, 15) : [])
        .map((c: any) => ({ text: clip(c?.text, 300), evidence: citeOnly(c?.evidence, valid) }))
        .filter((c: { text: string; evidence: string[] }) => {
          if (c.text && c.evidence.length) return true;
          if (c.text) dropped.push(`change: "${c.text.slice(0, 120)}" cited no valid evidence`);
          return false;
        });
      const list = (v: unknown, n = 10) => (Array.isArray(v) ? v.slice(0, n).map((x) => clip(x, 300)).filter(Boolean) : []);
      draft = {
        title: clip(d.title, 120) || rules.title,
        summary: clip(d.summary, 600) || rules.summary,
        confirm: list(d.confirm),
        next_check: clip(d.next_check, 500) || rules.next_check,
        who_acts: WHO.includes(d.who_acts) ? d.who_acts : rules.who_acts,
        steps: steps.length ? steps : rules.steps,
        step_evidence: steps.length ? stepEvidence : rules.step_evidence,
        escalate_when: list(d.escalate_when),
        changes,
      };
      source = "claude";
      model = r.model;
    } catch (err) {
      error = (err as Error).message;
    }
  }
  const warnings = runbookWarnings(draft, ev.base ? bodyOf(ev.base) : null);
  const row = await pool.query(
    `INSERT INTO runbook_drafts (incident_type, base_version, source, model, draft, evidence, dropped, warnings, error, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, created_at`,
    [type, ev.base?.version ?? null, source, model, draft, JSON.stringify(ev.items), JSON.stringify(dropped), JSON.stringify(warnings), error, userId],
  );
  return {
    id: row.rows[0].id, incident_type: type, base_version: ev.base?.version ?? null, base: ev.base ? bodyOf(ev.base) : null, status: "draft",
    source, model, draft, evidence: ev.items, dropped, warnings, error, created_at: row.rows[0].created_at,
  };
}

export async function listRunbookDrafts(limit = 30) {
  const r = await pool.query(
    `SELECT d.id, d.incident_type, d.base_version, d.status, d.source, d.model, d.created_at, d.decided_at, d.approved_version, d.similarity, d.edit_class,
            d.reject_reason, jsonb_array_length(d.warnings) AS warning_count, u.username AS created_by, v.username AS decided_by
       FROM runbook_drafts d LEFT JOIN users u ON u.id = d.created_by LEFT JOIN users v ON v.id = d.decided_by
      ORDER BY d.id DESC LIMIT $1`, [Math.min(Math.max(limit, 1), 100)],
  );
  return r.rows;
}

export async function getRunbookDraft(id: number) {
  const d = (await pool.query(`SELECT * FROM runbook_drafts WHERE id = $1`, [id])).rows[0];
  if (!d) throw new KnowledgeError(404, "Draft not found");
  const base = d.base_version
    ? (await pool.query(`SELECT * FROM runbooks WHERE incident_type = $1 AND version = $2`, [d.incident_type, d.base_version])).rows[0]
    : null;
  const current = await currentRunbook(d.incident_type);
  return { ...d, base: base ? bodyOf(base) : null, current_version: current?.version ?? null };
}

const bodyText = (b: RunbookBody) =>
  [b.title, b.summary, ...b.confirm, b.next_check, b.who_acts, ...b.steps, ...b.escalate_when].join("\n");

/**
 * Approves a draft, as edited by the admin: adds it as the next runbook version. Refused if the
 * runbook changed since the draft was made, so an approval never overwrites someone else's version.
 */
export async function approveRunbookDraft(id: number, edited: RunbookBody, user: { id: number | null; username: string }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const d = (await client.query(`SELECT * FROM runbook_drafts WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!d) throw new KnowledgeError(404, "Draft not found");
    if (d.status !== "draft") throw new KnowledgeError(409, `This draft was already ${d.status}.`);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('runbook:' || $1))", [d.incident_type]);
    const cur = (await client.query(`SELECT * FROM runbooks WHERE incident_type = $1 ORDER BY version DESC LIMIT 1`, [d.incident_type])).rows[0];
    if ((cur?.version ?? null) !== d.base_version) {
      throw new KnowledgeError(409, `The ${d.incident_type} runbook changed since this draft was made (now version ${cur?.version}). Draft again.`);
    }
    const body: RunbookBody = {
      title: redactText(edited.title.trim()),
      summary: redactText(edited.summary.trim()),
      confirm: edited.confirm.map((s) => redactText(s.trim())).filter(Boolean),
      next_check: redactText(edited.next_check.trim()),
      who_acts: edited.who_acts,
      steps: edited.steps.map((s) => redactText(s.trim())).filter(Boolean),
      escalate_when: edited.escalate_when.map((s) => redactText(s.trim())).filter(Boolean),
    };
    const version = (cur?.version ?? 0) + 1;
    await client.query(
      `INSERT INTO runbooks (incident_type, version, scenario, title, summary, confirm, next_check, who_acts, steps, escalate_when, approved_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [d.incident_type, version, cur?.scenario ?? null, body.title, body.summary, JSON.stringify(body.confirm), body.next_check, body.who_acts,
        JSON.stringify(body.steps), JSON.stringify(body.escalate_when), `${user.username} (draft #${id})`.slice(0, 120)],
    );
    const score = similarity(bodyText(d.draft), bodyText(body));
    await client.query(
      `UPDATE runbook_drafts SET status = 'approved', decided_by = $2, decided_at = NOW(), approved_version = $3, similarity = $4, edit_class = $5 WHERE id = $1`,
      [id, user.id, version, score, editClass(score)],
    );
    await client.query(`UPDATE runbook_drafts SET status = 'superseded' WHERE incident_type = $1 AND status = 'draft' AND id <> $2`, [d.incident_type, id]);
    await client.query("COMMIT");
    return { id, incident_type: d.incident_type, version, similarity: score, edit_class: editClass(score), warnings: runbookWarnings(body, cur ? bodyOf(cur) : null) };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function rejectRunbookDraft(id: number, reason: string, userId: number | null) {
  const r = await pool.query(
    `UPDATE runbook_drafts SET status = 'rejected', decided_by = $2, decided_at = NOW(), reject_reason = $3 WHERE id = $1 AND status = 'draft' RETURNING id`,
    [id, userId, redactText(reason.trim()).slice(0, 300) || null],
  );
  if (!r.rowCount) {
    const e = (await pool.query(`SELECT status FROM runbook_drafts WHERE id = $1`, [id])).rows[0];
    throw e ? new KnowledgeError(409, `This draft was already ${e.status}.`) : new KnowledgeError(404, "Draft not found");
  }
}

/** How drafts fared: the 6c measure is "approved with small or no edits in most cases". */
export async function draftStats() {
  const q = async (table: string) => {
    const r = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
              COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
              COUNT(*) FILTER (WHERE edit_class = 'unchanged')::int AS unchanged,
              COUNT(*) FILTER (WHERE edit_class = 'small')::int AS small_edits,
              COUNT(*) FILTER (WHERE edit_class = 'large')::int AS large_edits,
              COUNT(*) FILTER (WHERE status = 'approved' AND source = 'claude')::int AS approved_claude,
              ROUND(AVG(similarity) FILTER (WHERE status = 'approved')::numeric, 3)::float8 AS mean_similarity
         FROM ${table}`,
    );
    const s = r.rows[0];
    return { ...s, small_or_no_edits_rate: s.approved ? Math.round(((s.unchanged + s.small_edits) / s.approved) * 1000) / 1000 : null };
  };
  return { closeout: await q("closeout_drafts"), runbook: await q("runbook_drafts") };
}
