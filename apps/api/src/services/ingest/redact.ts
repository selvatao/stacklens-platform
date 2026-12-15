/**
 * Removes secrets and personal data from incoming log lines before they are stored or shown.
 * Best effort: filter sensitive lines at the source (subscription filter, Fluent Bit) as well.
 */

const RULES: [RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  // Authorization headers and bearer tokens.
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, kind) => `${kind} [redacted]`],
  // key=value / "key": "value" secrets.
  [
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie|session[_-]?id)(["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi,
    (_m, key, sep) => `${key}${sep}[redacted]`,
  ],
  // JSON web tokens.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[jwt]"],
  // AWS access key ids.
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[aws-key]"],
  // Private key blocks.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[private-key]"],
  // Email addresses.
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]"],
];

const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of RULES) out = out.replace(re, rep as any);
  return out.replace(CARD_CANDIDATE, (m) => (luhn(m.replace(/\D/g, "")) ? "[card]" : m));
}

function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}
