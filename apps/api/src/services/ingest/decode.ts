import { gunzipSync } from "zlib";

/**
 * Turns the bodies that log shippers send into plain events. Pure functions, no I/O.
 *
 * Accepted shapes:
 *  - Amazon Data Firehose HTTP endpoint delivery: { requestId, timestamp, records: [{ data }] }, where each
 *    record is base64 and, when a CloudWatch subscription filter feeds the stream, gzipped CloudWatch JSON.
 *  - A CloudWatch Logs subscription event passed through as is (forwarder Lambda): { awslogs: { data } }.
 *  - CloudWatch subscription JSON already decoded: { messageType, logGroup, logStream, logEvents }.
 *  - Fluent Bit / Vector HTTP output: a JSON array of records, or JSON lines.
 *  - Generic: { events: [...] }, an array of strings or objects, or plain text (one event per line).
 */

export type IngestFormat = "firehose" | "cloudwatch" | "fluentbit" | "generic" | "text";

export interface RawEvent {
  message: string;
  timestamp?: Date;
  /** Level as the sender gave it (structured field or Lambda/JSON line), lower case. */
  level?: string;
  service?: string;
  logGroup?: string;
  logStream?: string;
  requestId?: string;
}

export interface DecodedBody {
  format: IngestFormat;
  events: RawEvent[];
  /** Firehose sends a request id that must be echoed back in the response. */
  firehoseRequestId?: string;
  /** CloudWatch control messages (sent once when a subscription is created) are skipped. */
  controlMessages: number;
}

export class DecodeError extends Error {}

const MESSAGE_KEYS = ["message", "msg", "log", "MESSAGE", "text", "body"];
const LEVEL_KEYS = ["level", "severity", "lvl", "loglevel", "log_level", "levelname", "status"];
const TIME_KEYS = ["timestamp", "time", "@timestamp", "date", "ts"];
const SERVICE_KEYS = ["service", "service_name", "app", "container_name", "logger", "source"];

export function decodeBody(raw: Buffer | string, contentType = ""): DecodedBody {
  const text = (Buffer.isBuffer(raw) ? maybeGunzip(raw) : Buffer.from(raw)).toString("utf8").trim();
  if (!text) return { format: "generic", events: [], controlMessages: 0 };

  const json = parseJsonOrLines(text);
  if (json === undefined) {
    if (/json/i.test(contentType)) throw new DecodeError("Body is not valid JSON");
    return { format: "text", events: textLines(text), controlMessages: 0 };
  }
  return decodeJson(json);
}

function decodeJson(json: unknown): DecodedBody {
  if (isObject(json) && Array.isArray(json.records) && "requestId" in json) {
    return decodeFirehose(json);
  }
  if (isObject(json) && isObject(json.awslogs) && typeof json.awslogs.data === "string") {
    const out: DecodedBody = { format: "cloudwatch", events: [], controlMessages: 0 };
    addCloudWatch(out, decodeRecord(json.awslogs.data));
    return out;
  }
  if (isCloudWatchMessage(json)) {
    const out: DecodedBody = { format: "cloudwatch", events: [], controlMessages: 0 };
    addCloudWatch(out, json);
    return out;
  }
  if (isObject(json) && Array.isArray(json.events)) {
    return { format: "generic", events: json.events.map(toEvent).filter(isEvent), controlMessages: 0 };
  }
  if (Array.isArray(json)) {
    const fluent = json.some((r) => isObject(r) && ("log" in r || "date" in r));
    return { format: fluent ? "fluentbit" : "generic", events: json.map(toEvent).filter(isEvent), controlMessages: 0 };
  }
  const one = toEvent(json);
  return { format: "generic", events: one ? [one] : [], controlMessages: 0 };
}

function decodeFirehose(body: Record<string, any>): DecodedBody {
  const out: DecodedBody = {
    format: "firehose",
    events: [],
    firehoseRequestId: typeof body.requestId === "string" ? body.requestId : undefined,
    controlMessages: 0,
  };
  for (const record of body.records) {
    if (!isObject(record) || typeof record.data !== "string") continue;
    const decoded = decodeRecord(record.data);
    // One Firehose record can hold one CloudWatch message, several concatenated, or any log JSON / text.
    const parts = Array.isArray(decoded) ? decoded : [decoded];
    for (const part of parts) {
      if (isCloudWatchMessage(part)) addCloudWatch(out, part);
      else if (typeof part === "string") out.events.push(...textLines(part));
      else {
        const ev = toEvent(part);
        if (ev) out.events.push(ev);
      }
    }
  }
  return out;
}

/** base64 → (gunzip if gzipped) → JSON (or concatenated JSON objects) → else the text itself. */
function decodeRecord(data: string): unknown {
  const text = maybeGunzip(Buffer.from(data, "base64")).toString("utf8").trim();
  const json = parseJsonOrLines(text) ?? parseConcatenated(text);
  return json === undefined ? text : json;
}

function addCloudWatch(out: DecodedBody, msg: unknown) {
  const list = Array.isArray(msg) ? msg : [msg];
  for (const m of list) {
    if (!isCloudWatchMessage(m)) continue;
    if (m.messageType === "CONTROL_MESSAGE") {
      out.controlMessages++;
      continue;
    }
    for (const le of m.logEvents ?? []) {
      if (!isObject(le) || typeof le.message !== "string") continue;
      const ev = fromLine(le.message);
      if (!ev) continue;
      ev.timestamp = ev.timestamp ?? (typeof le.timestamp === "number" ? new Date(le.timestamp) : undefined);
      ev.logGroup = m.logGroup;
      ev.logStream = m.logStream;
      ev.service = ev.service ?? serviceFromLogGroup(m.logGroup);
      out.events.push(ev);
    }
  }
}

/** "/aws/lambda/checkout-api" → "checkout-api"; "/ecs/orders" → "orders". */
export function serviceFromLogGroup(group?: string): string | undefined {
  if (!group) return undefined;
  const parts = group.split("/").filter(Boolean);
  return parts[parts.length - 1];
}

const LAMBDA_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\t([0-9a-f-]{36}|undefined)\t([A-Z]+)\t([\s\S]*)$/;
const LAMBDA_REQUEST = /RequestId:\s*([0-9a-f-]{36})/;
// Runtime lines with no level, e.g. "2026-12-15T10:00:06.010Z <request id> Task timed out after 6.01 seconds".
const LAMBDA_PLAIN = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+([\s\S]+)$/;

/** One log line, which may be a Lambda runtime line or a JSON log line. */
/**
 * "<timestamp> <LEVEL> message", the usual plain-text format (Log4j, Python logging, winston, Go):
 *   2026-12-15T13:30:24.844Z ERROR Payment failed
 *   2026-12-15 13:30:24,844 [WARN] slow query
 *   [2026-12-15 13:30:24] [error] disk full
 *   ERROR Payment failed
 * The level must be upper case or in brackets, so ordinary text such as "Error: x" is left alone.
 */
const PREFIX_TS = String.raw`(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d{1,9})?(?:Z|[+-]\d\d:?\d\d)?)`;
const PREFIX_LEVELS = "TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|SEVERE|FATAL|CRITICAL|CRIT|ALERT|EMERG|PANIC";
const PREFIXED_LINE = new RegExp(
  String.raw`^(?:\[?${PREFIX_TS}\]?\s+)?(?:\[(${PREFIX_LEVELS})\]|(${PREFIX_LEVELS}))(?=[\s:|\]-])[\s:|-]*([\s\S]*)$`,
  "i",
);

/**
 * PostgreSQL's default server log line: `2026-12-16 03:18:44.736 UTC [42] ERROR:  relation "x" does not exist`.
 * Its levels: LOG and the detail lines (STATEMENT, DETAIL, …) are routine; FATAL ends one session (a failed
 * login, a refused database) so it counts as an error; PANIC stops the whole server.
 */
const POSTGRES_LINE =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?) (UTC|GMT|[+-]\d\d(?::?\d\d)?|[A-Z]{2,5}) \[\d+\](?: \S+)? (DEBUG\d?|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|STATEMENT|DETAIL|HINT|CONTEXT|LOCATION|QUERY):\s+([\s\S]*)$/;
const POSTGRES_LEVEL: Record<string, string> = { WARNING: "warning", ERROR: "error", FATAL: "error", PANIC: "fatal" };

function postgresLine(text: string): { message: string; level: string; timestamp?: Date } | null {
  const m = POSTGRES_LINE.exec(text);
  if (!m || !m[4].trim()) return null;
  const [, ts, zone, level, rest] = m;
  // Only zones that say exactly what time they mean; others fall back to the shipper's time.
  const offset = zone === "UTC" || zone === "GMT" ? "Z" : /^[+-]/.test(zone) ? (zone.length === 3 ? `${zone}:00` : zone) : null;
  const when = offset ? new Date(`${ts.replace(" ", "T")}${offset}`) : undefined;
  return {
    message: rest,
    level: POSTGRES_LEVEL[level] ?? "info",
    timestamp: when && !Number.isNaN(when.getTime()) ? when : undefined,
  };
}

export function splitPrefix(text: string): { message: string; level?: string; timestamp?: Date } {
  const pg = postgresLine(text);
  if (pg) return pg;
  const m = PREFIXED_LINE.exec(text);
  if (!m) return { message: text };
  const [, ts, bracketed, bare, rest] = m;
  if (!bracketed && bare !== bare.toUpperCase()) return { message: text };
  if (!rest.trim()) return { message: text };
  const when = ts ? new Date(ts.replace(",", ".").replace(" ", "T")) : undefined;
  return {
    message: rest,
    level: (bracketed ?? bare).toLowerCase(),
    timestamp: when && !Number.isNaN(when.getTime()) ? when : undefined,
  };
}

export function fromLine(line: string): RawEvent | null {
  const trimmed = line.replace(/\s+$/, "");
  if (!trimmed.trim()) return null;

  const lambda = LAMBDA_LINE.exec(trimmed);
  if (lambda) {
    const inner = lambda[4].trim();
    const nested = inner.startsWith("{") ? safeJson(inner) : undefined;
    const fromJson = nested !== undefined ? toEvent(nested) : null;
    return {
      message: fromJson?.message ?? inner,
      timestamp: new Date(lambda[1]),
      level: (fromJson?.level ?? lambda[3]).toLowerCase(),
      requestId: lambda[2] === "undefined" ? undefined : lambda[2],
    };
  }

  if (trimmed.startsWith("{")) {
    const parsed = safeJson(trimmed);
    if (parsed !== undefined) return toEvent(parsed);
  }

  const plain = LAMBDA_PLAIN.exec(trimmed);
  if (plain) return { message: plain[3].trim(), timestamp: new Date(plain[1]), requestId: plain[2] };

  const req = LAMBDA_REQUEST.exec(trimmed);
  const p = splitPrefix(trimmed);
  return { message: p.message, level: p.level, timestamp: p.timestamp, requestId: req?.[1] };
}

function toEvent(value: unknown): RawEvent | null {
  if (typeof value === "string") return fromLine(value);
  if (!isObject(value)) return null;

  let message = pick(value, MESSAGE_KEYS);
  if (typeof message !== "string") {
    message = message === undefined ? undefined : JSON.stringify(message);
  }
  // A JSON log line inside a Fluent Bit "log" field.
  if (typeof message === "string" && message.trim().startsWith("{")) {
    const inner = safeJson(message.trim());
    if (isObject(inner)) {
      const ev = toEvent(inner);
      // The shipper's own fields (Fluent Bit "date", container name) fill what the inner line lacks.
      if (ev) {
        const outerLevel = pick(value, LEVEL_KEYS);
        return {
          ...ev,
          service: ev.service ?? serviceOf(value),
          timestamp: ev.timestamp ?? toDate(pick(value, TIME_KEYS)),
          level: ev.level ?? (typeof outerLevel === "string" ? outerLevel.toLowerCase() : undefined),
        };
      }
    }
  }
  if (typeof message !== "string" || !message.trim()) return null;

  const level = pick(value, LEVEL_KEYS);
  const fieldLevel = typeof level === "string" ? level.toLowerCase() : typeof level === "number" ? pinoLevel(level) : undefined;
  // No level field (a container's plain-text output in Fluent Bit's "log"): read it from the line itself.
  // The line's own timestamp is also more precise than the shipper's.
  const p = fieldLevel ? { message } : splitPrefix(message);
  return {
    message: p.message.replace(/\s+$/, ""),
    timestamp: p.timestamp ?? toDate(pick(value, TIME_KEYS)),
    level: fieldLevel ?? p.level,
    service: serviceOf(value),
    logGroup: typeof value.logGroup === "string" ? value.logGroup : undefined,
    logStream: typeof value.logStream === "string" ? value.logStream : undefined,
    requestId: str(value.requestId ?? value.request_id ?? value.awsRequestId),
  };
}

function serviceOf(v: Record<string, any>): string | undefined {
  const k8s = isObject(v.kubernetes) ? str(v.kubernetes.container_name) ?? str(v.kubernetes.pod_name) : undefined;
  // Docker's log driver names containers "/checkout-app".
  return (k8s ?? str(pick(v, SERVICE_KEYS)))?.replace(/^\/+/, "") || undefined;
}

/** pino / bunyan numeric levels. */
function pinoLevel(n: number): string {
  if (n >= 60) return "fatal";
  if (n >= 50) return "error";
  if (n >= 40) return "warn";
  if (n >= 30) return "info";
  return "debug";
}

function toDate(v: unknown): Date | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  let d: Date;
  if (typeof v === "number") {
    // Fluent Bit sends seconds as a float; others send milliseconds.
    d = new Date(v < 1e12 ? v * 1000 : v);
  } else if (typeof v === "string") {
    d = /^\d+(\.\d+)?$/.test(v) ? toDate(Number(v)) ?? new Date(NaN) : new Date(v);
  } else return undefined;
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function textLines(text: string): RawEvent[] {
  return text.split(/\r?\n/).map(fromLine).filter(isEvent);
}

function parseJsonOrLines(text: string): unknown {
  const whole = safeJson(text);
  if (whole !== undefined) return whole;
  // JSON lines: every non-empty line must be JSON.
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length > 1 && lines.every((l) => /^\s*[{[]/.test(l))) {
    const parsed = lines.map((l) => safeJson(l));
    if (parsed.every((p) => p !== undefined)) return parsed;
  }
  return undefined;
}

/** Firehose can join several JSON objects with no separator: {...}{...}. */
function parseConcatenated(text: string): unknown[] | undefined {
  if (!text.startsWith("{")) return undefined;
  const out: unknown[] = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      const part = safeJson(text.slice(start, i + 1));
      if (part === undefined) return undefined;
      out.push(part);
      start = i + 1;
      while (start < text.length && /\s/.test(text[start])) start++;
    }
  }
  return out.length > 1 && start >= text.length ? out : undefined;
}

function maybeGunzip(buf: Buffer): Buffer {
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      return gunzipSync(buf);
    } catch {
      throw new DecodeError("Body looks gzipped but could not be decompressed");
    }
  }
  return buf;
}

function isCloudWatchMessage(v: unknown): v is { messageType: string; logGroup?: string; logStream?: string; logEvents?: any[] } {
  return isObject(v) && typeof v.messageType === "string" && ("logEvents" in v || v.messageType === "CONTROL_MESSAGE");
}

function pick(obj: Record<string, any>, keys: string[]): any {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isEvent(e: RawEvent | null): e is RawEvent {
  return e !== null;
}
