/**
 * Alert emails, sent through Resend's HTTP API (https://resend.com), so no SMTP port is needed:
 * many hosts block outbound SMTP.
 *
 * Settings (environment only; with no key or no recipient nothing is sent):
 *   RESEND_API_KEY     the API key
 *   ALERT_EMAIL_TO     who gets alerts, comma-separated
 *   ALERT_EMAIL_FROM   sender; default "StackLens <onboarding@resend.dev>", which Resend only delivers to
 *                      the address that owns the Resend account. Verify a domain in Resend to send elsewhere.
 *   ALERT_EMAIL=off    turns alert emails off
 */

export interface AlertEmail {
  subject: string;
  text: string;
  html: string;
}

const RESEND_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 10_000;

export function emailSettings() {
  return {
    enabled: !/^(off|false|0|no)$/i.test(process.env.ALERT_EMAIL ?? ""),
    apiKey: process.env.RESEND_API_KEY || "",
    to: (process.env.ALERT_EMAIL_TO || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    from: process.env.ALERT_EMAIL_FROM || "StackLens <onboarding@resend.dev>",
  };
}

export function emailConfigured(): boolean {
  const s = emailSettings();
  return s.enabled && !!s.apiKey && s.to.length > 0;
}

/** Escapes text for HTML. */
export function html(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

let warnedNotConfigured = false;

export interface SendResult {
  ok: boolean;
  /** Why it was not sent, in words an admin can act on. Holds no secrets. */
  reason?: string;
}

/** Hides most of an address, for showing who gets alerts: "selva@gmail.com" → "s•••@gmail.com". */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf("@");
  if (at < 1) return "•••";
  return `${address[0]}•••${address.slice(at)}`;
}

/** What an admin needs to see about email alerts, with addresses masked and no key. */
export function emailStatus() {
  const s = emailSettings();
  return {
    enabled: s.enabled,
    hasKey: !!s.apiKey,
    recipients: s.to.map(maskAddress),
    from: s.from,
    configured: s.enabled && !!s.apiKey && s.to.length > 0,
  };
}

function explainRefusal(status: number, body: string): string {
  let message = body;
  try {
    message = JSON.parse(body)?.message || body;
  } catch {
    /* not JSON */
  }
  message = String(message).slice(0, 300);
  if (status === 401 || status === 403) {
    if (/testing emails|own email address|verify a domain/i.test(message)) {
      return `Resend refused the recipient: ${message} With the default sender, ALERT_EMAIL_TO must be the address you signed up to Resend with.`;
    }
    return `Resend refused the key (HTTP ${status}): ${message} Check RESEND_API_KEY.`;
  }
  return `Resend refused the email (HTTP ${status}): ${message}`;
}

async function deliver(email: AlertEmail): Promise<SendResult> {
  const s = emailSettings();
  if (!s.enabled) return { ok: false, reason: "Email alerts are turned off (ALERT_EMAIL=off)." };
  if (!s.apiKey) return { ok: false, reason: "RESEND_API_KEY is not set on the server." };
  if (s.to.length === 0) return { ok: false, reason: "ALERT_EMAIL_TO is not set on the server." };
  try {
    const res = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: s.from, to: s.to, subject: email.subject, text: email.text, html: email.html }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // The body explains a refusal (bad key, unverified sender); it holds no secrets.
    if (!res.ok) return { ok: false, reason: explainRefusal(res.status, await res.text().catch(() => "")) };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `Could not reach Resend: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Sends one alert email. Returns false when email is not set up or sending failed; never throws. */
export async function sendAlertEmail(email: AlertEmail): Promise<boolean> {
  const s = emailSettings();
  if (!s.enabled) return false;
  if (!s.apiKey || s.to.length === 0) {
    if (!warnedNotConfigured) console.log("[email] RESEND_API_KEY or ALERT_EMAIL_TO is not set; alert emails are not sent");
    warnedNotConfigured = true;
    return false;
  }
  warnedNotConfigured = false;
  const result = await deliver(email);
  if (!result.ok) console.warn(`[email] Alert email not sent: ${result.reason}`);
  return result.ok;
}

/** Sends a sample alert so an admin can check the settings; says why when it fails. Never throws. */
export async function sendTestEmail(sentBy?: string): Promise<SendResult> {
  const base = (process.env.STACKLENS_URL || "").replace(/\/$/, "");
  const when = new Date().toUTCString();
  const lines = [
    "This is a test from StackLens. Email alerts are working.",
    "",
    "You will get an email like this when an incident starts, grows, goes quiet or is resolved,",
    "and when an auto-heal action does not fix the problem.",
    "",
    `Sent: ${when}${sentBy ? ` by ${sentBy}` : ""}`,
    ...(base ? [`StackLens: ${base}`] : []),
  ];
  const result = await deliver({
    subject: "[StackLens] Test alert: email alerts are working",
    text: lines.join("\n"),
    html:
      `<p><strong>This is a test from StackLens. Email alerts are working.</strong></p>` +
      `<p>You will get an email like this when an incident starts, grows, goes quiet or is resolved, ` +
      `and when an auto-heal action does not fix the problem.</p>` +
      `<p style="color:#666">Sent: ${html(when)}${sentBy ? ` by ${html(sentBy)}` : ""}</p>` +
      (base ? `<p><a href="${html(base)}">Open StackLens</a></p>` : ""),
  });
  if (!result.ok) console.warn(`[email] Test email not sent: ${result.reason}`);
  return result;
}
