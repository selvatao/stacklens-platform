import type { RawEvent } from "./decode.js";
import { redact } from "./redact.js";

/** The parts of LogParser this module needs (kept narrow so tests can pass a stub). */
export interface LineParser {
  parseLogFile(content: string, filename: string): { severity: string; errorType: string; message: string; pattern?: string }[];
}

export type Severity = "low" | "medium" | "high" | "critical";
export type MinLevel = "warning" | "error" | "critical";

export interface ClassifiedError {
  severity: Severity;
  errorType: string;
  message: string;
  fullText: string;
  pattern: string | null;
  timestamp: Date | null;
  /** Used to fold repeats of the same error together. */
  fingerprint: string;
}

const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const THRESHOLD: Record<MinLevel, number> = { warning: 1, error: 2, critical: 3 };

export const MAX_MESSAGE = 2000;
export const MAX_FULL_TEXT = 8000;

export function levelToSeverity(level?: string): Severity | undefined {
  if (!level) return undefined;
  const l = level.toLowerCase();
  if (/^(fatal|crit|critical|emerg|emergency|alert|panic)$/.test(l)) return "critical";
  if (/^(error|err|severe|e)$/.test(l)) return "high";
  if (/^(warn|warning|w)$/.test(l)) return "medium";
  if (/^(info|information|notice|debug|trace|verbose|i|d|ok|success)$/.test(l)) return "low";
  return undefined;
}

/** Failures the Lambda runtime reports in its own words, without a level. */
const LAMBDA_FAILURES: [RegExp, Severity, string][] = [
  [/Runtime\.OutOfMemory|JavaScript heap out of memory|MemoryError/i, "critical", "Memory"],
  [/Task timed out after [\d.]+ seconds/i, "high", "Timeout"],
  [/Runtime\.(ExitError|ImportModuleError|UserCodeSyntaxError|HandlerNotFound|Unknown)|Runtime exited with error|Process exited before completing request/i, "high", "LambdaRuntime"],
  [/Status:\s*error/i, "high", "LambdaRuntime"],
];

/**
 * Decides whether an incoming event is an error worth storing, and how severe it is.
 * An explicit level from the sender wins over keyword guessing, so "INFO retry succeeded after error"
 * from a structured logger is not stored. Lines with no level go through the same parser as uploads.
 */
export function classify(ev: RawEvent, parser: LineParser, minLevel: MinLevel): ClassifiedError | null {
  const text = ev.message.length > MAX_FULL_TEXT ? ev.message.slice(0, MAX_FULL_TEXT) : ev.message;
  const special = LAMBDA_FAILURES.find(([re]) => re.test(text));
  const explicit = levelToSeverity(ev.level);
  if (explicit === "low" && !special) return null;

  // The parser always suggests the error type; it only sets the severity when the sender gave no level.
  const parsed = explicit === "low" ? undefined : parser.parseLogFile(text, "stream")[0];
  const fromText = explicit === undefined ? normalise(parsed?.severity) : undefined;
  const candidates = [special?.[1], explicit, fromText].filter(Boolean) as Severity[];
  if (candidates.length === 0) return null;
  const severity = candidates.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  if (RANK[severity] < THRESHOLD[minLevel]) return null;

  const errorType = special?.[2] ?? parsed?.errorType ?? "General";
  const message = clip(redact((parsed?.message || text).trim()), MAX_MESSAGE);
  const context = [
    ev.service,
    ev.logGroup && ev.logStream ? `${ev.logGroup} ${ev.logStream}` : ev.logGroup,
    ev.requestId && `request ${ev.requestId}`,
  ].filter(Boolean);
  const fullText = clip(redact(context.length ? `[${context.join(" | ")}] ${text}` : text), MAX_FULL_TEXT);

  return {
    severity,
    errorType,
    message,
    fullText,
    pattern: parsed?.pattern ?? null,
    timestamp: ev.timestamp ?? null,
    fingerprint: fingerprint(ev.service, errorType, message),
  };
}

/** Same error, different ids/numbers/times → same fingerprint. */
export function fingerprint(service: string | undefined, errorType: string, message: string): string {
  const shape = message
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{12,}\b/g, "<hex>")
    .replace(/\d+(\.\d+)?/g, "#")
    .replace(/\s+/g, " ")
    .slice(0, 300);
  return `${service ?? ""}|${errorType}|${shape}`;
}

function normalise(sev?: string): Severity | undefined {
  if (!sev) return undefined;
  const s = sev.toLowerCase();
  return s in RANK ? (s as Severity) : levelToSeverity(s);
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
