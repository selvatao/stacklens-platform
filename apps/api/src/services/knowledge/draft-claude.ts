import Anthropic from "@anthropic-ai/sdk";
import { claudeConfigured } from "../incidents/brief-claude.js";

/**
 * Claude for the close-out and runbook drafts (plan §6 phase 6c). Off unless STACKLENS_DRAFT_AI=on
 * and an API key is set. Claude gets only numbered, redacted evidence and answers in a fixed JSON
 * shape; drafts.ts drops anything that doesn't cite real evidence, and a person approves every
 * draft before it's used.
 */

export const DRAFT_MODEL = process.env.STACKLENS_DRAFT_MODEL || "claude-opus-5-5";
const TIMEOUT_MS = 90_000;

export function draftAiState(): { enabled: boolean; configured: boolean; model: string } {
  const configured = claudeConfigured();
  const on = /^(1|on|true|yes)$/i.test(process.env.STACKLENS_DRAFT_AI ?? "");
  return { enabled: on && configured, configured, model: DRAFT_MODEL };
}

let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 1 }));

export interface ClaudeJsonResult {
  model: string;
  data: any;
  usage: { input_tokens: number; output_tokens: number };
}

/** One structured-output request. Throws on any failure; the caller keeps the rules draft. */
export async function claudeJson(opts: { system: string; user: string; schema: object; effort?: "low" | "medium" | "high"; maxTokens?: number }): Promise<ClaudeJsonResult> {
  const request = {
    model: DRAFT_MODEL,
    max_tokens: opts.maxTokens ?? 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
    output_config: { effort: opts.effort ?? "medium", format: { type: "json_schema", schema: opts.schema } },
    messages: [{ role: "user", content: opts.user }],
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
  if (message.stop_reason === "refusal") throw new Error("Claude declined to write this draft");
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
  return { model: message.model || DRAFT_MODEL, data, usage: { input_tokens: message.usage.input_tokens, output_tokens: message.usage.output_tokens } };
}
