import type { RawEvent } from "./decode.js";
import { redact } from "./redact.js";
import { parseStackTrace } from "@shared/stack-trace";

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
  /** The container, function or app that logged it, when the shipper says. */
  service?: string;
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

  // A trained pattern decides the type outright. Otherwise judge the type by the error's headline,
  // so file paths and frames in a stack trace ("file:///var/task/…") don't make every crash "IO".
  const head = parsed && !parsed.pattern ? headline(text) : undefined;
  const headType = head && head !== text ? parser.parseLogFile(`ERROR ${head}`, "stream")[0]?.errorType : undefined;
  const errorType = special?.[2] ?? headType ?? parsed?.errorType ?? "General";
  // With a stack trace, the message is its headline ("Error: Checkout failed …"), not the raw JSON or the
  // whole trace; the trace stays in fullText and is shown frame by frame in the error details.
  const trace = parsed?.pattern ? null : parseStackTrace(text);
  const message = clip(redact((trace?.headline || parsed?.message || text).trim()), MAX_MESSAGE);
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
    service: ev.service,
  };
}

/**
 * The part of an error that says what went wrong, without its stack trace or file paths:
 * - Lambda's `Invoke Error {"errorType":…,"errorMessage":…}` → `Error: <errorMessage>`
 * - a multi-line trace → the lines before the first frame (`at …`, `File "…"`, `Traceback`)
 * URLs and absolute paths are removed from what is left.
 */
export function headline(text: string): string {
  const brace = text.indexOf("{");
  if (brace >= 0) {
    try {
      const o = JSON.parse(text.slice(brace));
      if (o && typeof o === "object" && (typeof o.errorMessage === "string" || typeof o.errorType === "string")) {
        return stripPaths(`${o.errorType ?? "Error"}: ${o.errorMessage ?? ""}`);
      }
    } catch {
      // Not a JSON payload; fall through to the text.
    }
  }
  const lines = text.split(/\r?\n/);
  if (/^\s*Traceback\b/.test(lines[0])) {
    // Python puts the error itself on the last unindented line.
    const last = [...lines].reverse().find((l) => l.trim() && !/^\s/.test(l));
    if (last && !/^\s*Traceback\b/.test(last)) return stripPaths(last);
  }
  const frame = lines.findIndex((l, i) => i > 0 && /^\s*(at\s|File\s+"|Traceback\b|\.\.\.\s*\d+\s+more)/.test(l));
  return stripPaths((frame > 0 ? lines.slice(0, frame) : lines).join(" "));
}

function stripPaths(s: string): string {
  return s
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ")
    .replace(/(?:^|\s)\/(?:[\w.@-]+\/)+[\w.@-]*(?::\d+)*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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
