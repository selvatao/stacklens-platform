/**
 * Finds the stack trace in an error's saved text, so it can be shown frame by frame and given to the AI.
 * Used by the API (clean message, AI prompt) and the web app (Stack trace section); no dependencies.
 *
 * Understands:
 *  - Lambda's `Invoke Error {"errorType":…,"errorMessage":…,"stack":[…]}` (Node runtime)
 *  - JSON logs with a stack string (`{"stack":"…"}` or `{"err":{"stack":"…"}}`, as pino and others write)
 *  - multi-line traces in plain text: Node / Java (`    at …`) and Python (`Traceback …` / `File "…", line N, in f`)
 * Saved text may start with "[service | log group | request …] "; that prefix is ignored.
 */

export interface StackFrame {
  /** The frame as logged, trimmed. */
  text: string;
  /** Function or method, when the frame names one. */
  fn?: string;
  /** File without a file:// prefix. */
  file?: string;
  line?: number;
  column?: number;
  /** Python's source line under the frame. */
  code?: string;
  /** False for runtime, library and standard-library frames: the user's own code is what matters most. */
  own: boolean;
}

export interface StackTrace {
  /** "Error: Checkout failed: card processor unavailable" */
  headline: string;
  frames: StackFrame[];
  /** Python lists the most recent call last; Node and Java list it first. */
  order: "recent-first" | "recent-last";
}

export const MAX_FRAMES = 50;

const NOT_OWN =
  /node:internal|^internal\/|\/var\/runtime\/|\/opt\/nodejs\/|node_modules|site-packages|dist-packages|\/usr\/lib\/python|\/usr\/local\/lib\/python|<frozen |^(java|javax|jdk|sun|kotlin|scala)\.|^org\.(springframework|apache)\./;

const NODE_FRAME = /^at\s+(?:(.*?)\s+\()?((?:file:\/\/)?[^()]*?):(\d+):(\d+)\)?$/;
const NODE_FRAME_NO_POS = /^at\s+(?:(.*?)\s+\()?([^()]+)\)?$/;
const JAVA_FRAME = /^at\s+([\w$.<>/]+)\(([^():]+)(?::(\d+))?\)$/;
const PY_FRAME = /^File\s+"([^"]+)",\s+line\s+(\d+)(?:,\s+in\s+(.+))?$/;

function stripPrefix(text: string): string {
  return text.replace(/^\[[^\]\n]*\]\s*/, "");
}

function frameFromLine(raw: string): StackFrame | null {
  const t = raw.trim();
  let m = t.match(NODE_FRAME);
  if (m) {
    const file = m[2].replace(/^file:\/\//, "");
    return { text: t, fn: m[1] || undefined, file, line: Number(m[3]), column: Number(m[4]), own: !NOT_OWN.test(file) };
  }
  m = t.match(JAVA_FRAME);
  if (m) {
    return { text: t, fn: m[1], file: m[2], line: m[3] ? Number(m[3]) : undefined, own: !NOT_OWN.test(m[1]) };
  }
  m = t.match(NODE_FRAME_NO_POS);
  if (m) {
    const where = m[2].trim();
    return { text: t, fn: m[1] || undefined, file: where, own: !NOT_OWN.test(where) && where !== "<anonymous>" };
  }
  return null;
}

/** Frames from lines of text; the headline is what comes before the first frame. */
function fromLines(lines: string[]): StackTrace | null {
  const python = lines.findIndex((l) => /^\s*Traceback \(most recent call last\):/.test(l));
  if (python >= 0) {
    const frames: StackFrame[] = [];
    let headline = "";
    for (let i = python + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      const m = t.match(PY_FRAME);
      if (m) {
        const next = lines[i + 1];
        const code = next !== undefined && /^\s{4,}\S/.test(next) && !PY_FRAME.test(next.trim()) ? next.trim() : undefined;
        if (code !== undefined) i++;
        frames.push({ text: t, file: m[1], line: Number(m[2]), fn: m[3]?.trim(), code, own: !NOT_OWN.test(m[1]) });
      } else if (t && !/^\s/.test(lines[i])) {
        headline = t;
      }
    }
    return frames.length ? { headline: headline || lines[0].trim(), frames: frames.slice(-MAX_FRAMES), order: "recent-last" } : null;
  }

  const first = lines.findIndex((l) => /^\s*at\s/.test(l));
  if (first < 0) return null;
  const frames: StackFrame[] = [];
  for (const l of lines.slice(first)) {
    if (!/^\s*at\s/.test(l)) {
      if (/^\s*\.\.\.\s*\d+\s+more/.test(l) || /^\s*Caused by:/.test(l)) continue;
      if (l.trim() === "") continue;
      break;
    }
    const f = frameFromLine(l);
    if (f) frames.push(f);
    if (frames.length >= MAX_FRAMES) break;
  }
  if (!frames.length) return null;
  const headline = lines.slice(0, first).map((l) => l.trim()).filter(Boolean).join(" ");
  return { headline, frames, order: "recent-first" };
}

/** The first JSON object in the text, if any. */
function jsonPart(text: string): Record<string, unknown> | null {
  const brace = text.indexOf("{");
  if (brace < 0) return null;
  try {
    const o = JSON.parse(text.slice(brace));
    return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function fromJson(o: Record<string, unknown>): StackTrace | null {
  const err = (o.err ?? o.error ?? o.exception) as Record<string, unknown> | undefined;
  const holder = typeof o.stack === "string" || Array.isArray(o.stack) ? o : err && typeof err === "object" ? err : null;
  if (!holder) return null;
  const stack = holder.stack;
  const lines = Array.isArray(stack) ? stack.map(String) : typeof stack === "string" ? stack.split(/\r?\n/) : [];
  const parsed = fromLines(lines);
  if (!parsed) return null;
  const type = typeof holder.errorType === "string" ? holder.errorType : typeof holder.type === "string" ? holder.type : undefined;
  const msg =
    typeof holder.errorMessage === "string" ? holder.errorMessage : typeof holder.message === "string" ? holder.message : undefined;
  const headline = msg !== undefined ? `${type ?? "Error"}: ${msg}` : parsed.headline;
  return { ...parsed, headline };
}

/** The stack trace in an error's saved text, or null when it has none. */
export function parseStackTrace(text: string | null | undefined): StackTrace | null {
  if (!text) return null;
  const body = stripPrefix(text);
  const o = jsonPart(body);
  if (o) {
    const fromObject = fromJson(o);
    if (fromObject) return fromObject;
  }
  return fromLines(body.split(/\r?\n/));
}

/** The top frames as text, user code marked, for an AI prompt. Empty when there is no trace. */
export function stackForPrompt(trace: StackTrace | null, max = 8): string {
  if (!trace) return "";
  const frames = trace.order === "recent-last" ? [...trace.frames].reverse() : trace.frames;
  const lines = frames.slice(0, max).map((f) => `${f.own ? "[your code] " : ""}${f.text}${f.code ? `  →  ${f.code}` : ""}`);
  return `Stack trace (most recent call first; frames marked [your code] are the application's own):\n${lines.join("\n")}`;
}
