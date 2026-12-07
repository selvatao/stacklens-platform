/**
 * Splits a manual into passages by its headings (plan §6 phase 6a).
 *
 * Each passage is one section: its number (`4.1`, `Appendix A`), its heading, the path of headings
 * above it, and its text with tables kept. Long sections are split at paragraph breaks. Markdown
 * headings are used as they are; plain text (from PDF, Word or .txt) uses numbered heading lines.
 * The error codes and device models a passage names are tagged so a search for `PAY_TIMEOUT` or
 * `TP-7` finds it directly.
 */

export interface Passage {
  seq: number;
  sectionNum: string | null;
  heading: string;
  sectionPath: string;
  text: string;
  errorCodes: string[];
  deviceModels: string[];
  words: number;
}

export interface ChunkResult {
  title: string | null;
  passages: Passage[];
}

const MAX_WORDS = 600;
const MIN_WORDS_WITH_CHILDREN = 12;

// PAY_TIMEOUT, TAX_SVC_503, APP_FATAL: upper case with at least one underscore.
const CODE_RE = /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g;
// SK-20, TP-7, RP-80, BS-2: letters, a dash, digits.
const MODEL_RE = /\b[A-Z]{1,4}-\d{1,4}[A-Z]?\b/g;

const countWords = (s: string) => (s.match(/\S+/g) ?? []).length;
const uniq = (xs: string[]) => Array.from(new Set(xs));

export function errorCodesIn(s: string): string[] {
  return uniq(s.match(CODE_RE) ?? []);
}

export function deviceModelsIn(s: string): string[] {
  return uniq(s.match(MODEL_RE) ?? []);
}

/** "4.1 Payment timeout" → ["4.1", "Payment timeout"]; "Appendix A. Versions" → ["Appendix A", "Versions"]. */
export function splitSectionNumber(heading: string): [string | null, string] {
  const h = heading.trim();
  let m = h.match(/^§?\s*(\d+(?:\.\d+)*)\.?\s+(.+)$/);
  if (m) return [m[1], m[2].trim()];
  m = h.match(/^(Appendix\s+[A-Z0-9]+)\b\.?\s*(.*)$/i);
  if (m) return [m[1].replace(/^appendix/i, "Appendix"), m[2].trim() || m[1]];
  return [null, h];
}

interface Heading {
  level: number;
  text: string;
}

/**
 * Plain text (from PDF, Word or .txt): finds heading lines such as "4.1 Payment timeout" or
 * "Appendix A. Versions". A numbered step isn't a heading even when a PDF line break cuts it short:
 * it holds a sentence, it's long, or its number doesn't continue the section numbering (lists
 * restart at 1, chapters go 3, 4, 5).
 */
function textHeadings() {
  let chapter: number | null = null;
  return (line: string): Heading | null => {
    const t = line.trim();
    if (!t || t.length > 90 || /[.:;,]$/.test(t)) return null;
    if (/^Appendix\s+[A-Z0-9]+\b/.test(t)) return { level: 2, text: t };
    const m = t.match(/^(\d+(?:\.\d+){0,3})\.?\s+([A-Z(].*)$/);
    if (!m || /[.!?]\s/.test(m[2]) || countWords(m[2]) > 12) return null;
    const parts = m[1].split(".").map(Number);
    if (chapter !== null) {
      // A chapter number must be the next one; a section number must be in this chapter or the next.
      if (parts.length === 1 ? parts[0] !== chapter + 1 : parts[0] !== chapter && parts[0] !== chapter + 1) return null;
    }
    chapter = parts[0];
    return { level: parts.length + 1, text: t };
  };
}

function markdownHeading(line: string): Heading | null {
  const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
  return m ? { level: m[1].length, text: m[2].trim() } : null;
}

interface Section {
  heading: Heading;
  path: string[];
  lines: string[];
  hasChildren: boolean;
  isTitle?: boolean;
}

export function chunkManual(raw: string, format: "markdown" | "text"): ChunkResult {
  const lines = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const sections: Section[] = [];
  const stack: Section[] = [];
  let title: string | null = null;
  let inFence = false;
  const textHeading = textHeadings();
  let current: Section = { heading: { level: 0, text: "" }, path: [], lines: [], hasChildren: false };
  sections.push(current);

  for (const line of lines) {
    if (format === "markdown" && /^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const h = inFence ? null : format === "markdown" ? markdownHeading(line) : textHeading(line);
    if (!h) {
      current.lines.push(line);
      continue;
    }
    // The document title is an unnumbered top-level heading; "4. Payment terminal" is a chapter.
    const isTitle = h.level === 1 && !title && !splitSectionNumber(h.text)[0];
    if (isTitle) title = h.text;
    while (stack.length && stack[stack.length - 1].heading.level >= h.level) stack.pop();
    if (stack.length) stack[stack.length - 1].hasChildren = true;
    current = { heading: h, path: [...stack.map((s) => s.heading.text), h.text], lines: [], hasChildren: false, isTitle };
    stack.push(current);
    sections.push(current);
  }
  // No title heading (plain text, or a Word title style): use the first line of text.
  if (!title) title = lines.find((l) => l.trim())?.replace(/^#+\s*/, "").trim().slice(0, 120) || null;

  const passages: Passage[] = [];
  for (const s of sections) {
    const body = s.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    const words = countWords(body);
    if (!words) continue;
    if (s.hasChildren && words < MIN_WORDS_WITH_CHILDREN) continue;
    // Text before the first section (under the document title) is the introduction.
    const intro = s.heading.level === 0 || !!s.isTitle;
    const [num, name] = intro ? [null, "Introduction"] : splitSectionNumber(s.heading.text);
    const heading = name;
    const path = (intro ? [] : s.path.filter((p) => p !== title)).join(" › ") || heading;
    splitLong(body).forEach((text, part) => {
      const all = `${s.heading.text}\n${text}`;
      passages.push({
        seq: passages.length + 1,
        sectionNum: num,
        heading: part === 0 ? heading : `${heading} (continued)`,
        sectionPath: path,
        text,
        errorCodes: errorCodesIn(all),
        deviceModels: deviceModelsIn(all),
        words: countWords(text),
      });
    });
  }
  return { title, passages };
}

/** Splits a long section at paragraph breaks (never inside a table) into parts of at most MAX_WORDS. */
function splitLong(body: string): string[] {
  if (countWords(body) <= MAX_WORDS) return [body];
  const paras = body.split(/\n\s*\n/);
  const parts: string[] = [];
  let cur: string[] = [];
  let n = 0;
  for (const p of paras) {
    const w = countWords(p);
    if (n + w > MAX_WORDS && cur.length) {
      parts.push(cur.join("\n\n"));
      cur = [];
      n = 0;
    }
    cur.push(p);
    n += w;
  }
  if (cur.length) parts.push(cur.join("\n\n"));
  return parts;
}
