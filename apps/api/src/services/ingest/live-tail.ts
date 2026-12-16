/**
 * Live tail of received log lines, for the Real-time page.
 *
 * Every line that reaches /api/ingest/logs is published here (not only errors), so people can watch
 * Lambda, container and server output in one place. Lines are kept only in memory: a ring buffer
 * holds the most recent ones so a new viewer sees some history, and nothing here is written to the database.
 *
 * Volume is bounded at each step: at most MAX_PER_REQUEST lines of one request are published (errors first),
 * and each viewer gets at most MAX_PER_FLUSH lines per flush, with a count of what was left out.
 */
import { EventEmitter } from "events";
import type { RawEvent } from "./decode.js";
import type { Severity } from "./classify.js";
import { redact } from "./redact.js";
import { count } from "./rates.js";

export type LiveLevel = "debug" | "info" | "warn" | "error" | "fatal" | "log";

export interface LiveLine {
  seq: number;
  /** When the line was logged, as the sender reported it (else when it arrived). */
  time: string;
  sourceId: number;
  source: string;
  level: LiveLevel;
  service?: string;
  logGroup?: string;
  logStream?: string;
  requestId?: string;
  message: string;
  /** stored: saved as an error; repeat: an error already saved within the repeat window; null: not an error. */
  stored: "stored" | "repeat" | null;
  errorId?: number;
}

/** What ingest() knows about one event once it has been classified and stored. */
export interface LiveOutcome {
  severity: Severity;
  stored: "stored" | "repeat";
  errorId?: number;
}

const BUFFER_SIZE = Number(process.env.LIVE_TAIL_BUFFER || 2000);
const MAX_PER_REQUEST = Number(process.env.LIVE_TAIL_MAX_PER_REQUEST || 500);
const MAX_MESSAGE = 1000;

const LEVEL_RANK: Record<LiveLevel, number> = { debug: 0, log: 1, info: 1, warn: 2, error: 3, fatal: 4 };

let seq = 0;
const buffer: LiveLine[] = [];
const emitter = new EventEmitter();
emitter.setMaxListeners(0);

export function liveLevel(raw: string | undefined, severity?: Severity): LiveLevel {
  const l = raw?.toLowerCase();
  if (l) {
    if (/^(trace|debug|verbose|d)$/.test(l)) return "debug";
    if (/^(info|information|notice|i|ok|success)$/.test(l)) return "info";
    if (/^(warn|warning|w)$/.test(l)) return "warn";
    if (/^(error|err|severe|e)$/.test(l)) return "error";
    if (/^(fatal|crit|critical|emerg|emergency|alert|panic)$/.test(l)) return "fatal";
  }
  if (severity === "critical") return "fatal";
  if (severity === "high") return "error";
  if (severity === "medium") return "warn";
  return "log";
}

export function levelAtLeast(level: LiveLevel, min: LiveLevel | undefined): boolean {
  return !min || LEVEL_RANK[level] >= LEVEL_RANK[min];
}

/**
 * Publishes one request's lines. outcomes holds, by event index, what happened to the events that were errors.
 * Returns how many lines were left out because of the per-request cap.
 */
export function publish(
  source: { id: number; name: string },
  events: RawEvent[],
  outcomes: Map<number, LiveOutcome>,
  receivedAt = new Date(),
): number {
  if (events.length === 0) return 0;

  // Every line is counted for the Real-time rates, including any the cap below leaves out of the tail.
  count(events.map((ev, i) => liveLevel(ev.level, outcomes.get(i)?.severity)), receivedAt.getTime());

  // Errors first, then the rest in order, up to the cap; the result is put back in arrival order.
  let picked: number[];
  if (events.length <= MAX_PER_REQUEST) {
    picked = events.map((_, i) => i);
  } else {
    const errs = [...outcomes.keys()].slice(0, MAX_PER_REQUEST);
    const room = MAX_PER_REQUEST - errs.length;
    const others: number[] = [];
    for (let i = 0; i < events.length && others.length < room; i++) if (!outcomes.has(i)) others.push(i);
    picked = [...errs, ...others].sort((a, b) => a - b);
  }

  const lines: LiveLine[] = picked.map((i) => {
    const ev = events[i];
    const out = outcomes.get(i);
    const msg = redact(ev.message ?? "");
    return {
      seq: ++seq,
      time: (ev.timestamp && !isNaN(ev.timestamp.getTime()) ? ev.timestamp : receivedAt).toISOString(),
      sourceId: source.id,
      source: source.name,
      level: liveLevel(ev.level, out?.severity),
      service: ev.service,
      logGroup: ev.logGroup,
      logStream: ev.logStream,
      requestId: ev.requestId,
      message: msg.length > MAX_MESSAGE ? `${msg.slice(0, MAX_MESSAGE)}…` : msg,
      stored: out?.stored ?? null,
      errorId: out?.errorId,
    };
  });

  buffer.push(...lines);
  if (buffer.length > BUFFER_SIZE) buffer.splice(0, buffer.length - BUFFER_SIZE);
  emitter.emit("lines", lines);
  return events.length - picked.length;
}

export interface TailFilter {
  sourceId?: number;
  minLevel?: LiveLevel;
}

export function matches(line: LiveLine, f: TailFilter): boolean {
  return (f.sourceId === undefined || line.sourceId === f.sourceId) && levelAtLeast(line.level, f.minLevel);
}

/** The most recent buffered lines that match, oldest first. */
export function recent(f: TailFilter, limit = 300): LiveLine[] {
  const out: LiveLine[] = [];
  for (let i = buffer.length - 1; i >= 0 && out.length < limit; i--) if (matches(buffer[i], f)) out.push(buffer[i]);
  return out.reverse();
}

/**
 * The buffered lines that came just before the most recent occurrence of a stored error, from the same source
 * (and the same service, when known), oldest first. Empty when that occurrence is no longer in the buffer.
 */
export function linesBefore(errorId: number, limit = 15): LiveLine[] {
  let at = -1;
  for (let i = buffer.length - 1; i >= 0; i--) {
    if (buffer[i].errorId === errorId) {
      at = i;
      break;
    }
  }
  if (at < 0) return [];
  const anchor = buffer[at];
  const out: LiveLine[] = [];
  for (let i = at - 1; i >= 0 && out.length < limit; i--) {
    const line = buffer[i];
    if (line.sourceId !== anchor.sourceId) continue;
    if (anchor.service && line.service !== anchor.service) continue;
    out.push(line);
  }
  return out.reverse();
}

export function subscribe(fn: (lines: LiveLine[]) => void): () => void {
  emitter.on("lines", fn);
  return () => emitter.off("lines", fn);
}

export function subscriberCount(): number {
  return emitter.listenerCount("lines");
}

/** For tests. */
export function _resetLiveTail() {
  buffer.length = 0;
  seq = 0;
  emitter.removeAllListeners();
}
