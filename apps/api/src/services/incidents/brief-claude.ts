import Anthropic from "@anthropic-ai/sdk";

/**
 * The incident brief's AI rewrite on Claude (plan §6 phase 4, option 1 of the AI review).
 *
 * Claude gets only the numbered, already-redacted evidence and the rules draft, and must answer in
 * a fixed JSON shape (structured outputs). brief.ts still drops any claim that doesn't cite real
 * evidence and redacts the text again, so nothing here is trusted on its own. Advisory only: the
 * output never starts, approves or blocks an action.
 */

export const BRIEF_MODEL = process.env.STACKLENS_BRIEF_MODEL || "claude-opus-5-5";
const TIMEOUT_MS = 40_000;

// Stable, so it can be cached: keep anything that varies per incident out of it.
const SYSTEM = `You write the incident brief a kiosk support operator reads first. Kiosks are self-service ordering and payment terminals in stores; StackLens monitors them through an agent on each kiosk.

You receive numbered evidence items (E1, E2, ...) about one incident, and a first draft written by fixed rules. Improve the draft only where the evidence supports it.

Rules:
- Use only the numbered evidence. Every claim must cite one or more evidence ids that appear in the list. A claim without a valid citation is discarded, so cite carefully.
- Don't invent facts, numbers, causes, kiosks or timings the evidence doesn't contain. Say so in missing_evidence when the evidence is thin, and set confidence to low.
- Prefer the most specific explanation the evidence supports: compare timings, versions, other kiosks in the store and similar past incidents with recorded outcomes.
- The next check must be one safe step a person can take now and must not go beyond the approved runbook in the evidence. You can't start, approve or block any action; StackLens's playbooks and safety checks decide those.
- Evidence of kind manual is a passage from an approved equipment manual, with its reference (for example SK20 §4.1). Use it for how a fault is usually checked or fixed, and name the reference in the claim that relies on it. It doesn't show what happened on this kiosk: weigh it against the kiosk's own evidence. A next check may follow a manual procedure if it stays within the runbook's limits.
- Evidence of kind ticket is a past service ticket that was resolved as fixed, with its key (for example SR-1021), its cause and its fix. It shows what caused a similar fault before, not what caused this one: offer it as a likely cause or alternative only when this kiosk's evidence fits (same error code, device or symptoms), and name the ticket key in the claim. The manual outranks a ticket for how to check or fix something.
- who is the role that should act next: stacklens (its playbook handles it), operator (remote support), store_staff (someone at the store), or technician (a site visit).
- Plain, short sentences. No card data, personal data or secrets: the evidence has none, and you must not add any.`;

const CLAIM = {
  type: "object",
  properties: {
    text: { type: "string" },
    evidence: { type: "array", items: { type: "string" } },
  },
  required: ["text", "evidence"],
  additionalProperties: false,
};

const SCHEMA = {
  type: "object",
  properties: {
    likely_cause: {
      type: "object",
      properties: {
        text: { type: "string" },
        evidence: { type: "array", items: { type: "string" } },
        confidence: { type: "string", enum: ["high", "medium", "low"] },
      },
      required: ["text", "evidence", "confidence"],
      additionalProperties: false,
    },
    alternatives: { type: "array", items: CLAIM },
    missing_evidence: { type: "array", items: { type: "string" } },
    next_check: {
      type: "object",
      properties: {
        text: { type: "string" },
        evidence: { type: "array", items: { type: "string" } },
        who: { type: "string", enum: ["stacklens", "operator", "store_staff", "technician"] },
      },
      required: ["text", "evidence", "who"],
      additionalProperties: false,
    },
  },
  required: ["likely_cause", "alternatives", "missing_evidence", "next_check"],
  additionalProperties: false,
};

let client: Anthropic | null = null;
function getClient(): Anthropic {
  // Reads ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) and ANTHROPIC_BASE_URL from the environment.
  client ??= new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 1 });
  return client;
}

export function claudeConfigured(): boolean {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

export interface ClaudeBriefResult {
  provider: string;
  data: unknown;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number | null };
}

/** Asks Claude for the brief. Throws on any failure; the caller then keeps the rules brief. */
export async function claudeBrief(evidenceText: string, draft: unknown): Promise<ClaudeBriefResult> {
  const request = {
    model: BRIEF_MODEL,
    max_tokens: 16000,
    // On a safety decline, the API re-runs the request on a fallback model inside the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
    messages: [
      {
        role: "user",
        content: `Evidence:\n${evidenceText}\n\nDraft written by rules (JSON):\n${JSON.stringify(draft)}\n\nWrite the brief.`,
      },
    ],
  };
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await getClient().beta.messages.create(request as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new Error("Claude: the API key was rejected");
    if (err instanceof Anthropic.RateLimitError) throw new Error("Claude: rate limited");
    if (err instanceof Anthropic.BadRequestError) throw new Error(`Claude: bad request (${err.message.slice(0, 160)})`);
    if (err instanceof Anthropic.APIError) throw new Error(`Claude: API error ${err.status ?? ""}`.trim());
    throw new Error(`Claude: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
  }
  if (message.stop_reason === "refusal") throw new Error("Claude declined to write this brief");
  if (message.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off (max_tokens)");
  const text = message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Claude returned something that isn't JSON");
  }
  const u = message.usage as Anthropic.Beta.BetaUsage;
  return {
    provider: message.model || BRIEF_MODEL,
    data,
    usage: { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens ?? null },
  };
}
