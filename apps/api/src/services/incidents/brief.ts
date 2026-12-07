import { readFileSync } from "fs";
import type { PoolClient } from "pg";
import { pool } from "../../database/db.js";
import { aiService } from "../ai-service.js";
import { redactText } from "../redact.js";
import { addTimeline } from "./incident-service.js";
import { claudeBrief, claudeConfigured } from "./brief-claude.js";
import { incidentQuery, searchKnowledge } from "../knowledge/knowledge.js";

/**
 * The AI incident brief (plan §6 phase 4). It replaces the phase 2 RCA suggestion.
 *
 * The server collects evidence (telemetry, diagnostics, store and fleet context, recovery state,
 * the approved runbook and resolved incidents with a recorded outcome) and numbers each item.
 * Rules write a first brief from that evidence: the likely cause, other possible causes, missing
 * evidence and the next safe check. Grouping by store and version comes from queries, never from
 * a model. If an AI provider is switched on for briefs (STACKLENS_BRIEF_AI), it may rewrite the
 * brief using only the numbered evidence; any claim that doesn't cite an evidence item is dropped.
 *
 * Advisory only (plan §5 rule 11): nothing here starts, approves or blocks an action.
 */

export type Who = "stacklens" | "operator" | "store_staff" | "technician";
const WHO: Who[] = ["stacklens", "operator", "store_staff", "technician"];

export interface Evidence {
  id: string;
  kind: "incident" | "signal" | "kiosk" | "diagnostics" | "store" | "fleet" | "recovery" | "runbook" | "history" | "manual" | "ticket";
  at: string | null;
  text: string;
}

export interface Claim {
  text: string;
  evidence: string[];
}

export interface Brief {
  version: 1;
  source: string; // "rules" or the AI provider's name
  generated_at: string;
  likely_cause: (Claim & { confidence: "high" | "medium" | "low" }) | null;
  alternatives: Claim[];
  missing_evidence: string[];
  next_check: (Claim & { who: Who }) | null;
  thin_evidence: boolean;
  dropped_claims: number;
  runbook: { incident_type: string; version: number; title: string } | null;
  evidence: Evidence[];
  ai_error?: string;
  /** Which arm of the rules-vs-AI comparison this incident is in (T27). */
  arm?: "ai" | "rules";
  ai_usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number | null };
}

const DIAGNOSTICS_FRESH_MIN = 15;
// A manual passage without a matching error code needs at least this search score to become evidence.
const MANUAL_MIN_SCORE = 6;
const MANUAL_EVIDENCE_CHARS = 900;
// The same for a past service ticket (phase 6b); only tickets resolved as fixed with a recorded fix count.
const TICKET_MIN_SCORE = 6;
const TICKET_EVIDENCE_CHARS = 700;
const BRIEF_AI_TIMEOUT_MS = 45_000;

function iso(v: unknown): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function pct(v: unknown): string {
  return typeof v === "number" ? `${Math.round(v)}%` : "unknown";
}

function ageMin(v: unknown): number | null {
  const t = iso(v);
  return t ? (Date.now() - new Date(t).getTime()) / 60_000 : null;
}

// ---------- evidence ----------

interface Context {
  inc: any;
  evidence: Evidence[];
  ids: Record<string, string>; // named handles for the rules below
  facts: Record<string, any>;
  runbook: any | null;
}

function adder(ctx: Context) {
  return (name: string, kind: Evidence["kind"], text: string, at: unknown = null, max = 400): string => {
    const id = `E${ctx.evidence.length + 1}`;
    ctx.evidence.push({ id, kind, at: iso(at), text: redactText(text).slice(0, max) });
    ctx.ids[name] = id;
    return id;
  };
}

async function gather(client: PoolClient, incidentId: number): Promise<Context | null> {
  const r = await client.query(
    `SELECT i.*, k.kiosk_number, k.status AS kiosk_status, k.last_seen_at, k.app_version, k.app_version_at,
            k.screen_state, k.screen_state_at, k.lock_state, s.store_number, p.status AS parent_status,
            p.title AS parent_title, p.hold_active AS parent_hold
       FROM incidents i
       LEFT JOIN kiosks k ON k.id = i.kiosk_id
       LEFT JOIN stores s ON s.id = i.store_id
       LEFT JOIN incidents p ON p.id = i.parent_incident_id
      WHERE i.id = $1`,
    [incidentId],
  );
  const inc = r.rows[0];
  if (!inc) return null;
  const ctx: Context = { inc, evidence: [], ids: {}, facts: {}, runbook: null };
  const add = adder(ctx);

  add("incident", "incident", `${inc.title} (${inc.scope} incident, ${inc.event_count} event(s), status ${inc.status})`, inc.opened_at);
  ((inc.details?.recent_lines as string[] | undefined) ?? []).slice(0, 3).forEach((line, n) => {
    add(`line${n}`, "signal", `Log line: ${line}`, n === 0 ? inc.last_fault_at : null);
  });
  if (inc.details?.baselines && (inc.details.baselines.cpu || inc.details.baselines.mem)) {
    const bl = inc.details.baselines;
    const part = (m: "cpu" | "mem", label: string) =>
      bl[m] ? `${label} normally ${pct(bl[m].mean)} (± ${pct(bl[m].sd)}), ${pct(inc.details[m])} when this opened` : "";
    const top = inc.details.top_processes;
    add("baseline", "signal",
      [part("cpu", "CPU"), part("mem", "memory")].filter(Boolean).join("; ") +
        (top?.cpu?.[0] || top?.mem?.[0] ? `; top users: ${[top.cpu?.[0] && `${top.cpu[0].name} (CPU ${top.cpu[0].cpu_pct}%)`, top.mem?.[0] && `${top.mem[0].name} (${Math.round(top.mem[0].mem_mb)} MB)`].filter(Boolean).join(", ")}` : ""),
      inc.opened_at);
  }
  if (inc.details?.escalation?.reason) add("escalation", "recovery", `Escalated: ${inc.details.escalation.reason}`, inc.details.escalation.at);

  // ---- the kiosk ----
  if (inc.kiosk_id) {
    ctx.facts.kioskOnline = inc.kiosk_status === "online" || inc.kiosk_status === "degraded";
    add("kiosk", "kiosk", `Kiosk ${inc.kiosk_number} is ${inc.kiosk_status ?? "unknown"}; last live contact ${iso(inc.last_seen_at) ?? "never"}`, inc.last_seen_at);
    if (inc.app_version) {
      ctx.facts.appVersion = inc.app_version;
      add("version", "kiosk", `Kiosk app version ${inc.app_version} (as the app reports it)`, inc.app_version_at);
    }
    if (inc.screen_state) add("screen", "kiosk", `Screen state ${inc.screen_state} (as the app reports it)`, inc.screen_state_at);
    if (inc.lock_state && inc.lock_state !== "none") add("lock", "kiosk", `Maintenance lock state: ${inc.lock_state}`);

    const t = await client.query(
      `SELECT observed_at, cpu, mem, disk, net_ok, app_ready, printer_state, spooler_state, extra
         FROM telemetry_samples WHERE kiosk_id = $1 AND delivery = 'live' ORDER BY observed_at DESC LIMIT 1`,
      [inc.kiosk_id],
    );
    const s = t.rows[0];
    if (s) {
      ctx.facts.sample = s;
      const parts = [
        `app ready ${s.app_ready === null ? "unknown" : s.app_ready ? "yes" : "no"}`,
        `CPU ${pct(s.cpu)}`,
        `memory ${pct(s.mem)}`,
        `disk ${pct(s.disk)}`,
        s.printer_state ? `printer ${s.printer_state}` : "",
        s.spooler_state ? `spooler ${s.spooler_state}` : "",
        typeof s.extra?.print_jobs?.count === "number" ? `${s.extra.print_jobs.count} print job(s) waiting` : "",
        s.extra?.top_processes?.cpu?.[0] ? `top CPU ${s.extra.top_processes.cpu[0].name} ${s.extra.top_processes.cpu[0].cpu_pct}%` : "",
        s.extra?.top_processes?.mem?.[0] ? `top memory ${s.extra.top_processes.mem[0].name} ${Math.round(s.extra.top_processes.mem[0].mem_mb)} MB` : "",
      ].filter(Boolean);
      add("sample", "signal", `Latest live health sample: ${parts.join(", ")}`, s.observed_at);
    }

    const d = await client.query(
      `SELECT s.output, s.result_received_at FROM recovery_steps s JOIN recovery_executions x ON x.id = s.execution_id
        WHERE s.kiosk_id = $1 AND x.kind = 'diagnostics' AND s.result = 'collected'
        ORDER BY s.result_received_at DESC LIMIT 1`,
      [inc.kiosk_id],
    );
    const diag = d.rows[0]?.output?.diagnostics;
    const age = ageMin(d.rows[0]?.result_received_at);
    if (diag && age !== null && age <= DIAGNOSTICS_FRESH_MIN) {
      ctx.facts.diagnostics = diag;
      const app = diag.app ?? {};
      const procs = app.processes ? Object.entries(app.processes).map(([n, up]) => `${n} ${up ? "running" : "not running"}`).join(", ") : "";
      const queues = Object.entries(diag.printers?.queues ?? {}).map(([p, q]: [string, any]) => `${p}: ${q.readable ? `${q.job_count} job(s)` : "queue unreadable"}`);
      const pay = diag.payment ? `payment source ${diag.payment.error ? "unreachable" : `${diag.payment.state}, ${diag.payment.open_transactions} open`}` : "";
      const parts = [
        `app ready ${app.ready === undefined ? "not configured" : app.ready ? "yes" : "no"}`,
        app.screen_state ? `screen ${app.screen_state}` : "",
        procs,
        `CPU ${pct(diag.system?.cpu)}, memory ${pct(diag.system?.mem)}, disk ${pct(diag.system?.disk)}`,
        diag.printers?.printer_state ? `printer ${diag.printers.printer_state}` : "",
        diag.printers?.spooler_state ? `spooler ${diag.printers.spooler_state}` : "",
        queues.join("; "),
        pay,
      ].filter(Boolean);
      add("diagnostics", "diagnostics", `Diagnostics: ${parts.join(", ")}`, diag.collected_at);
      const errLines = ((diag.log?.lines as string[]) ?? []).filter((l) => /\b(ERROR|FATAL|CRITICAL|EXCEPTION)\b/i.test(l));
      if (errLines.length) add("diagLog", "diagnostics", `Last error line in the app log: ${errLines[errLines.length - 1]}`, diag.collected_at);
    }
  }

  // ---- the store (queries, not the model) ----
  if (inc.store_id) {
    const k = await client.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'offline')::int AS offline,
              COUNT(*) FILTER (WHERE status = 'offline' AND status_changed_at > $2::timestamptz - INTERVAL '10 minutes'
                                 AND status_changed_at < $2::timestamptz + INTERVAL '10 minutes')::int AS offline_together
         FROM kiosks WHERE store_id = $1 AND device_uid IS NOT NULL`,
      [inc.store_id, inc.opened_at],
    );
    const same = await client.query(
      `SELECT COUNT(DISTINCT kiosk_id)::int AS n FROM incidents
        WHERE store_id = $1 AND type = $2 AND scope = 'kiosk' AND resolved_at IS NULL AND NOT occurred_offline
          AND kiosk_id IS DISTINCT FROM $3`,
      [inc.store_id, inc.type, inc.kiosk_id],
    );
    const st = k.rows[0];
    ctx.facts.store = { ...st, sameTypeOthers: same.rows[0].n };
    if (st.total > 0) {
      add("store", "store",
        `Store ${inc.store_number}: ${st.offline} of ${st.total} kiosks offline (${st.offline_together} went offline within 10 minutes of this incident); ` +
          `${same.rows[0].n} other kiosk(s) in the store have the same open fault`);
    }
    if (inc.parent_incident_id) {
      add("parent", "store", `Linked to store incident #${inc.parent_incident_id}: ${inc.parent_title} (${inc.parent_hold ? "hold active" : "no hold"})`);
    }
    if (inc.scope === "store") {
      const c = await client.query(
        `SELECT k.kiosk_number, k.status FROM incidents c JOIN kiosks k ON k.id = c.kiosk_id WHERE c.parent_incident_id = $1 ORDER BY k.kiosk_number`,
        [inc.id],
      );
      if (c.rows.length) add("children", "store", `Kiosks in this store incident: ${c.rows.map((x) => `${x.kiosk_number} (${x.status})`).join(", ")}`);
      ctx.facts.childCount = c.rows.length;
      if (inc.hold_active) add("hold", "store", "Store hold is active: automatic actions in this store wait");
    }
  }

  // ---- the fleet: the same fault by app version, last 24 h (plan §6 phase 4) ----
  if (["app_crash", "app_freeze", "app_error"].includes(inc.type)) {
    const v = await client.query(
      `SELECT k.app_version, COUNT(DISTINCT i.kiosk_id)::int AS kiosks, COUNT(DISTINCT i.store_id)::int AS stores
         FROM incidents i JOIN kiosks k ON k.id = i.kiosk_id
        WHERE i.type = $1 AND i.scope = 'kiosk' AND NOT i.occurred_offline AND i.opened_at > NOW() - INTERVAL '24 hours'
        GROUP BY k.app_version`,
      [inc.type],
    );
    if (inc.app_version) {
      const mine = v.rows.find((x) => x.app_version === inc.app_version) ?? { kiosks: 0, stores: 0 };
      const others = v.rows.filter((x) => x.app_version !== inc.app_version).reduce((n, x) => n + x.kiosks, 0);
      ctx.facts.fleet = { sameVersionKiosks: mine.kiosks, sameVersionStores: mine.stores, otherVersionKiosks: others };
      add("fleet", "fleet",
        `Last 24 h, same fault: ${mine.kiosks} kiosk(s) in ${mine.stores} store(s) on version ${inc.app_version}; ${others} kiosk(s) on other versions (versions as kiosks report them now)`);
    }
  }

  // ---- recovery ----
  const x = await client.query(
    `SELECT x.status, x.skip_reason, x.evidence->>'would' AS would, x.created_at
       FROM recovery_executions x WHERE x.incident_id = $1 AND x.kind = 'playbook' ORDER BY x.id DESC LIMIT 1`,
    [inc.id],
  );
  if (x.rows[0]) {
    const e = x.rows[0];
    ctx.facts.recovery = e;
    add("recovery", "recovery",
      e.status === "dry_run" ? `Recovery is in dry run: it would ${e.would ?? "act"}` : `Recovery: ${e.status}${e.skip_reason ? ` (${e.skip_reason})` : ""}`,
      e.created_at);
  }

  // ---- the approved runbook ----
  const rb = await client.query(
    `SELECT * FROM runbooks WHERE incident_type = $1 ORDER BY version DESC LIMIT 1`,
    [inc.type],
  );
  if (rb.rows[0]) {
    ctx.runbook = rb.rows[0];
    add("runbook", "runbook", `Runbook "${rb.rows[0].title}" v${rb.rows[0].version}: ${rb.rows[0].next_check}`);
  }

  // ---- resolved incidents of the same type with a recorded outcome ----
  const h = await client.query(
    `SELECT i.id, i.confirmed_cause, i.action_taken, i.outcome, i.outcome_at, k.kiosk_number
       FROM incidents i LEFT JOIN kiosks k ON k.id = i.kiosk_id
      WHERE i.type = $1 AND i.outcome IS NOT NULL AND i.id <> $2 AND i.outcome_at > NOW() - INTERVAL '90 days'
      ORDER BY (i.kiosk_id IS NOT DISTINCT FROM $3) DESC, (i.store_id IS NOT DISTINCT FROM $4) DESC, i.outcome_at DESC
      LIMIT 3`,
    [inc.type, inc.id, inc.kiosk_id, inc.store_id],
  );
  ctx.facts.history = h.rows;
  h.rows.forEach((row, n) => {
    add(`history${n}`, "history",
      `Incident #${row.id}${row.kiosk_number ? ` on kiosk ${row.kiosk_number}` : ""}: confirmed cause "${row.confirmed_cause ?? "not recorded"}", action "${row.action_taken ?? "none"}", outcome ${row.outcome}`,
      row.outcome_at);
  });

  // ---- the equipment manuals (phase 6a): how this kind of fault is checked or fixed ----
  // A passage counts if it names one of the incident's error codes or matches its words strongly.
  ctx.facts.manual = [];
  try {
    const { query, codes } = incidentQuery(inc.type, (inc.details?.recent_lines as string[] | undefined) ?? []);
    const hits = await searchKnowledge(query, { codes, limit: 3 });
    hits.filter((h) => h.matched_codes.length > 0 || h.score >= MANUAL_MIN_SCORE).forEach((h, n) => {
      const id = add(`manual${n}`, "manual",
        `${h.ref} "${h.heading}" (${h.title}, version ${h.version}): ${h.text.replace(/\s+/g, " ").trim()}`, null, MANUAL_EVIDENCE_CHARS);
      ctx.facts.manual.push({ id, ref: h.ref, heading: h.heading, codes: h.matched_codes });
    });
  } catch (err) {
    console.warn(`⚠️ [Brief] Manual search failed for incident ${incidentId}:`, (err as Error).message);
  }

  // ---- past service tickets (phase 6b): what fixed this fault before, confirmed fixes only ----
  ctx.facts.tickets = [];
  try {
    const { query, codes } = incidentQuery(inc.type, (inc.details?.recent_lines as string[] | undefined) ?? []);
    const hits = await searchKnowledge(query, { codes, limit: 3, kinds: ["tickets"], confirmedOnly: true });
    hits.filter((h) => h.matched_codes.length > 0 || h.score >= TICKET_MIN_SCORE).forEach((h, n) => {
      const when = h.resolved_at ? `, resolved ${String(new Date(h.resolved_at).toISOString()).slice(0, 10)}` : "";
      const id = add(`ticket${n}`, "ticket", `Past ticket ${h.ref} "${h.heading}"${when}: ${h.text.replace(/\s+/g, " ").trim()}`, null, TICKET_EVIDENCE_CHARS);
      const cause = h.text.match(/^Cause: (.+)$/m)?.[1]?.trim() ?? null;
      const fix = h.text.match(/^Fix: (.+)$/m)?.[1]?.trim() ?? null;
      ctx.facts.tickets.push({ id, ref: h.ref, title: h.heading, codes: h.matched_codes, cause, fix });
    });
  } catch (err) {
    console.warn(`⚠️ [Brief] Ticket search failed for incident ${incidentId}:`, (err as Error).message);
  }
  return ctx;
}

// ---------- the rules draft ----------

function claim(text: string, ...evidence: Array<string | undefined>): Claim {
  return { text, evidence: evidence.filter((e): e is string => !!e) };
}

function rulesBrief(ctx: Context): Omit<Brief, "version" | "source" | "generated_at" | "evidence" | "dropped_claims" | "runbook"> {
  const { inc, ids, facts } = ctx;
  const rb = ctx.runbook;
  const s = facts.sample ?? {};
  const diag = facts.diagnostics;
  const mem = typeof diag?.system?.mem === "number" ? diag.system.mem : s.mem;
  const cpu = typeof diag?.system?.cpu === "number" ? diag.system.cpu : s.cpu;
  const resourceId = diag ? ids.diagnostics : ids.sample;
  const store = facts.store ?? { total: 0, offline: 0, offline_together: 0, sameTypeOthers: 0 };
  const fleet = facts.fleet;
  const versionCluster = fleet && fleet.sameVersionKiosks >= 3 && fleet.sameVersionStores >= 2 && fleet.otherVersionKiosks === 0;
  const storeShared = inc.scope === "store" || !!inc.parent_incident_id || store.sameTypeOthers >= 1;

  let likely: Brief["likely_cause"] = null;
  const alternatives: Claim[] = [];
  let next: Brief["next_check"] = rb ? { ...claim(rb.next_check, ids.runbook), who: rb.who_acts as Who } : null;

  switch (inc.type) {
    case "kiosk_offline": {
      const together = Math.max(store.offline_together, inc.scope === "store" ? facts.childCount ?? 0 : 0);
      if (storeShared || together >= 2) {
        likely = { ...claim(`A shared store network or power problem: ${together || store.offline} kiosks in store ${inc.store_number} lost contact together`, ids.store, ids.parent, ids.children), confidence: "high" };
        alternatives.push(claim("Each kiosk failed separately (unlikely when they went offline together)", ids.store));
        next = { ...claim(`Ask store staff in store ${inc.store_number} to check the router or internet line before anything else`, ids.store, ids.runbook), who: "store_staff" };
      } else {
        likely = { ...claim("This kiosk lost power or network, or its agent stopped; the other kiosks in the store are still online", ids.kiosk, ids.store), confidence: "medium" };
        alternatives.push(claim("A problem with this kiosk's network cable or switch port", ids.kiosk));
      }
      break;
    }
    case "app_crash":
    case "app_freeze":
    case "app_error": {
      if (versionCluster) {
        likely = { ...claim(`A fault in app version ${inc.app_version}: ${fleet.sameVersionKiosks} kiosks in ${fleet.sameVersionStores} stores on that version had this fault in 24 h, none on other versions`, ids.fleet, ids.version), confidence: "high" };
        alternatives.push(claim("Something shared outside the app, such as a backend or a network change", ids.fleet));
        next = { ...claim(`Send the release owner the version comparison and hold further rollout of ${inc.app_version}; recover kiosks one at a time`, ids.fleet, ids.runbook), who: "operator" };
      } else if (storeShared && inc.type !== "app_error") {
        likely = { ...claim(`Something shared in store ${inc.store_number}: other kiosks there have the same fault`, ids.store, ids.parent), confidence: "medium" };
        alternatives.push(claim("Separate faults on each kiosk", ids.store));
      } else if (typeof mem === "number" && mem >= 90) {
        likely = { ...claim(`The app ran short of memory (memory ${pct(mem)})`, resourceId), confidence: "medium" };
        alternatives.push(claim("An app fault unrelated to memory", ids.line0 ?? ids.incident));
      } else if (inc.type === "app_freeze" && typeof cpu === "number" && cpu >= 90) {
        likely = { ...claim(`The app is stuck under load (CPU ${pct(cpu)})`, resourceId), confidence: "medium" };
        alternatives.push(claim("A hang inside the app that isn't using CPU", ids.incident));
      } else if (inc.type === "app_error" && ids.line0) {
        likely = { ...claim("The app logged errors; see the latest line", ids.line0, ids.incident), confidence: "medium" };
      } else {
        const lineId = ids.diagLog ?? ids.line0;
        likely = {
          ...claim(inc.type === "app_crash" ? "The app process stopped on this kiosk; the data doesn't show why" : "The app stopped answering on this kiosk; the data doesn't show why", ids.incident, ids.sample, lineId),
          confidence: "low",
        };
        if (lineId) alternatives.push(claim("The last error line in the app log may be the cause", lineId));
      }
      break;
    }
    case "spooler_stopped":
      likely = { ...claim("The print spooler service stopped", ids.sample ?? ids.incident, ids.diagnostics), confidence: "high" };
      alternatives.push(claim("A printer driver problem stopping the spooler repeatedly", ids.history0 ?? ids.incident));
      break;
    case "printer_fault": {
      const state = diag?.printers?.printer_state ?? s.printer_state ?? "a fault";
      likely = { ...claim(`The printer reports ${state}: a physical problem at the kiosk`, resourceId ?? ids.incident), confidence: "high" };
      break;
    }
    case "print_jobs_stuck":
      likely = { ...claim("Print jobs are stuck while the spooler runs", ids.sample ?? ids.incident, ids.diagnostics), confidence: "medium" };
      alternatives.push(claim("The printer has a fault it doesn't report", ids.sample ?? ids.incident));
      break;
    case "resource_unusual": {
      const b = inc.details?.baselines ?? {};
      const over = (["cpu", "mem"] as const).filter((m) => typeof inc.details?.[m] === "number" && b[m]?.mean !== undefined && inc.details[m] > b[m].mean);
      const what = over.map((m) => `${m === "cpu" ? "CPU" : "memory"} ${pct(inc.details[m])} against a normal ${pct(b[m].mean)}`).join(", ");
      const top = inc.details?.top_processes?.[over.includes("mem") ? "mem" : "cpu"]?.[0];
      likely = {
        ...claim(`Unusual for this kiosk: ${what || "resource use well above its normal level"}${top ? `; the top user is ${top.name}` : ""}`, ids.baseline ?? ids.incident, ids.sample),
        confidence: top ? "medium" : "low",
      };
      break;
    }
    case "resource_high":
      likely = { ...claim(`Resource use is high (CPU ${pct(cpu)}, memory ${pct(mem)}, disk ${pct(diag?.system?.disk ?? s.disk)})`, resourceId ?? ids.incident), confidence: "medium" };
      break;
    case "kiosk_out_of_service":
      likely = { ...claim(`A StackLens maintenance lock is ${inc.lock_state === "unknown" ? "possibly still" : "still"} held, so the kiosk refuses payments`, ids.lock ?? ids.incident), confidence: "high" };
      break;
  }

  // The runbook says to refresh diagnostics, but fresh ones are already in: move on to what they show.
  if (diag && next && /^Refresh diagnostics/i.test(next.text)) {
    const app = diag.app ?? {};
    const pay = diag.payment;
    const payOpen = pay && !pay.error && (pay.state !== "idle" || pay.open_transactions > 0);
    if (inc.type === "app_freeze" && app.ready === false) {
      const running = app.processes ? Object.values(app.processes).some(Boolean) : null;
      next = {
        ...claim(
          `Diagnostics show the app ${running ? "running but not answering" : "not answering"}. ` +
            (payOpen
              ? "A payment is open: wait for it to close before any restart."
              : pay && !pay.error
                ? "No payment is open, so the S2 restart can go ahead when asked; it checks the payment again and takes the lock first."
                : "The payment state isn't known, so no restart can run until it is."),
          ids.diagnostics, ids.runbook),
        who: "operator",
      };
    } else if (app.ready === true && ["app_freeze", "app_crash"].includes(inc.type)) {
      next = { ...claim("Diagnostics show the app answering again: wait for the next live checks to confirm before acting.", ids.diagnostics), who: "operator" };
    } else {
      next = { ...claim(`Diagnostics are in (CPU ${pct(diag.system?.cpu)}, memory ${pct(diag.system?.mem)}, disk ${pct(diag.system?.disk)}): follow the runbook's next steps.`, ids.diagnostics, ids.runbook), who: next.who };
    }
  }

  // A manual passage for the incident's own error code says how to do the next check.
  const proc = (facts.manual ?? []).find((m: any) => m.codes.length > 0);
  if (next && proc) {
    next = { ...next, text: `${next.text} How to: ${proc.ref} ("${proc.heading}").`, evidence: [...next.evidence, proc.id] };
  }

  // A past ticket with the incident's own error code: its confirmed cause is worth ruling out.
  const past = (facts.tickets ?? []).find((t: any) => t.codes.length > 0 && t.cause);
  if (past && alternatives.length < 4) {
    alternatives.push(claim(`As in past ticket ${past.ref}: ${past.cause.replace(/\.$/, "")}${past.fix ? ` (fixed by: ${past.fix.replace(/\.$/, "")})` : ""}`, past.id));
  }

  // Recovery is held for the store: say so in the next check.
  if (inc.parent_hold || (inc.scope === "store" && inc.hold_active)) {
    if (next && inc.type !== "kiosk_offline") next = { ...next, text: `${next.text} Automatic recovery is held for the store until the store incident is dealt with.`, evidence: [...next.evidence, ids.parent ?? ids.hold].filter(Boolean) as string[] };
  }

  const missing: string[] = [];
  if (inc.kiosk_id && !facts.kioskOnline) missing.push(`No live data from the kiosk since ${iso(inc.last_seen_at) ?? "it enrolled"}; diagnostics can't run until it reconnects.`);
  else if (inc.kiosk_id && !facts.diagnostics) missing.push(`No diagnostics from the last ${DIAGNOSTICS_FRESH_MIN} minutes: use Refresh diagnostics.`);
  if (inc.kiosk_id && !inc.app_version) missing.push("The kiosk app doesn't report its version, so a bad release can't be ruled in or out.");
  if (!(facts.history ?? []).length) missing.push("No resolved incidents of this type with a recorded outcome yet.");
  if (!ctx.runbook) missing.push("There's no approved runbook for this incident type.");

  const thin = !likely || likely.confidence === "low" || likely.evidence.filter((e) => e !== ids.runbook && e !== ids.incident).length === 0;
  return { likely_cause: likely, alternatives, missing_evidence: missing, next_check: next, thin_evidence: thin };
}

// ---------- the optional AI rewrite ----------

function briefProviders(): string[] {
  return (process.env.STACKLENS_BRIEF_AI || "").split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
}

/**
 * The rules-vs-AI comparison (T27): STACKLENS_BRIEF_AI_SHARE (0 to 1, default 1) is the share of
 * incidents whose brief the AI rewrites. The arm comes from the incident id, so rebuilds of one
 * incident's brief always stay in the same arm.
 */
function aiArm(incidentId: number): boolean {
  const raw = Number(process.env.STACKLENS_BRIEF_AI_SHARE ?? 1);
  const share = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : 1;
  if (share >= 1) return true;
  if (share <= 0) return false;
  const h = ((incidentId * 2654435761) >>> 0) / 4294967296; // spreads consecutive ids evenly
  return h < share;
}

function evidenceText(ctx: Context): string {
  return ctx.evidence.map((e) => `${e.id} [${e.kind}${e.at ? `, ${e.at}` : ""}] ${e.text}`).join("\n");
}

function prompt(ctx: Context, draft: ReturnType<typeof rulesBrief>): string {
  return [
    "You help a kiosk support team decide the next step on an incident. Use ONLY the numbered evidence below.",
    "Every claim must cite one or more evidence ids from the list, like [\"E2\", \"E5\"]. Claims without a valid citation are discarded.",
    "Don't invent facts, numbers or causes the evidence doesn't support. If the evidence is thin, say so in missing_evidence.",
    "The next check must be safe and must not go beyond the runbook; you can't start, approve or block any action.",
    `who must be one of: ${WHO.join(", ")}. confidence must be high, medium or low.`,
    "",
    "Evidence:",
    ...ctx.evidence.map((e) => `${e.id} [${e.kind}${e.at ? `, ${e.at}` : ""}] ${e.text}`),
    "",
    "A first draft made by rules (improve it if the evidence supports it):",
    JSON.stringify(draft),
    "",
    'Answer with one JSON object only: {"likely_cause": {"text": "", "evidence": [], "confidence": ""}, "alternatives": [{"text": "", "evidence": []}], "missing_evidence": [""], "next_check": {"text": "", "evidence": [], "who": ""}}',
  ].join("\n");
}

async function askModel(ctx: Context, draft: ReturnType<typeof rulesBrief>): Promise<{ provider: string; data: any; usage?: Brief["ai_usage"] } | null> {
  // Test-only hook: a file with a canned model answer, to check the citation filter. Never set in production.
  const fake = process.env.STACKLENS_BRIEF_FAKE_LLM;
  if (fake) return { provider: "test-fake", data: JSON.parse(readFileSync(fake, "utf8")) };
  const providers = briefProviders();
  if (providers.length === 0) return null;
  // Claude gets its own integration: a fixed system prompt, structured output and refusal fallbacks.
  if (providers[0] === "anthropic" || providers[0] === "claude") {
    if (!claudeConfigured()) throw new Error("Claude is named in STACKLENS_BRIEF_AI but ANTHROPIC_API_KEY isn't set");
    const r = await claudeBrief(evidenceText(ctx), draft);
    return { provider: r.provider, data: r.data, usage: r.usage };
  }
  const p = aiService.generateJson(prompt(ctx, draft), providers);
  return await Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${BRIEF_AI_TIMEOUT_MS / 1000} s`)), BRIEF_AI_TIMEOUT_MS)),
  ]);
}

/** Keeps only claims that cite evidence in this brief; returns the claim or null, counting drops. */
function checked(raw: any, valid: Set<string>, drop: () => void): Claim | null {
  if (!raw || typeof raw.text !== "string" || !raw.text.trim()) {
    if (raw) drop();
    return null;
  }
  const cites = (Array.isArray(raw.evidence) ? raw.evidence : []).map(String).filter((e: string) => valid.has(e));
  if (cites.length === 0) {
    drop();
    return null;
  }
  return { text: redactText(raw.text.trim()).slice(0, 400), evidence: Array.from(new Set<string>(cites)) };
}

function merge(draft: ReturnType<typeof rulesBrief>, data: any, valid: Set<string>): { brief: ReturnType<typeof rulesBrief>; dropped: number } {
  let dropped = 0;
  const drop = () => dropped++;
  const likely = checked(data?.likely_cause, valid, drop);
  const conf = ["high", "medium", "low"].includes(data?.likely_cause?.confidence) ? data.likely_cause.confidence : "low";
  const alternatives = (Array.isArray(data?.alternatives) ? data.alternatives : []).slice(0, 4)
    .map((a: any) => checked(a, valid, drop)).filter((a: Claim | null): a is Claim => !!a);
  const nextRaw = checked(data?.next_check, valid, drop);
  const who = WHO.includes(data?.next_check?.who) ? (data.next_check.who as Who) : draft.next_check?.who ?? "operator";
  const missing = (Array.isArray(data?.missing_evidence) ? data.missing_evidence : [])
    .filter((m: unknown) => typeof m === "string" && m.trim()).slice(0, 6).map((m: string) => redactText(m).slice(0, 300));
  const brief = {
    likely_cause: likely ? { ...likely, confidence: conf as "high" | "medium" | "low" } : draft.likely_cause,
    alternatives: alternatives.length ? alternatives : draft.alternatives,
    missing_evidence: Array.from(new Set([...draft.missing_evidence, ...missing])),
    next_check: nextRaw ? { ...nextRaw, who } : draft.next_check,
    thin_evidence: draft.thin_evidence || (likely ? conf === "low" : false),
  };
  return { brief, dropped };
}

// ---------- build and store ----------

export async function buildBrief(incidentId: number): Promise<Brief | null> {
  const client = await pool.connect();
  let ctx: Context | null;
  try {
    ctx = await gather(client, incidentId);
  } finally {
    client.release();
  }
  if (!ctx) return null;
  const draft = rulesBrief(ctx);
  const base = {
    version: 1 as const,
    generated_at: new Date().toISOString(),
    runbook: ctx.runbook ? { incident_type: ctx.runbook.incident_type, version: ctx.runbook.version, title: ctx.runbook.title } : null,
    evidence: ctx.evidence,
  };
  // Drop citations the rules made to evidence that didn't exist (an absent optional item).
  const valid = new Set(ctx.evidence.map((e) => e.id));
  const clean = (c: Claim | null) => (c ? { ...c, evidence: c.evidence.filter((e) => valid.has(e)) } : c);
  draft.likely_cause = clean(draft.likely_cause) as Brief["likely_cause"];
  draft.next_check = clean(draft.next_check) as Brief["next_check"];
  draft.alternatives = draft.alternatives.map((a) => clean(a) as Claim).filter((a) => a.evidence.length > 0);

  const useAi = (briefProviders().length > 0 || !!process.env.STACKLENS_BRIEF_FAKE_LLM) && aiArm(incidentId);
  const arm: "ai" | "rules" = useAi ? "ai" : "rules";
  if (!useAi) return { ...base, source: "rules", arm, ...draft, dropped_claims: 0 };
  try {
    const answer = await askModel(ctx, draft);
    if (answer) {
      const { brief, dropped } = merge(draft, answer.data, valid);
      return { ...base, source: answer.provider, arm, ...brief, dropped_claims: dropped, ...(answer.usage ? { ai_usage: answer.usage } : {}) };
    }
  } catch (err) {
    return { ...base, source: "rules", arm, ...draft, dropped_claims: 0, ai_error: String((err as Error)?.message ?? err).slice(0, 200) };
  }
  return { ...base, source: "rules", arm, ...draft, dropped_claims: 0 };
}

export async function runNextBrief(): Promise<boolean> {
  const claim = await pool.query(
    `UPDATE incidents SET brief_status = 'running', updated_at = NOW()
      WHERE id = (
        SELECT id FROM incidents
         WHERE resolved_at IS NULL AND NOT occurred_offline
           AND (brief_status = 'pending' OR (brief_status = 'running' AND updated_at < NOW() - INTERVAL '5 minutes'))
         ORDER BY COALESCE(brief_requested_at, opened_at), id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, brief_requested_at::text AS requested`,
  );
  const row = claim.rows[0];
  if (!row) return false;
  try {
    const brief = await buildBrief(row.id);
    // A newer request that arrived while this ran leaves the status pending, so it runs again.
    // Compared as text: a JS Date would drop the microseconds and never match.
    await pool.query(
      `UPDATE incidents SET brief = $2, updated_at = NOW(),
              brief_status = CASE WHEN brief_requested_at::text IS DISTINCT FROM $3::text THEN 'pending' ELSE 'done' END
        WHERE id = $1`,
      [row.id, brief, row.requested],
    );
    const c = await pool.connect();
    try {
      await addTimeline(c, row.id, "brief_attached", {
        source: brief?.source, confidence: brief?.likely_cause?.confidence ?? null, dropped_claims: brief?.dropped_claims ?? 0,
      });
    } finally {
      c.release();
    }
  } catch (err) {
    const message = String((err as Error)?.message ?? err).slice(0, 300);
    await pool.query(`UPDATE incidents SET brief_status = 'failed', updated_at = NOW() WHERE id = $1`, [row.id]);
    console.warn(`⚠️ [Brief] Incident ${row.id}: ${message}`);
  }
  return true;
}

/** Asks for a new brief (after new diagnostics, an escalation or an operator's request). */
export async function requestBrief(client: PoolClient | null, incidentId: number) {
  await (client ?? pool).query(
    `UPDATE incidents SET brief_status = 'pending', brief_requested_at = NOW(), updated_at = NOW() WHERE id = $1 AND resolved_at IS NULL`,
    [incidentId],
  );
}

let started = false;

export function startBriefWorker() {
  if (started) return;
  started = true;
  if (process.env.STACKLENS_BRIEF_FAKE_LLM) console.warn("⚠️ [Brief] STACKLENS_BRIEF_FAKE_LLM is set: briefs use a canned test answer");
  const providers = briefProviders();
  const share = process.env.STACKLENS_BRIEF_AI_SHARE ?? "1";
  if (!providers.length) console.log("🧭 [Brief] Rules-only briefs (set STACKLENS_BRIEF_AI to let an AI provider rewrite them)");
  else if ((providers[0] === "anthropic" || providers[0] === "claude") && !claudeConfigured())
    console.warn("⚠️ [Brief] STACKLENS_BRIEF_AI names Claude but ANTHROPIC_API_KEY isn't set: briefs stay rules-only");
  else console.log(`🧭 [Brief] AI rewrite on (${providers.join(", ")}), share of incidents: ${share}`);
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      while (await runNextBrief()) {
        /* one at a time */
      }
    } catch (err) {
      console.error("❌ [Brief] Cycle failed:", err);
    } finally {
      busy = false;
    }
  }, 2000);
}
