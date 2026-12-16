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
  try {
    const res = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: s.from, to: s.to, subject: email.subject, text: email.text, html: email.html }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      // The body explains the refusal (bad key, unverified sender); it holds no secrets.
      const reason = (await res.text().catch(() => "")).slice(0, 300);
      console.warn(`[email] Alert email not sent: HTTP ${res.status} ${reason}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[email] Alert email not sent: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
