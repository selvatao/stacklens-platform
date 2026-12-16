/** Helpers for showing a saved AI suggestion; shared by the AI suggestion and Analysis Details windows. */

export interface SavedSuggestion {
  rootCause?: string;
  confidence?: number;
  provider?: string;
  confidenceReasons?: string[];
  warnings?: { command: string; risk: string }[];
  context?: {
    source?: string;
    sourceKind?: string;
    service?: string;
    occurrences?: number;
    nearbyLines?: number;
    runbooks?: string[];
    pastFixes?: number;
  };
  auto?: boolean;
  generatedAt?: string;
}

/** A saved "analysis unavailable" placeholder is not an answer: show the Generate button instead. */
export function usableSuggestion<T extends SavedSuggestion>(s: T | null | undefined): T | undefined {
  if (!s) return undefined;
  if (s.provider === "fallback") return undefined;
  if (!s.confidence && /^Analysis unavailable/i.test(s.rootCause || "")) return undefined;
  return s;
}

/** "Based on: AWS CloudWatch Logs · checkout-app · 176 times · 15 earlier log lines" */
export function contextSummary(ctx: SavedSuggestion["context"]): string[] {
  if (!ctx) return [];
  const parts: string[] = [];
  if (ctx.sourceKind) parts.push(ctx.sourceKind);
  if (ctx.service) parts.push(`service ${ctx.service}`);
  if (ctx.occurrences && ctx.occurrences > 1) parts.push(`${ctx.occurrences} occurrences`);
  if (ctx.nearbyLines) parts.push(`${ctx.nearbyLines} earlier log line${ctx.nearbyLines === 1 ? "" : "s"}`);
  if (ctx.pastFixes) parts.push(`${ctx.pastFixes} past fix${ctx.pastFixes === 1 ? "" : "es"}`);
  if (ctx.runbooks?.length) parts.push(`auto-heal runbook “${ctx.runbooks.join("”, “")}”`);
  return parts;
}
