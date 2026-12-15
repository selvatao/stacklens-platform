/**
 * Keeps API keys and tokens out of the server log.
 *
 * An HTTP client error (axios) carries the whole request: its config.headers and the raw request text both
 * include the Authorization header, so `console.error("failed:", err)` prints the provider's API key.
 * installSafeConsole() wraps console so such errors are logged as a short summary, and secret-looking strings
 * in any logged text are masked. describeError() gives the same summary for code that builds its own message.
 */

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  // Known key formats: OpenAI/Anthropic, NVIDIA, Google, Groq, Slack, GitHub, StackLens intake, AWS.
  [/\b(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|nvapi-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{30,}|gsk_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|slk_[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g, "[redacted-key]"],
  // key=..., api_key=..., token=... in URLs and messages.
  [/\b((?:api[_-]?)?key|token|access[_-]?token|secret|password|signature)=([^&\s"']+)/gi, "$1=[redacted]"],
  // "authorization": "...", "x-api-key": "..." in JSON or header dumps.
  [/(["']?(?:authorization|x-api-key|api-key|x-goog-api-key|cookie)["']?\s*[:=]\s*["']?)[^"',\n}]+/gi, "$1[redacted]"],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

export function isHttpClientError(v: any): boolean {
  return !!v && typeof v === "object" && (v.isAxiosError === true || (v.config && (v.request || v.response) && "message" in v));
}

/** A safe, short description of an error: no request headers, bodies or keys. */
export function describeError(err: unknown): Record<string, unknown> | string {
  if (isHttpClientError(err)) {
    const e = err as any;
    let url: string | undefined;
    try {
      const u = new URL(e.config?.url ?? "", e.config?.baseURL);
      url = `${u.origin}${u.pathname}`;
    } catch {
      url = typeof e.config?.url === "string" ? e.config.url.split("?")[0] : undefined;
    }
    const data = e.response?.data;
    const detail =
      data === undefined ? undefined : typeof data === "string" ? data : (data.detail ?? data.error ?? data.message ?? data);
    return {
      name: e.name ?? "HttpError",
      message: redactSecrets(String(e.message ?? "")),
      code: e.code,
      status: e.response?.status,
      method: e.config?.method?.toUpperCase(),
      url: url && redactSecrets(url),
      detail: detail === undefined ? undefined : redactSecrets(clip(typeof detail === "string" ? detail : safeJson(detail), 500)),
    };
  }
  if (err instanceof Error) {
    const out: Record<string, unknown> = { name: err.name, message: redactSecrets(err.message) };
    if ((err as any).status) out.status = (err as any).status;
    if ((err as any).code) out.code = (err as any).code;
    if (err.stack) out.stack = redactSecrets(err.stack.split("\n").slice(0, 6).join("\n"));
    if ((err as any).cause) out.cause = describeError((err as any).cause);
    return out;
  }
  return typeof err === "string" ? redactSecrets(err) : err as any;
}

/** Only rewrites what needs it, so ordinary log output is unchanged. */
function sanitizeArg(arg: unknown): unknown {
  if (typeof arg === "string") return redactSecrets(arg);
  if (isHttpClientError(arg)) return describeError(arg);
  if (arg instanceof Error) {
    const cause = (arg as any).cause;
    const own = Object.keys(arg).filter((k) => k !== "stack" && k !== "message");
    const text = `${arg.message}\n${arg.stack ?? ""}`;
    // Plain errors print as before unless they carry a secret or a nested HTTP error / headers.
    if (redactSecrets(text) === text && !isHttpClientError(cause) && !own.some((k) => /header|config|request/i.test(k))) {
      return arg;
    }
    return describeError(arg);
  }
  return arg;
}

let installed = false;

export function installSafeConsole(): void {
  if (installed) return;
  installed = true;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      let safe: unknown[];
      try {
        safe = args.map(sanitizeArg);
      } catch {
        // Never fall back to printing the raw values.
        safe = args.map((a) => (typeof a === "string" ? redactSecrets(a) : "[value not logged]"));
      }
      original(...safe);
    };
  }
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
