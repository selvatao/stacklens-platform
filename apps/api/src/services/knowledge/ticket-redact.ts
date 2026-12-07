import { redactText } from "../redact.js";

/**
 * Redaction for service tickets (plan §6 phase 6b). Tickets carry what manuals don't: customer and
 * staff names, phone numbers, email addresses, sometimes a card number read out on the phone. All of
 * it is removed before a ticket is stored or sent to any model, so nothing here relies on a model.
 *
 * Layers, in order:
 *  1. the people the ticket system names (reporter, assignee, comment authors, @mentions): their
 *     full names and each part of them are removed wherever they appear in the text;
 *  2. a name after a role word ("Customer Jordan Lee", "store manager Priya Raman",
 *     "Technician Sam Okafor:", "reported by …");
 *  3. phone numbers in local forms the shared rules don't catch (555-0142, (555) 010-7788,
 *     555.010.7788);
 *  4. the shared rules in redact.ts: card numbers and track data, email addresses, international
 *     phone numbers, secrets.
 */

const ROLE =
  "customer|caller|client|guest|cardholder|manager|store manager|shift manager|supervisor|technician|tech|engineer|" +
  "agent|cashier|staff member|employee|contact|reported by|raised by|called by|spoke to|spoke with|talked to|" +
  "assigned to|name is|named|mr|mrs|ms|miss|dr";
const NAME_WORD = "[A-Z][a-z'’\\-]+";
// Role words match in either case at their first letter ("Customer", "customer"); the name itself
// must be capitalised, so "Tech: terminal took…" isn't read as a name.
const ROLE_ANY_CASE = ROLE.split("|")
  .map((r) => r.split(" ").map((w) => `[${w[0].toUpperCase()}${w[0]}]${w.slice(1)}`).join("\\s+"))
  .join("|");
const ROLE_NAME_RE = new RegExp(`\\b(${ROLE_ANY_CASE})(\\.?\\s*[:,-]?\\s+)(${NAME_WORD}(?:\\s+${NAME_WORD}){0,2})`, "g");
// Words that follow a role word but aren't names.
const NOT_NAMES = new Set([
  "The", "This", "That", "These", "Those", "It", "He", "She", "They", "We", "I", "A", "An", "On", "At", "In", "To", "For",
  "And", "But", "Or", "Not", "No", "Yes", "Said", "Says", "Reports", "Reported", "Called", "Replaced", "Restarted", "Cleaned",
  "Checked", "Confirmed", "Updated", "Says", "Asked", "Was", "Is", "Has", "Had", "Did", "Will", "Can", "Could", "Should",
  "Store", "Kiosk", "Terminal", "Printer", "Payment", "Team", "Desk", "Support", "Service", "Site", "Team's",
]);

const PHONE_RULES: Array<[RegExp, string]> = [
  [/\(\d{3}\)\s*\d{3}[ .-]?\d{4}\b/g, "[phone]"],
  [/\b\d{3}[ .-]\d{3}[ .-]\d{4}\b/g, "[phone]"],
  [/\b\d{3}-\d{4}\b/g, "[phone]"],
  [/\b0\d{2,4}[ -]\d{3,4}[ -]?\d{3,4}\b/g, "[phone]"],
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The name strings to remove for these people: each full name and each part of three letters or more. */
export function namePatterns(people: Array<string | null | undefined>): RegExp[] {
  const parts = new Set<string>();
  for (const p of people) {
    const name = String(p ?? "").replace(/<[^>]*>|\([^)]*\)|\S+@\S+/g, " ").trim();
    if (!name || name.length > 80) continue;
    parts.add(name);
    for (const w of name.split(/[\s,]+/)) if (w.length >= 3 && /^[A-Za-zÀ-ÿ'’-]+$/.test(w)) parts.add(w);
  }
  // Longest first, so a full name is replaced before its parts.
  return Array.from(parts)
    .sort((a, b) => b.length - a.length)
    .map((n) => new RegExp(`(?<![A-Za-z])${escapeRe(n)}(?![A-Za-z])`, "g"));
}

export interface Redacted {
  text: string;
  count: number;
}

export function redactTicketText(text: string, names: RegExp[] = []): Redacted {
  let count = 0;
  let out = String(text ?? "");
  const sub = (re: RegExp, by: string | ((...a: string[]) => string)) => {
    out = out.replace(re, (...m: any[]) => {
      const r = typeof by === "string" ? by : (by as any)(...m);
      if (r !== m[0]) count++;
      return r;
    });
  };
  for (const re of names) sub(re, "[name]");
  sub(ROLE_NAME_RE, (whole: string, role: string, gap: string, name: string) => {
    const words = name.split(/\s+/);
    const keep: string[] = [];
    for (const w of words) {
      if (NOT_NAMES.has(w)) break;
      keep.push(w);
    }
    if (!keep.length) return whole;
    const rest = name.slice(keep.join(" ").length);
    return `${role}${gap}[name]${rest}`;
  });
  sub(/\[name\](\s+\[name\])+/g, "[name]");
  for (const [re, by] of PHONE_RULES) sub(re, by);
  const shared = redactText(out);
  if (shared !== out) {
    count += (shared.match(/\[(card|email|phone|redacted)\]/g) ?? []).length - (out.match(/\[(card|email|phone|redacted)\]/g) ?? []).length;
    out = shared;
  }
  return { text: out, count };
}

/** True if the text still holds something that looks like contact or card data. Used as a final check. */
export function looksPersonal(text: string): boolean {
  const t = String(text ?? "");
  return redactTicketText(t).text !== t;
}
