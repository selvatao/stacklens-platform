import { createHash } from "crypto";
import { parse } from "csv-parse/sync";
import { pool } from "../../database/db.js";
import { deviceModelsIn, errorCodesIn } from "./chunker.js";
import { KnowledgeError, cleanDocRef } from "./knowledge.js";
import { namePatterns, redactTicketText } from "./ticket-redact.js";
import { claudeTicketSummary, ticketAiState } from "./ticket-claude.js";

/**
 * Past service tickets as knowledge (plan §6 phase 6b).
 *
 * Tickets come from a CSV export of any ticket system or from a Jira search. Every text field is
 * redacted (ticket-redact.ts) before anything is stored or sent to a model; person fields (reporter,
 * assignee, caller…) are used only to find names to remove and are never stored. Each ticket keeps
 * its symptom, cause, fix and outcome; a ticket counts as a confirmed fix only when it was resolved
 * as fixed and says what fixed it. When a ticket has no cause or fix field, Claude can summarise the
 * redacted ticket (STACKLENS_TICKET_AI=on); otherwise the last comment stands in for the fix.
 */

export const MAX_TICKETS = 2000;
const FIELD_CHARS = 600;

export interface RawTicket {
  key: string;
  title: string;
  status?: string;
  resolution?: string;
  created?: string;
  resolved?: string;
  store?: string;
  kiosk?: string;
  component?: string;
  device?: string;
  appVersion?: string;
  firmware?: string;
  errorCode?: string;
  description?: string;
  comments?: string;
  cause?: string;
  fix?: string;
  /** Names and contact details from person fields: removed from the text, never stored. */
  people: string[];
}

type Field = Exclude<keyof RawTicket, "people">;

// Header names per field, compared after lower-casing and squashing spaces and punctuation.
const ALIASES: Record<Field, string[]> = {
  key: ["issue key", "key", "ticket", "ticket id", "ticket number", "ticket key", "number", "id", "incident", "incident number", "case number"],
  title: ["summary", "title", "subject", "short description"],
  status: ["status", "state"],
  resolution: ["resolution", "resolution code", "close code", "closure code"],
  created: ["created", "opened", "created at", "opened at", "date opened", "created date"],
  resolved: ["resolved", "closed", "resolution date", "resolved at", "closed at", "date closed", "resolved date"],
  store: ["store", "store number", "site", "location", "store id"],
  kiosk: ["kiosk", "kiosk number", "kiosk id", "device id", "asset", "asset tag"],
  component: ["component", "components", "component s", "category", "service", "area"],
  device: ["device", "device model", "model", "hardware", "configuration item", "ci"],
  appVersion: ["app version", "version", "software version", "affects version", "affects version s"],
  firmware: ["firmware", "firmware or driver", "driver", "firmware version"],
  errorCode: ["error code", "code", "error", "error codes"],
  description: ["description", "details", "problem", "problem description"],
  comments: ["comments", "comment", "work notes", "notes", "activity", "comment body"],
  cause: ["root cause", "cause", "rca", "cause code"],
  fix: ["fix", "fix applied", "resolution notes", "resolution details", "solution", "workaround", "close notes", "resolution description"],
};
// Columns about people: read to find names to remove, never stored.
const PEOPLE = ["reporter", "assignee", "creator", "caller", "opened by", "resolved by", "closed by", "assigned to", "requester",
  "contact", "contact name", "customer", "customer name", "customer email", "customer phone", "email", "phone", "watchers", "reported by"];

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export interface Mapping {
  fields: Partial<Record<Field, string>>;
  people: string[];
  ignored: string[];
}

export function mapColumns(headers: string[]): Mapping {
  const fields: Partial<Record<Field, string>> = {};
  const used = new Set<string>();
  for (const f of Object.keys(ALIASES) as Field[]) {
    for (const alias of ALIASES[f]) {
      const h = headers.find((x) => !used.has(x) && norm(x) === alias);
      if (h) {
        fields[f] = h;
        used.add(h);
        break;
      }
    }
  }
  const people = headers.filter((h) => !used.has(h) && PEOPLE.includes(norm(h)));
  people.forEach((h) => used.add(h));
  return { fields, people, ignored: headers.filter((h) => !used.has(h)) };
}

export function parseTicketCsv(buffer: Buffer): { tickets: RawTicket[]; mapping: Mapping } {
  const content = buffer.toString("utf8");
  const first = content.split(/\r?\n/, 1)[0] ?? "";
  const delimiter = [",", ";", "\t", "|"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  let rows: string[][];
  try {
    rows = parse(content, { bom: true, delimiter, relax_column_count: true, skip_empty_lines: true });
  } catch (err) {
    throw new KnowledgeError(400, `The CSV couldn't be read: ${(err as Error).message.slice(0, 160)}`);
  }
  if (rows.length < 2) throw new KnowledgeError(400, "The CSV has no tickets: it needs a header row and at least one ticket.");
  const headers = rows[0].map((h) => String(h).trim());
  const mapping = mapColumns(headers);
  if (!mapping.fields.key || !(mapping.fields.title || mapping.fields.description)) {
    throw new KnowledgeError(400, `Couldn't find the ticket number and summary columns. Columns found: ${headers.slice(0, 30).join(", ")}`);
  }
  if (rows.length - 1 > MAX_TICKETS) throw new KnowledgeError(413, `At most ${MAX_TICKETS} tickets per import; this file has ${rows.length - 1}.`);
  const idx = (h?: string) => (h ? headers.indexOf(h) : -1);
  const tickets = rows.slice(1).map((r) => {
    const get = (f: Field) => {
      const i = idx(mapping.fields[f]);
      return i >= 0 ? String(r[i] ?? "").trim() : "";
    };
    return {
      key: get("key"),
      title: get("title") || get("description").slice(0, 120),
      status: get("status"),
      resolution: get("resolution"),
      created: get("created"),
      resolved: get("resolved"),
      store: get("store"),
      kiosk: get("kiosk"),
      component: get("component"),
      device: get("device"),
      appVersion: get("appVersion"),
      firmware: get("firmware"),
      errorCode: get("errorCode"),
      description: get("description"),
      comments: get("comments"),
      cause: get("cause"),
      fix: get("fix"),
      people: mapping.people.map((h) => String(r[idx(h)] ?? "")).filter(Boolean),
    };
  }).filter((t) => t.key);
  return { tickets, mapping };
}

// ---------- normalising one ticket ----------

export type Outcome = "fixed" | "wont_fix" | "duplicate" | "cannot_reproduce" | "open" | "other";

export function outcomeOf(status = "", resolution = ""): Outcome {
  const s = status.toLowerCase();
  const r = resolution.toLowerCase().replace(/[’']/g, "");
  if (/\b(open|to do|todo|in progress|reopened|waiting|pending|new|on hold|triage)\b/.test(s) && !/closed|done|resolved/.test(s)) return "open";
  if (/duplicate/.test(r)) return "duplicate";
  if (/wont (fix|do)|will not (fix|do)|not a (bug|fault)|declined|rejected/.test(r)) return "wont_fix";
  if (/cannot reproduce|cant reproduce|could not reproduce|no fault found|works as (designed|intended)/.test(r)) return "cannot_reproduce";
  if (/^(fixed|done|resolved|complete|completed|solved|closed)$/.test(r.trim())) return "fixed";
  if (!r.trim() || /unresolved/.test(r)) return /closed|done|resolved/.test(s) && !/unresolved/.test(r) ? "fixed" : "open";
  return "other";
}

export interface TicketRecord {
  key: string;
  title: string;
  status: string | null;
  resolution: string | null;
  outcome: Outcome;
  confirmedFix: boolean;
  reopened: boolean;
  openedAt: Date | null;
  resolvedAt: Date | null;
  store: string | null;
  kiosk: string | null;
  component: string | null;
  device: string | null;
  appVersion: string | null;
  firmware: string | null;
  errorCodes: string[];
  deviceModels: string[];
  symptom: string;
  cause: string;
  fix: string;
  notes: string;
  summarySource: "columns" | "claude" | "comments";
  redactions: number;
}

const date = (v?: string) => {
  if (!v) return null;
  const d = new Date(v.includes("T") || /[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v.replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? null : d;
};
const clip = (s: string, n = FIELD_CHARS) => (s.length > n ? `${s.slice(0, n)}…` : s);
const blank = (s?: string) => (s && s.trim() ? s.trim() : null);

/** Redacts every field and works out the outcome. Person fields are dropped here. */
export function normaliseTicket(t: RawTicket): TicketRecord {
  const names = namePatterns(t.people);
  let redactions = 0;
  const r = (s?: string, n = FIELD_CHARS) => {
    const out = redactTicketText(s ?? "", names);
    redactions += out.count;
    return clip(out.text.replace(/\s+\n/g, "\n").trim(), n);
  };
  const title = r(t.title, 200) || t.key;
  const description = r(t.description);
  const comments = r(t.comments, 1200);
  const cause = r(t.cause);
  let fix = r(t.fix);
  let summarySource: TicketRecord["summarySource"] = "columns";
  const outcome = outcomeOf(t.status, t.resolution);
  if (!fix && comments && outcome === "fixed") {
    // No fix field: the last comment usually says what was done.
    const parts = comments.split(/\s*\|\s*|\n{2,}/).map((x) => x.trim()).filter(Boolean);
    fix = clip(parts[parts.length - 1] ?? "", 400);
    summarySource = "comments";
  }
  const all = [t.errorCode, t.title, t.description, t.comments, t.cause, t.fix].filter(Boolean).join("\n");
  const store = blank(t.store) ?? (all.match(/\bstore\s+#?(\d{3,6})\b/i)?.[1] ?? null);
  const keyPrefix = t.key.match(/^([A-Z][A-Z0-9]*-)\d/)?.[1] ?? null;
  const kiosk = blank(t.kiosk) ?? (all.match(/\bkiosk\s+([A-Z0-9]{2,8}-\d{1,3})\b/i)?.[1] ?? null);
  return {
    key: t.key.slice(0, 60),
    title,
    status: blank(t.status),
    resolution: blank(t.resolution),
    outcome,
    confirmedFix: outcome === "fixed" && !!(fix || cause),
    reopened: /\bre-?open(ed|s)?\b/i.test(`${t.comments ?? ""} ${t.description ?? ""}`),
    openedAt: date(t.created),
    resolvedAt: date(t.resolved),
    store: store ? r(store, 40) : null,
    kiosk: kiosk ? r(kiosk, 40) : null,
    component: blank(t.component) ? r(t.component, 80) : null,
    device: blank(t.device) ? r(t.device, 80) : null,
    appVersion: blank(t.appVersion) ? r(t.appVersion, 40) : null,
    firmware: blank(t.firmware) ? r(t.firmware, 80) : null,
    errorCodes: Array.from(new Set([...errorCodesIn(t.errorCode ?? ""), ...errorCodesIn(all)])).slice(0, 10),
    // Ticket keys (SR-1005) look like device models: leave out anything with the ticket key's prefix.
    deviceModels: deviceModelsIn(`${t.device ?? ""} ${t.firmware ?? ""} ${all}`).filter((m) => !keyPrefix || !m.startsWith(keyPrefix)).slice(0, 10),
    symptom: description,
    cause,
    fix,
    notes: comments,
    summarySource,
    redactions,
  };
}

const OUTCOME_TEXT: Record<Outcome, string> = {
  fixed: "fixed",
  wont_fix: "closed without a fix (won't fix)",
  duplicate: "closed as a duplicate",
  cannot_reproduce: "closed: couldn't reproduce",
  open: "still open",
  other: "closed",
};

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** The passage text the search and the AI see for a ticket. */
export function ticketText(t: TicketRecord): string {
  const where = [t.store && `store ${t.store}`, t.kiosk && `kiosk ${t.kiosk}`].filter(Boolean).join(", ");
  const what = [t.device, t.firmware, t.appVersion && `app ${t.appVersion}`].filter(Boolean).join(", ");
  return [
    `Outcome: ${OUTCOME_TEXT[t.outcome]}${t.status || t.resolution ? ` (${[t.status, t.resolution].filter(Boolean).join(", ")})` : ""}.` +
      `${t.openedAt ? ` Opened ${day(t.openedAt)}` : ""}${t.resolvedAt ? `, resolved ${day(t.resolvedAt)}` : ""}.${t.reopened ? " Reopened before it was closed." : ""}`,
    [where && `Where: ${where}.`, what && `Device: ${what}.`, t.errorCodes.length ? `Error codes: ${t.errorCodes.join(", ")}.` : ""].filter(Boolean).join(" "),
    t.symptom && `Symptom: ${t.symptom}`,
    t.cause && `Cause: ${t.cause}`,
    t.fix && `Fix: ${t.fix}`,
    t.notes && `Notes: ${t.notes}`,
  ].filter(Boolean).join("\n");
}

// ---------- import ----------

export interface TicketImportInput {
  tickets: RawTicket[];
  docRef: string;
  title: string;
  fileName: string | null;
  fileType: "csv" | "jira";
  sha256: string;
  userId?: number | null;
  details?: Record<string, unknown>;
}

export async function importTickets(input: TicketImportInput) {
  if (!input.tickets.length) throw new KnowledgeError(400, "No tickets to import.");
  const docRef = cleanDocRef(input.docRef);
  if (!docRef) throw new KnowledgeError(400, "Short name: 1 to 16 letters, digits or dashes, for example SR.");

  // Redact and normalise every ticket before anything is stored or sent to a model.
  const seen = new Set<string>();
  const records = input.tickets.map(normaliseTicket).filter((t) => (seen.has(t.key) ? false : (seen.add(t.key), true)));

  // Tickets without a cause or fix field: Claude summarises the redacted ticket, if it's switched on.
  const ai = ticketAiState();
  let aiDone = 0;
  let aiFailed = 0;
  if (ai.enabled) {
    const todo = records.filter((t) => t.outcome !== "open" && (!t.cause || t.summarySource === "comments")).slice(0, ai.max);
    for (let i = 0; i < todo.length; i += 4) {
      await Promise.all(todo.slice(i, i + 4).map(async (t) => {
        try {
          const s = await claudeTicketSummary(`${t.key}: ${t.title}\n${ticketText(t)}`);
          const red = (x: string) => {
            const o = redactTicketText(x);
            t.redactions += o.count;
            return clip(o.text.trim());
          };
          if (s.symptom) t.symptom = red(s.symptom);
          t.cause = red(s.cause);
          t.fix = red(s.fix);
          t.summarySource = "claude";
          t.confirmedFix = t.outcome === "fixed" && s.fix_worked !== "no" && !!(t.fix || t.cause);
          aiDone++;
        } catch (err) {
          aiFailed++;
          if (aiFailed <= 3) console.warn(`⚠️ [Knowledge] Ticket summary failed for ${t.key}: ${(err as Error).message}`);
        }
      }));
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('knowledge:' || $1))", [docRef]);
    const same = await client.query(`SELECT version FROM knowledge_sources WHERE doc_ref = $1 AND active AND sha256 = $2`, [docRef, input.sha256]);
    if (same.rows[0]) throw new KnowledgeError(409, `These tickets are already imported as ${docRef} version ${same.rows[0].version}.`);
    const kind = await client.query(`SELECT kind FROM knowledge_sources WHERE doc_ref = $1 LIMIT 1`, [docRef]);
    if (kind.rows[0] && kind.rows[0].kind !== "tickets") throw new KnowledgeError(409, `${docRef} is the short name of a manual; choose another for tickets.`);
    const v = await client.query(`SELECT COALESCE(MAX(version), 0) + 1 AS v FROM knowledge_sources WHERE doc_ref = $1`, [docRef]);
    const replaced = await client.query(
      `UPDATE knowledge_sources SET active = FALSE, deactivated_at = NOW() WHERE doc_ref = $1 AND active RETURNING id, version`,
      [docRef],
    );
    const counts = {
      tickets: records.length,
      confirmed_fixes: records.filter((t) => t.confirmedFix).length,
      redactions: records.reduce((n, t) => n + t.redactions, 0),
      summarised_by_claude: aiDone,
      summary_failures: aiFailed,
    };
    const models = Array.from(new Set(records.flatMap((t) => t.deviceModels))).slice(0, 20);
    const s = await client.query(
      `INSERT INTO knowledge_sources (kind, doc_ref, title, version, file_name, file_type, sha256, device_models, trust, passage_count, raw_text, uploaded_by, details)
       VALUES ('tickets', $1, $2, $3, $4, $5, $6, $7, 'ticket', $8, '', $9, $10) RETURNING id`,
      [docRef, input.title.slice(0, 200), v.rows[0].v, input.fileName, input.fileType, input.sha256, models, records.length, input.userId ?? null,
        { ...input.details, ...counts }],
    );
    const sourceId = s.rows[0].id;
    for (let i = 0; i < records.length; i++) {
      const t = records[i];
      const text = ticketText(t);
      const c = await client.query(
        `INSERT INTO knowledge_chunks (source_id, seq, section_num, heading, section_path, text, search_text, error_codes, device_models, words)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [sourceId, i + 1, t.key, t.title, t.component ?? "Ticket", text, `${t.title}\n${t.component ?? ""}\n${text}`, t.errorCodes, t.deviceModels,
          (text.match(/\S+/g) ?? []).length],
      );
      await client.query(
        `INSERT INTO ticket_records (source_id, chunk_id, ticket_key, title, status, resolution, outcome, confirmed_fix, reopened, opened_at, resolved_at,
                                     store_number, kiosk_number, component, device, app_version, firmware, error_codes, symptom, cause, fix, notes,
                                     summary_source, redactions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
        [sourceId, c.rows[0].id, t.key, t.title, t.status, t.resolution, t.outcome, t.confirmedFix, t.reopened, t.openedAt, t.resolvedAt,
          t.store, t.kiosk, t.component, t.device, t.appVersion, t.firmware, t.errorCodes, t.symptom || null, t.cause || null, t.fix || null,
          t.notes || null, t.summarySource, t.redactions],
      );
    }
    await client.query("COMMIT");
    return { id: sourceId, doc_ref: docRef, title: input.title, version: v.rows[0].v, replaced: replaced.rows, ...counts };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function importTicketCsv(buffer: Buffer, fileName: string, opts: { docRef?: string | null; title?: string | null; userId?: number | null }) {
  const { tickets, mapping } = parseTicketCsv(buffer);
  const base = fileName.replace(/\.[^.]+$/, "");
  return importTickets({
    tickets,
    docRef: opts.docRef || base.split(/[^A-Za-z0-9]+/).find(Boolean)?.toUpperCase().slice(0, 16) || "TICKETS",
    title: opts.title?.trim() || `Service tickets (${fileName})`,
    fileName,
    fileType: "csv",
    sha256: createHash("sha256").update(buffer).digest("hex"),
    userId: opts.userId,
    details: { columns: mapping.fields, person_columns_dropped: mapping.people, ignored_columns: mapping.ignored },
  });
}

// ---------- Jira ----------

/** Plain text from Jira's document format. Mentions become [name]; their names go to the redaction list. */
export function adfText(node: any, people: string[]): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map((n) => adfText(n, people)).join("");
  switch (node.type) {
    case "text":
      return node.text ?? "";
    case "mention":
      if (node.attrs?.text) people.push(String(node.attrs.text).replace(/^@/, ""));
      return "[name]";
    case "hardBreak":
      return "\n";
    case "paragraph":
    case "heading":
    case "codeBlock":
    case "blockquote":
      return `${adfText(node.content, people)}\n`;
    case "listItem":
      return `- ${adfText(node.content, people).trim()}\n`;
    default:
      return adfText(node.content, people);
  }
}

export function jiraIssueToTicket(issue: any): RawTicket {
  const f = issue?.fields ?? {};
  const people: string[] = [];
  for (const p of [f.reporter, f.assignee, f.creator]) {
    if (p?.displayName) people.push(p.displayName);
    if (p?.emailAddress) people.push(p.emailAddress);
  }
  const comments = (f.comment?.comments ?? []).map((c: any) => {
    if (c.author?.displayName) people.push(c.author.displayName);
    return adfText(c.body, people).trim();
  }).filter(Boolean);
  return {
    key: String(issue?.key ?? ""),
    title: String(f.summary ?? ""),
    status: f.status?.name ?? "",
    resolution: f.resolution?.name ?? "",
    created: f.created ?? "",
    resolved: f.resolutiondate ?? "",
    component: (f.components ?? []).map((c: any) => c.name).join(", "),
    description: typeof f.description === "string" ? f.description : adfText(f.description, people).trim(),
    comments: comments.join(" | "),
    people,
  };
}

/** Imports resolved Jira issues. The sha covers the issue keys and update times, so an unchanged search is a duplicate. */
export async function importTicketJira(opts: { userId?: number | null; jql?: string | null; docRef?: string | null; title?: string | null; max?: number }) {
  const { jiraService } = await import("../jira-integration.js");
  let found;
  try {
    found = await jiraService.searchResolvedIssues({ userId: opts.userId ?? undefined, jql: opts.jql ?? undefined, max: opts.max ?? 500 });
  } catch (err: any) {
    const status = err?.response?.status;
    if (/not configured/i.test(String(err?.message))) throw new KnowledgeError(400, "Jira isn't set up: add the JIRA_* settings or your own Jira settings first.");
    throw new KnowledgeError(502, `Jira search failed${status ? ` (HTTP ${status})` : ""}: ${String(err?.response?.data?.errorMessages?.[0] ?? err?.message ?? err).slice(0, 160)}`);
  }
  const tickets = found.issues.map(jiraIssueToTicket).filter((t) => t.key);
  const sha = createHash("sha256").update(found.issues.map((i: any) => `${i.key}@${i.fields?.updated ?? i.fields?.resolutiondate ?? ""}`).join("\n")).digest("hex");
  return importTickets({
    tickets,
    docRef: opts.docRef || found.projectKey || "JIRA",
    title: opts.title?.trim() || `Jira tickets (${found.projectKey})`,
    fileName: null,
    fileType: "jira",
    sha256: sha,
    userId: opts.userId,
    details: { jql: found.jql, truncated: found.truncated },
  });
}
