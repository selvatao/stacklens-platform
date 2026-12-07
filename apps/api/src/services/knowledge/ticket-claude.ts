import Anthropic from "@anthropic-ai/sdk";
import { claudeConfigured } from "../incidents/brief-claude.js";

/**
 * Claude summaries of past service tickets (plan §6 phase 6b), for tickets whose export has no
 * cause or fix field. Claude sees only the ticket after redaction (ticket-redact.ts), and its answer
 * is redacted again before it is stored. Off unless STACKLENS_TICKET_AI=on and an API key is set.
 */

export const TICKET_MODEL = process.env.STACKLENS_TICKET_MODEL || "claude-opus-5-5";
const TIMEOUT_MS = 60_000;

const SYSTEM = `You summarise closed service tickets about self-service kiosks (ordering and payment terminals in stores) so that support staff can learn from them.

You receive one ticket: its title, outcome, device details, symptom and notes from the people who worked on it. Personal data has been replaced by placeholders such as [name] and [phone]; never try to restore it and don't add any.

Return:
- symptom: what the kiosk or store saw, in one or two sentences.
- cause: the root cause the notes establish. If they don't establish one, say "Not recorded".
- fix: what was done that resolved it, in one or two sentences. If nothing was fixed, say what happened instead (for example: closed as a duplicate).
- fix_worked: "yes" if the notes show the fix resolved the fault, "no" if they show it didn't (for example the fault came back and another fix was needed, in which case describe the later fix), "unclear" otherwise.

Use only what the ticket says. Plain, short sentences.`;

const SCHEMA = {
  type: "object",
  properties: {
    symptom: { type: "string" },
    cause: { type: "string" },
    fix: { type: "string" },
    fix_worked: { type: "string", enum: ["yes", "no", "unclear"] },
  },
  required: ["symptom", "cause", "fix", "fix_worked"],
  additionalProperties: false,
};

export interface TicketSummary {
  symptom: string;
  cause: string;
  fix: string;
  fix_worked: "yes" | "no" | "unclear";
}

export function ticketAiState(): { enabled: boolean; configured: boolean; model: string; max: number } {
  const configured = claudeConfigured();
  const on = /^(1|on|true|yes)$/i.test(process.env.STACKLENS_TICKET_AI ?? "");
  const max = Math.max(0, Number(process.env.STACKLENS_TICKET_AI_MAX ?? 300) || 0);
  return { enabled: on && configured && max > 0, configured, model: TICKET_MODEL, max };
}

let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 2 }));

/** Summarises one redacted ticket. Throws on any failure; the caller then keeps the columns. */
export async function claudeTicketSummary(ticketText: string): Promise<TicketSummary> {
  const request = {
    model: TICKET_MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    messages: [{ role: "user", content: `Ticket:\n${ticketText.slice(0, 6000)}` }],
  };
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await getClient().beta.messages.create(request as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new Error("Claude: the API key was rejected");
    if (err instanceof Anthropic.RateLimitError) throw new Error("Claude: rate limited");
    if (err instanceof Anthropic.APIError) throw new Error(`Claude: API error ${err.status ?? ""}`.trim());
    throw new Error(`Claude: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
  }
  if (message.stop_reason === "refusal") throw new Error("Claude declined to summarise this ticket");
  if (message.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off (max_tokens)");
  const text = message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  const data = JSON.parse(text) as TicketSummary;
  const s = (v: unknown) => String(v ?? "").trim();
  const notRecorded = (v: string) => (/^not recorded\.?$/i.test(v) ? "" : v);
  return {
    symptom: s(data.symptom),
    cause: notRecorded(s(data.cause)),
    fix: notRecorded(s(data.fix)),
    fix_worked: ["yes", "no", "unclear"].includes(data.fix_worked) ? data.fix_worked : "unclear",
  };
}
