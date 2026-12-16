/**
 * Checks applied to every AI suggestion before it is shown:
 *  - findRiskyCommands: commands in the steps or code that can delete data or take a service down, so the UI
 *    can warn next to them. The AI is told to avoid these, but it does not always listen.
 *  - scoreConfidence: a confidence based on what the answer was built from, instead of the number the AI
 *    reports about itself (which was 0.99 even for generic answers).
 */

export interface RiskyCommand {
  /** The text that matched, trimmed to a readable length. */
  command: string;
  /** What it can do, in plain words. */
  risk: string;
}

const RISKY: { pattern: RegExp; risk: string }[] = [
  { pattern: /docker\s+(system|volume)\s+prune[^\n`]*--volumes|docker\s+system\s+prune[^\n`]*-a[^\n`]*--volumes/i, risk: "Deletes all unused Docker volumes, which can hold databases and other data that cannot be recovered" },
  { pattern: /docker\s+volume\s+(rm|prune)\b[^\n`]*/i, risk: "Deletes Docker volumes and the data in them" },
  { pattern: /docker\s+system\s+prune\b[^\n`]*/i, risk: "Removes all stopped containers, unused networks and images; anything not running is gone" },
  { pattern: /\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\s+[^\n`]*/i, risk: "Deletes files and folders permanently, with no confirmation" },
  { pattern: /\b(drop\s+(table|database|schema)|truncate\s+table)\b[^\n`;]*/i, risk: "Permanently deletes database tables or data" },
  { pattern: /\bdelete\s+from\s+\w+\s*(;|$|`)/im, risk: "Deletes every row of the table (no WHERE clause)" },
  { pattern: /\bkubectl\s+delete\b[^\n`]*/i, risk: "Deletes Kubernetes resources" },
  { pattern: /\bterraform\s+destroy\b[^\n`]*/i, risk: "Destroys the infrastructure Terraform manages" },
  { pattern: /\baws\s+s3\s+(rm|rb)\b[^\n`]*/i, risk: "Deletes S3 objects or buckets" },
  { pattern: /\baws\s+[a-z0-9-]+\s+delete-[a-z0-9-]+\b[^\n`]*/i, risk: "Deletes an AWS resource" },
  { pattern: /\bgit\s+(push\s+[^\n`]*(--force|-f)\b|reset\s+--hard)[^\n`]*/i, risk: "Overwrites git history or throws away local changes" },
  { pattern: /\bkill\s+-9\b[^\n`]*|\bkillall\b[^\n`]*|\bpkill\b[^\n`]*/i, risk: "Stops processes immediately, without letting them finish or save" },
  { pattern: /\b(mkfs(\.\w+)?|dd\s+if=)[^\n`]*/i, risk: "Overwrites a disk or partition" },
  { pattern: /\b(reboot|shutdown\s+(-[hr]|now))\b[^\n`]*/i, risk: "Restarts or shuts down the whole machine" },
  { pattern: /\bchmod\s+(-R\s+)?777\b[^\n`]*/i, risk: "Makes files writable by everyone" },
  { pattern: /\btruncate\s+-s\s*0\b[^\n`]*/i, risk: "Empties a file; its contents are lost" },
  { pattern: /\bjournalctl\s+--vacuum[^\n`]*/i, risk: "Deletes older system logs" },
];

const MAX_COMMAND = 120;

/** Risky commands found in the given texts, each reported once. */
export function findRiskyCommands(texts: (string | undefined | null)[]): RiskyCommand[] {
  const found = new Map<string, RiskyCommand>();
  for (const text of texts) {
    if (!text) continue;
    for (const { pattern, risk } of RISKY) {
      const m = text.match(pattern);
      if (!m) continue;
      const command = m[0].trim().replace(/[`'".,;:]+$/, "");
      const shown = command.length > MAX_COMMAND ? `${command.slice(0, MAX_COMMAND)}…` : command;
      // One warning per risk kind is enough; prune --volumes also matches plain prune, keep the stronger one.
      if ([...found.values()].some((f) => f.command.includes(shown) || shown.includes(f.command))) continue;
      found.set(risk, { command: shown, risk });
    }
  }
  return [...found.values()];
}

export interface ConfidenceInput {
  source: string;
  /** What the AI said about itself, 0–1. */
  modelConfidence?: number;
  rootCause?: string;
  steps?: string[];
  /** Similar past cases the answer drew on. */
  pastCases?: number;
  /** The AI got the service/source, counts or earlier log lines. */
  hadLogContext?: boolean;
  hadStackTrace?: boolean;
}

export interface ConfidenceResult {
  /** 0–1. */
  score: number;
  /** Why, in plain words, for the UI. */
  reasons: string[];
}

const GENERIC_ROOT = /^(ai-generated analysis|unknown|an error occurred|the error (is|was) caused by an error)/i;

export function scoreConfidence(input: ConfidenceInput): ConfidenceResult {
  if (input.source === "fallback") return { score: 0, reasons: ["No analysis was produced"] };

  const reasons: string[] = [];
  let score = 0.4;

  const root = (input.rootCause ?? "").trim();
  if (root.length >= 60 && !GENERIC_ROOT.test(root)) {
    score += 0.15;
    reasons.push("Specific root cause");
  } else {
    reasons.push("Root cause is short or generic");
  }

  const steps = (input.steps ?? []).filter((s) => s.trim());
  if (steps.length >= 3) {
    score += 0.1;
    reasons.push(`${steps.length} concrete steps`);
  } else {
    reasons.push("Few resolution steps");
  }

  if (input.hadLogContext || input.hadStackTrace) {
    score += 0.15;
    reasons.push(input.hadStackTrace ? "Based on the stack trace" : "Based on the service and surrounding log lines");
  } else {
    reasons.push("Only the error line was available");
  }

  if ((input.pastCases ?? 0) > 0) {
    score += 0.2;
    reasons.push(`Matches ${input.pastCases} similar past case${input.pastCases === 1 ? "" : "s"}`);
  } else {
    reasons.push("No similar past cases to confirm it");
  }

  score = Math.min(score, 0.95);

  // Respect the AI admitting doubt, but never let its self-rating raise the score.
  const model = Number(input.modelConfidence);
  if (Number.isFinite(model) && model > 0) {
    const m = model > 1 ? model / 100 : model;
    if (m < score) {
      score = m;
      reasons.push("The AI itself was unsure");
    }
  }

  return { score: Math.round(score * 100) / 100, reasons };
}
