import { pool } from "../../database/db.js";
import { redactDeep } from "../redact.js";
import { requestDiagnostics } from "../recovery/recovery-engine.js";
import { hasActiveKnowledge, searchKnowledge } from "../knowledge/knowledge.js";

/**
 * The AI investigator's tools (plan §6 phase 5a). Every tool is read-only: the one that reaches the
 * kiosk, run_diagnostics, sends the read-only collect_diagnostics command (phase 4). Each tool is
 * limited to the incident's kiosk and store (fleet comparisons return counts only), and every result
 * is redacted and size-capped before the model sees it. There's no free-form query tool.
 */

export interface ToolContext {
  investigationId: number;
  incident: { id: number; kiosk_id: number | null; store_id: number | null; type: string; title: string; opened_at: Date };
  diagnosticsRuns: number;
}

const MAX_RESULT_BYTES = 6000;
export const DIAGNOSTICS_PER_INVESTIGATION = 1;

const obj = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

/** Tool definitions for the Messages API (strict: inputs always match the schema). */
export const TOOL_DEFS = [
  { name: "get_incident", description: "The incident: type, title, status, timing, details, recent log lines (redacted), the last timeline entries and the current brief's likely cause.", input_schema: obj({}) },
  {
    name: "get_health",
    description: "Live health samples of the incident's kiosk for the last N minutes: app ready, CPU, memory, disk, printer, spooler, top processes, with min/avg/max and the latest samples. Replayed (late) samples are counted separately and are history, not current state.",
    input_schema: obj({ minutes: { type: "integer", description: "1 to 120" } }),
  },
  {
    name: "get_heartbeats",
    description: "Heartbeat gaps (no heartbeat for more than 2.5 intervals) and agent restarts for the incident's kiosk in the last N minutes, and the time since the last live heartbeat.",
    input_schema: obj({ minutes: { type: "integer", description: "1 to 240" } }),
  },
  {
    name: "run_diagnostics",
    description: "Ask the kiosk's agent for a fresh read-only snapshot (app health, processes, system, printers, payment source state, last log lines, redacted). Changes nothing on the kiosk. Waits up to 30 s; at most once per investigation.",
    input_schema: obj({}),
  },
  {
    name: "search_app_errors",
    description: "Search the app error lines the agents sent, in the last N hours. scope kiosk or store returns matching lines (redacted); scope fleet returns counts only (how many kiosks and stores had a match).",
    input_schema: obj({
      text: { type: "string", description: "Words to look for; empty matches every error line" },
      hours: { type: "integer", description: "1 to 168" },
      scope: { type: "string", enum: ["kiosk", "store", "fleet"] },
    }),
  },
  { name: "store_status", description: "Every kiosk in the incident's store: status, last live contact, app version, open incidents, lock state.", input_schema: obj({}) },
  {
    name: "compare_versions",
    description: "For this incident's type, how many kiosks and stores had it in the last N hours, by the app version the kiosks report (counts only).",
    input_schema: obj({ hours: { type: "integer", description: "1 to 168" } }),
  },
  { name: "similar_incidents", description: "Resolved incidents of the same type with their confirmed cause, action taken and outcome, nearest first (same kiosk, then store, then fleet).", input_schema: obj({}) },
  { name: "get_runbook", description: "The approved runbook for this incident type: how to confirm it, the safe next check, who acts, steps and when to escalate.", input_schema: obj({}) },
  { name: "recovery_history", description: "The kiosk's recent recovery decisions and results, its maintenance lock state, circuit breaker and maintenance window.", input_schema: obj({}) },
  {
    name: "search_manual",
    description: "Search the approved equipment manuals (kiosk, payment terminal, printer, scanner) for how to check or fix something. Returns the best passages with their reference (for example SK20 §4.1). Name error codes (PAY_TIMEOUT) and symptoms in the query. A manual says how a fault is usually checked or fixed; it doesn't say what happened on this kiosk.",
    input_schema: obj({
      query: { type: "string", description: "Error codes, symptoms and parts, for example 'PAY_TIMEOUT terminal not paired after firmware update'" },
      device_model: { type: "string", description: "A device model such as TP-7 or RP-80 to prefer, or empty for any" },
    }),
  },
  {
    name: "search_tickets",
    description: "Search past service tickets (redacted) for similar faults: what caused them and what fixed them. Returns ticket keys (for example SR-1021) with outcome, cause and fix. Only tickets resolved as fixed with a recorded fix, unless include_unconfirmed is true. A past ticket shows what caused a similar fault before, not what caused this one.",
    input_schema: obj({
      query: { type: "string", description: "Error codes, symptoms, device and version, for example 'AUTH_EXPIRED staff override token expired clock'" },
      error_code: { type: "string", description: "An error code to match exactly, such as AUTH_EXPIRED, or empty" },
      include_unconfirmed: { type: "boolean", description: "Also return tickets closed without a confirmed fix (won't fix, duplicate, couldn't reproduce)" },
    }),
  },
  {
    name: "submit_findings",
    description: "Finish the investigation with your findings. Cite the step numbers of the tool results each claim rests on; claims without a valid citation are discarded.",
    input_schema: obj({
      hypotheses: {
        type: "array",
        items: obj({ text: { type: "string" }, status: { type: "string", enum: ["supported", "ruled_out", "open"] }, steps: { type: "array", items: { type: "integer" } } }),
      },
      conclusion: obj({ text: { type: "string" }, confidence: { type: "string", enum: ["high", "medium", "low"] }, steps: { type: "array", items: { type: "integer" } } }),
      classification: { type: "string", enum: ["L1", "L2"] },
      next_step: obj({
        text: { type: "string" },
        who: { type: "string", enum: ["stacklens", "operator", "store_staff", "technician", "app_team"] },
        steps: { type: "array", items: { type: "integer" } },
      }),
      case_summary: { type: "string", description: "For L2: what the people who fix it need to know. Empty for L1." },
      proposal: obj({
        action: {
          type: "string",
          enum: ["restart_app", "restart_spooler", "clear_print_queue", "store_staff_check", "technician", "none"],
          description: "The one action you propose. Kiosk actions (restart_app, restart_spooler, clear_print_queue) go to a person for approval.",
        },
        reason: { type: "string" },
        steps: { type: "array", items: { type: "integer" } },
      }),
    }),
  },
].map((t) => ({ ...t, strict: true }));

const clampInt = (v: unknown, lo: number, hi: number, def: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : def;
};

/** Keeps a result under the size cap by shortening its longest arrays. */
export function capResult(v: unknown): { value: unknown; bytes: number; truncated: boolean } {
  let value = redactDeep(v);
  let s = JSON.stringify(value);
  let truncated = false;
  for (let i = 0; i < 12 && s.length > MAX_RESULT_BYTES; i++) {
    truncated = true;
    const shrink = (x: any): any => {
      if (Array.isArray(x)) return x.slice(0, Math.max(1, Math.floor(x.length / 2))).map(shrink);
      if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, shrink(y)]));
      if (typeof x === "string" && x.length > 300) return x.slice(0, 300) + "…";
      return x;
    };
    value = shrink(value);
    s = JSON.stringify(value);
  }
  if (s.length > MAX_RESULT_BYTES) {
    value = { truncated: true, text: s.slice(0, MAX_RESULT_BYTES) };
    s = JSON.stringify(value);
  }
  return { value, bytes: s.length, truncated };
}

class ToolError extends Error {}

function needKiosk(ctx: ToolContext): number {
  if (!ctx.incident.kiosk_id) throw new ToolError("This is a store incident with no single kiosk: use store_status, search_app_errors with scope store, or compare_versions.");
  return ctx.incident.kiosk_id;
}

function needStore(ctx: ToolContext): number {
  if (!ctx.incident.store_id) throw new ToolError("This incident has no store.");
  return ctx.incident.store_id;
}

export async function runTool(name: string, input: any, ctx: ToolContext): Promise<{ ok: boolean; result: unknown }> {
  try {
    return { ok: true, result: await dispatch(name, input ?? {}, ctx) };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, result: { error: err.message } };
    // Recovery engine refusals (rate limit, kiosk not found) are answers, not server faults.
    if (typeof (err as any)?.status === "number") return { ok: false, result: { error: (err as Error).message } };
    console.error(`❌ [Investigator] Tool ${name} failed:`, err);
    return { ok: false, result: { error: "The tool failed on the server" } };
  }
}

async function dispatch(name: string, input: any, ctx: ToolContext): Promise<unknown> {
  const inc = ctx.incident;
  switch (name) {
    case "get_incident": {
      const r = await pool.query(
        `SELECT i.id, i.scope, i.type, i.title, i.severity, i.status, i.opened_at, i.alerted_at, i.last_fault_at, i.event_count,
                i.details, i.brief->'likely_cause' AS brief_likely_cause, i.brief->'next_check' AS brief_next_check,
                k.kiosk_number, s.store_number
           FROM incidents i LEFT JOIN kiosks k ON k.id = i.kiosk_id LEFT JOIN stores s ON s.id = i.store_id WHERE i.id = $1`,
        [inc.id],
      );
      const t = await pool.query(
        `SELECT at, kind, detail FROM incident_timeline WHERE incident_id = $1 ORDER BY at DESC, id DESC LIMIT 20`,
        [inc.id],
      );
      return { ...r.rows[0], timeline: t.rows.reverse() };
    }
    case "get_health": {
      const kioskId = needKiosk(ctx);
      const minutes = clampInt(input.minutes, 1, 120, 30);
      const r = await pool.query(
        `SELECT observed_at, delivery, cpu, mem, disk, net_ok, app_ready, app_health_ms, printer_state, spooler_state,
                extra->'top_processes' AS top_processes, extra->>'app_screen_state' AS screen_state, extra->>'app_version' AS app_version
           FROM telemetry_samples WHERE kiosk_id = $1 AND observed_at > NOW() - make_interval(mins => $2) ORDER BY observed_at`,
        [kioskId, minutes],
      );
      const live = r.rows.filter((x) => x.delivery === "live");
      const stat = (f: "cpu" | "mem" | "disk") => {
        const v = live.map((x) => x[f]).filter((n) => typeof n === "number") as number[];
        return v.length ? { min: Math.round(Math.min(...v)), avg: Math.round(v.reduce((a, b) => a + b, 0) / v.length), max: Math.round(Math.max(...v)) } : null;
      };
      const readyChanges: Array<{ at: Date; ready: boolean | null }> = [];
      live.forEach((x, i) => {
        if (i === 0 || x.app_ready !== live[i - 1].app_ready) readyChanges.push({ at: x.observed_at, ready: x.app_ready });
      });
      return {
        minutes,
        live_samples: live.length,
        replayed_samples: r.rows.length - live.length,
        cpu_pct: stat("cpu"),
        mem_pct: stat("mem"),
        disk_pct: stat("disk"),
        app_ready_changes: readyChanges.slice(-10),
        printer_states: Array.from(new Set(live.map((x) => x.printer_state).filter(Boolean))),
        spooler_states: Array.from(new Set(live.map((x) => x.spooler_state).filter(Boolean))),
        latest: live.slice(-5).map((x) => ({ ...x, delivery: undefined })),
      };
    }
    case "get_heartbeats": {
      const kioskId = needKiosk(ctx);
      const minutes = clampInt(input.minutes, 1, 240, 60);
      const k = await pool.query(
        `SELECT k.status, k.last_seen_at, COALESCE(mp.interval_sec, 15) AS interval_sec
           FROM kiosks k LEFT JOIN monitoring_profiles mp ON mp.id = k.monitoring_profile_id WHERE k.id = $1`,
        [kioskId],
      );
      const r = await pool.query(
        `SELECT observed_at, boot_id, delivery FROM device_events
          WHERE kiosk_id = $1 AND type = 'heartbeat' AND observed_at > NOW() - make_interval(mins => $2) ORDER BY observed_at`,
        [kioskId, minutes],
      );
      const interval = Number(k.rows[0]?.interval_sec ?? 15) * 1000;
      const gaps: unknown[] = [];
      const restarts: unknown[] = [];
      for (let i = 1; i < r.rows.length; i++) {
        const a = r.rows[i - 1];
        const b = r.rows[i];
        const gap = new Date(b.observed_at).getTime() - new Date(a.observed_at).getTime();
        if (gap > 2.5 * interval) gaps.push({ from: a.observed_at, to: b.observed_at, seconds: Math.round(gap / 1000) });
        if (a.boot_id && b.boot_id && a.boot_id !== b.boot_id) restarts.push({ at: b.observed_at });
      }
      const last = k.rows[0]?.last_seen_at;
      return {
        minutes,
        status: k.rows[0]?.status,
        interval_sec: interval / 1000,
        heartbeats: r.rows.length,
        replayed: r.rows.filter((x) => x.delivery === "replayed").length,
        seconds_since_last_live: last ? Math.round((Date.now() - new Date(last).getTime()) / 1000) : null,
        gaps: gaps.slice(-10),
        agent_restarts: restarts.slice(-10),
      };
    }
    case "run_diagnostics": {
      const kioskId = needKiosk(ctx);
      if (ctx.diagnosticsRuns >= DIAGNOSTICS_PER_INVESTIGATION) throw new ToolError("Diagnostics already ran in this investigation; use its result.");
      ctx.diagnosticsRuns++;
      const { executionId } = await requestDiagnostics(kioskId, null, inc.id);
      const waitMs = Math.max(1, Number(process.env.STACKLENS_INVESTIGATOR_DIAG_WAIT_SEC ?? 30)) * 1000;
      const until = Date.now() + waitMs;
      while (Date.now() < until) {
        const r = await pool.query(
          `SELECT x.status, x.skip_reason, s.output->'diagnostics' AS d FROM recovery_executions x JOIN recovery_steps s ON s.execution_id = x.id WHERE x.id = $1`,
          [executionId],
        );
        const row = r.rows[0];
        if (row?.status === "collected" && row.d) {
          const d = row.d;
          return {
            collected_at: d.collected_at,
            app: d.app,
            system: d.system,
            printers: d.printers,
            payment: d.payment,
            agent: d.agent,
            last_log_lines: (d.log?.lines ?? []).slice(-15),
          };
        }
        if (row && ["failed", "skipped"].includes(row.status)) throw new ToolError(`Diagnostics didn't complete: ${row.skip_reason ?? row.status}`);
        await new Promise((res) => setTimeout(res, 1000));
      }
      throw new ToolError(`The kiosk didn't answer within ${Math.round(waitMs / 1000)} s (it may be offline).`);
    }
    case "search_app_errors": {
      const hours = clampInt(input.hours, 1, 168, 24);
      const text = String(input.text ?? "").slice(0, 100);
      const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const scope = ["kiosk", "store", "fleet"].includes(input.scope) ? input.scope : "kiosk";
      if (scope === "fleet") {
        const r = await pool.query(
          `SELECT COUNT(*)::int AS lines, COUNT(DISTINCT e.kiosk_id)::int AS kiosks, COUNT(DISTINCT k.store_id)::int AS stores
             FROM device_events e JOIN kiosks k ON k.id = e.kiosk_id
            WHERE e.type = 'app_error' AND e.observed_at > NOW() - make_interval(hours => $1) AND e.payload->>'line' ILIKE $2`,
          [hours, like],
        );
        return { scope, hours, text, ...r.rows[0] };
      }
      const where = scope === "kiosk" ? "e.kiosk_id = $3" : "k.store_id = $3";
      const id = scope === "kiosk" ? needKiosk(ctx) : needStore(ctx);
      const r = await pool.query(
        `SELECT e.observed_at, e.delivery, k.kiosk_number, e.payload->>'line' AS line
           FROM device_events e JOIN kiosks k ON k.id = e.kiosk_id
          WHERE e.type = 'app_error' AND e.observed_at > NOW() - make_interval(hours => $1) AND e.payload->>'line' ILIKE $2 AND ${where}
          ORDER BY e.observed_at DESC LIMIT 20`,
        [hours, like, id],
      );
      return { scope, hours, text, matches: r.rows.length, lines: r.rows };
    }
    case "store_status": {
      const storeId = needStore(ctx);
      const r = await pool.query(
        `SELECT k.kiosk_number, k.status, k.last_seen_at, k.app_version, k.lock_state,
                (SELECT COALESCE(json_agg(i.type), '[]') FROM incidents i WHERE i.kiosk_id = k.id AND i.resolved_at IS NULL) AS open_incidents
           FROM kiosks k WHERE k.store_id = $1 AND k.device_uid IS NOT NULL ORDER BY k.kiosk_number`,
        [storeId],
      );
      const hold = await pool.query(
        `SELECT id, type, hold_active FROM incidents WHERE store_id = $1 AND scope = 'store' AND resolved_at IS NULL`,
        [storeId],
      );
      return { kiosks: r.rows, store_incidents: hold.rows };
    }
    case "compare_versions": {
      const hours = clampInt(input.hours, 1, 168, 24);
      const r = await pool.query(
        `SELECT COALESCE(k.app_version, 'unknown') AS app_version, COUNT(DISTINCT i.kiosk_id)::int AS kiosks, COUNT(DISTINCT i.store_id)::int AS stores
           FROM incidents i JOIN kiosks k ON k.id = i.kiosk_id
          WHERE i.type = $1 AND i.scope = 'kiosk' AND NOT i.occurred_offline AND i.opened_at > NOW() - make_interval(hours => $2)
          GROUP BY 1 ORDER BY 2 DESC`,
        [inc.type, hours],
      );
      const fleet = await pool.query(
        `SELECT COALESCE(app_version, 'unknown') AS app_version, COUNT(*)::int AS kiosks FROM kiosks WHERE device_uid IS NOT NULL GROUP BY 1`,
      );
      return { incident_type: inc.type, hours, with_this_fault: r.rows, all_enrolled_kiosks_by_version: fleet.rows, note: "Versions are what kiosks report now." };
    }
    case "similar_incidents": {
      const r = await pool.query(
        `SELECT i.id, k.kiosk_number, s.store_number, i.opened_at, i.resolved_at, i.confirmed_cause, i.action_taken, i.outcome
           FROM incidents i LEFT JOIN kiosks k ON k.id = i.kiosk_id LEFT JOIN stores s ON s.id = i.store_id
          WHERE i.type = $1 AND i.outcome IS NOT NULL AND i.id <> $2 AND i.outcome_at > NOW() - INTERVAL '90 days'
          ORDER BY (i.kiosk_id IS NOT DISTINCT FROM $3) DESC, (i.store_id IS NOT DISTINCT FROM $4) DESC, i.outcome_at DESC LIMIT 5`,
        [inc.type, inc.id, inc.kiosk_id, inc.store_id],
      );
      return { incident_type: inc.type, resolved_with_outcome: r.rows };
    }
    case "get_runbook": {
      const r = await pool.query(`SELECT * FROM runbooks WHERE incident_type = $1 ORDER BY version DESC LIMIT 1`, [inc.type]);
      if (!r.rows[0]) throw new ToolError(`No approved runbook for ${inc.type}.`);
      const b = r.rows[0];
      return { title: b.title, version: b.version, summary: b.summary, confirm: b.confirm, next_check: b.next_check, who_acts: b.who_acts, steps: b.steps, escalate_when: b.escalate_when };
    }
    case "recovery_history": {
      const kioskId = needKiosk(ctx);
      const r = await pool.query(
        `SELECT x.kind, x.status, x.skip_reason, x.result, x.created_at, p.name AS playbook
           FROM recovery_executions x LEFT JOIN playbooks p ON p.id = x.playbook_id
          WHERE x.kiosk_id = $1 AND x.kind <> 'diagnostics' ORDER BY x.id DESC LIMIT 10`,
        [kioskId],
      );
      const k = await pool.query(
        `SELECT lock_state, breaker_open_at, breaker_reason, maintenance_until FROM kiosks WHERE id = $1`,
        [kioskId],
      );
      return { recent: r.rows, kiosk: k.rows[0] };
    }
    case "search_manual": {
      const query = String(input.query ?? "").trim().slice(0, 300);
      if (!query) throw new ToolError("Give a query: error codes, symptoms or the part.");
      const hits = await searchKnowledge(query, { deviceModel: String(input.device_model ?? "").slice(0, 20) || null, limit: 4 });
      if (!hits.length) {
        return { query, passages: [], note: (await hasActiveKnowledge()) ? "No manual passage matches." : "No manual has been imported yet." };
      }
      return {
        query,
        passages: hits.map((h) => ({
          ref: h.ref,
          manual: `${h.title} (version ${h.version}${h.version_label ? `, ${h.version_label}` : ""})`,
          section: h.section_path,
          text: h.text.length > 1300 ? `${h.text.slice(0, 1300)}…` : h.text,
        })),
      };
    }
    case "search_tickets": {
      const query = String(input.query ?? "").trim().slice(0, 300);
      const code = String(input.error_code ?? "").trim().toUpperCase().slice(0, 40);
      if (!query && !code) throw new ToolError("Give a query or an error code.");
      const hits = await searchKnowledge(query || code, {
        codes: code ? [code] : [], limit: 5, kinds: ["tickets"], confirmedOnly: input.include_unconfirmed !== true,
      });
      if (!hits.length) {
        return { query, tickets: [], note: (await hasActiveKnowledge("tickets")) ? "No past ticket matches." : "No service tickets have been imported yet." };
      }
      return {
        query,
        tickets: hits.map((h) => ({
          ticket: h.ref,
          title: h.heading,
          outcome: h.outcome,
          confirmed_fix: h.confirmed_fix,
          resolved: h.resolved_at ? new Date(h.resolved_at).toISOString().slice(0, 10) : null,
          text: h.text.length > 1100 ? `${h.text.slice(0, 1100)}…` : h.text,
        })),
      };
    }
    default:
      throw new ToolError(`Unknown tool ${name}. Only the listed read-only tools exist.`);
  }
}
