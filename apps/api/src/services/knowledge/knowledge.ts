import { createHash } from "crypto";
import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";
import { pool } from "../../database/db.js";
import { cosine, embedTexts, embeddingState } from "./embeddings.js";
import { chunkManual, deviceModelsIn, errorCodesIn } from "./chunker.js";

/**
 * Knowledge from equipment manuals (plan §6 phase 6a, decision D13: retrieval, not training).
 *
 * A manual is imported once: its text is split into passages by heading and stored in Postgres.
 * A search ranks passages with BM25 over Postgres full-text (no extension needed), plus a bonus for
 * passages that name the same error codes or device model. The incident brief and the AI
 * investigator get the top passages as numbered, cited evidence; nothing is trained on them.
 */

export class KnowledgeError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const MANUAL_TYPES: Record<string, "markdown" | "text" | "pdf" | "docx"> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".txt": "text",
  ".pdf": "pdf",
  ".docx": "docx",
};

const MAX_TEXT_CHARS = 2_000_000;

export function fileType(fileName: string) {
  const ext = (fileName.match(/\.[^.]+$/)?.[0] ?? "").toLowerCase();
  return MANUAL_TYPES[ext] ?? null;
}

/** The manual's text, and whether it has Markdown headings. */
async function extractText(buffer: Buffer, type: "markdown" | "text" | "pdf" | "docx"): Promise<{ text: string; format: "markdown" | "text" }> {
  if (type === "markdown" || type === "text") return { text: buffer.toString("utf8"), format: type };
  if (type === "pdf") {
    const parser = new PDFParse({ data: buffer });
    try {
      return { text: (await parser.getText()).text, format: "text" };
    } finally {
      await parser.destroy();
    }
  }
  // Word: Markdown keeps the document's heading styles; fall back to plain text with numbered headings.
  const md = await (mammoth as any).convertToMarkdown?.({ buffer });
  if (md?.value && /^#{1,6}\s/m.test(md.value)) return { text: md.value.replace(/\\([.\-()#_*])/g, "$1"), format: "markdown" };
  return { text: (await mammoth.extractRawText({ buffer })).value, format: "text" };
}

/** "sk20-kiosk-service-manual.md" → "SK20". */
export function defaultDocRef(fileName: string): string {
  const first = fileName.replace(/\.[^.]+$/, "").split(/[^A-Za-z0-9]+/).find(Boolean) ?? "DOC";
  return first.toUpperCase().slice(0, 16);
}

export function cleanDocRef(v: unknown): string | null {
  const s = String(v ?? "").trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9-]{0,15}$/.test(s) ? s : null;
}

export interface ImportInput {
  buffer: Buffer;
  fileName: string;
  docRef?: string | null;
  title?: string | null;
  versionLabel?: string | null;
  deviceModels?: string[];
  userId?: number | null;
}

export async function importManual(input: ImportInput) {
  const type = fileType(input.fileName);
  if (!type) throw new KnowledgeError(400, `Unsupported file type. Use ${Object.keys(MANUAL_TYPES).join(", ")}.`);
  const { text, format } = await extractText(input.buffer, type);
  if (!text.trim()) throw new KnowledgeError(400, "The file has no text. A scanned PDF needs text recognition (OCR) first.");
  if (text.length > MAX_TEXT_CHARS) throw new KnowledgeError(413, "The manual's text is too long (over 2 million characters).");

  const { title: found, passages } = chunkManual(text, format);
  if (!passages.length) throw new KnowledgeError(400, "No passages found in the file.");
  const docRef = input.docRef ? cleanDocRef(input.docRef) : defaultDocRef(input.fileName);
  if (!docRef) throw new KnowledgeError(400, "Short name: 1 to 16 letters, digits or dashes, for example SK20.");
  const title = (input.title?.trim() || found || input.fileName).slice(0, 200);
  const sha256 = createHash("sha256").update(text).digest("hex");
  const models = Array.from(new Set([...(input.deviceModels ?? []), ...deviceModelsIn(found ?? "")].map((m) => m.trim().toUpperCase()).filter(Boolean))).slice(0, 20);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One import per short name at a time: the version number and the switch-over stay consistent.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('knowledge:' || $1))", [docRef]);
    const same = await client.query(`SELECT id, version FROM knowledge_sources WHERE doc_ref = $1 AND active AND sha256 = $2`, [docRef, sha256]);
    if (same.rows[0]) throw new KnowledgeError(409, `This text is already imported as ${docRef} version ${same.rows[0].version}.`);
    const kind = await client.query(`SELECT kind FROM knowledge_sources WHERE doc_ref = $1 LIMIT 1`, [docRef]);
    if (kind.rows[0] && kind.rows[0].kind !== "manual") throw new KnowledgeError(409, `${docRef} is the short name of a ticket import; choose another for this manual.`);
    const v = await client.query(`SELECT COALESCE(MAX(version), 0) + 1 AS v FROM knowledge_sources WHERE doc_ref = $1`, [docRef]);
    const replaced = await client.query(
      `UPDATE knowledge_sources SET active = FALSE, deactivated_at = NOW() WHERE doc_ref = $1 AND active RETURNING id, version`,
      [docRef],
    );
    const s = await client.query(
      `INSERT INTO knowledge_sources (kind, doc_ref, title, version_label, version, file_name, file_type, sha256, device_models, passage_count, raw_text, uploaded_by)
       VALUES ('manual', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, created_at`,
      [docRef, title, input.versionLabel?.trim().slice(0, 60) || null, v.rows[0].v, input.fileName.slice(0, 200), type, sha256, models,
        passages.length, text, input.userId ?? null],
    );
    const sourceId = s.rows[0].id;
    for (const p of passages) {
      await client.query(
        `INSERT INTO knowledge_chunks (source_id, seq, section_num, heading, section_path, text, search_text, error_codes, device_models, words)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [sourceId, p.seq, p.sectionNum, p.heading, p.sectionPath, p.text, `${title}\n${p.sectionPath}\n${p.text}`, p.errorCodes, p.deviceModels, p.words],
      );
    }
    await client.query("COMMIT");
    return {
      id: sourceId,
      doc_ref: docRef,
      title,
      version: v.rows[0].v,
      passages: passages.length,
      replaced: replaced.rows.map((r) => ({ id: r.id, version: r.version })),
      sections: passages.slice(0, 200).map((p) => ({ ref: refFor(docRef, p.sectionNum, p.heading), heading: p.heading, words: p.words, codes: p.errorCodes })),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function refFor(docRef: string, sectionNum: string | null, heading: string, kind = "manual"): string {
  if (kind === "tickets" && sectionNum) return sectionNum;
  if (!sectionNum) return `${docRef} "${heading}"`;
  return /^Appendix/.test(sectionNum) ? `${docRef} ${sectionNum}` : `${docRef} §${sectionNum}`;
}

export async function listSources() {
  const r = await pool.query(
    `SELECT s.id, s.kind, s.doc_ref, s.title, s.version_label, s.version, s.file_name, s.file_type, s.device_models, s.trust, s.active,
            s.passage_count, s.details, s.created_at, s.deactivated_at, u.username AS uploaded_by
       FROM knowledge_sources s LEFT JOIN users u ON u.id = s.uploaded_by
      ORDER BY s.active DESC, s.doc_ref, s.version DESC`,
  );
  return r.rows;
}

export async function sourcePassages(id: number) {
  const s = await pool.query(`SELECT id, kind, doc_ref, title, version, version_label, active FROM knowledge_sources WHERE id = $1`, [id]);
  if (!s.rows[0]) throw new KnowledgeError(404, "Source not found");
  const c = await pool.query(
    `SELECT c.id, c.seq, c.section_num, c.heading, c.section_path, c.text, c.error_codes, c.device_models, c.words,
            t.outcome, t.confirmed_fix, t.summary_source, t.redactions
       FROM knowledge_chunks c LEFT JOIN ticket_records t ON t.chunk_id = c.id
      WHERE c.source_id = $1 ORDER BY c.seq`,
    [id],
  );
  const s0 = s.rows[0];
  return { source: s0, passages: c.rows.map((p) => ({ ...p, ref: refFor(s0.doc_ref, p.section_num, p.heading, s0.kind) })) };
}

/** Switching a version on switches the document's other versions off: one version per short name is active. */
export async function setSourceActive(id: number, active: boolean) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const s = await client.query(`SELECT doc_ref FROM knowledge_sources WHERE id = $1 FOR UPDATE`, [id]);
    if (!s.rows[0]) throw new KnowledgeError(404, "Source not found");
    if (active) {
      await client.query(`UPDATE knowledge_sources SET active = FALSE, deactivated_at = NOW() WHERE doc_ref = $1 AND id <> $2 AND active`, [s.rows[0].doc_ref, id]);
    }
    await client.query(`UPDATE knowledge_sources SET active = $2, deactivated_at = CASE WHEN $2 THEN NULL ELSE NOW() END WHERE id = $1`, [id, active]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export type KnowledgeKind = "manual" | "tickets";

export interface SearchHit {
  id: number;
  kind: KnowledgeKind;
  ref: string;
  doc_ref: string;
  title: string;
  version: number;
  version_label: string | null;
  section_num: string | null;
  heading: string;
  section_path: string;
  text: string;
  error_codes: string[];
  matched_codes: string[];
  score: number;
  /** Phase 6d: cosine similarity to the query, when embeddings are on. */
  semantic?: number | null;
  /** Phase 6d: the merged rank score the hits are ordered by, when embeddings are on. */
  rank?: number | null;
  /** Tickets only. */
  outcome?: string | null;
  confirmed_fix?: boolean | null;
  resolved_at?: string | null;
}

export interface SearchOptions {
  deviceModel?: string | null;
  limit?: number;
  /** Error codes to boost, in addition to those found in the query text. */
  codes?: string[];
  /** Which kinds of source to search; manuals only by default. */
  kinds?: KnowledgeKind[];
  /** Tickets: only those resolved as fixed with a recorded cause or fix. */
  confirmedOnly?: boolean;
  /** Merge in meaning-based ranking when embeddings are on (phase 6d). Default true. */
  hybrid?: boolean;
}

/**
 * BM25 over the passages that share a word or an error code with the query. Postgres's own ranking
 * has no term weighting, so common words ("kiosk", "app") would swamp rare ones; BM25 weighs each
 * word by how few passages contain it. The headings count double. A passage naming one of the
 * query's error codes gets a bonus of 3 per code, a passage for the asked device model 0.5.
 */
export async function searchKnowledge(query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
  const q = String(query ?? "").slice(0, 2000);
  const codes = Array.from(new Set([...errorCodesIn(q), ...(opts.codes ?? [])])).slice(0, 10);
  const model = opts.deviceModel?.trim().toUpperCase() || null;
  const limit = Math.min(Math.max(Math.round(opts.limit ?? 5), 1), 20);
  const kinds = opts.kinds?.length ? opts.kinds.filter((k) => k === "manual" || k === "tickets") : ["manual"];
  if (!q.trim() && !codes.length) return [];
  const emb = embeddingState();
  if (!emb.enabled || opts.hybrid === false || !q.trim()) return bm25Search(q, codes, model, limit, kinds, !!opts.confirmedOnly);
  return hybridSearch(q, codes, model, limit, kinds, !!opts.confirmedOnly, emb.model!);
}

const HIT_COLUMNS = `k.id, s.kind, k.section_num, k.heading, k.section_path, k.text, k.error_codes, s.doc_ref, s.title, s.version, s.version_label,
            tr.outcome, tr.confirmed_fix, tr.resolved_at,
            ARRAY(SELECT unnest(k.error_codes) INTERSECT SELECT unnest($2::text[])) AS matched_codes`;

const toHit = (h: any): SearchHit => ({ ...h, score: Math.round(Number(h.score ?? 0) * 1000) / 1000, ref: refFor(h.doc_ref, h.section_num, h.heading, h.kind) });

// Reciprocal rank fusion: each ranking adds 1 / (60 + rank). A passage naming one of the query's error
// codes gets 0.05 per code on top, more than a first place in one ranking, so exact codes still lead.
const RRF_K = 60;
const CODE_BOOST = 0.05;
const POOL = 30;

/**
 * Full-text and meaning-based rankings merged (phase 6d). The meaning-based side compares the query's
 * embedding with every embedded passage that passes the same filters. If embedding the query fails,
 * the full-text results stand on their own.
 */
async function hybridSearch(q: string, codes: string[], model: string | null, limit: number, kinds: string[], confirmedOnly: boolean, embModel: string): Promise<SearchHit[]> {
  const bm = await bm25Search(q, codes, model, POOL, kinds, confirmedOnly);
  let qv: number[];
  try {
    [qv] = await embedTexts([q], "query");
  } catch (err) {
    console.warn(`⚠️ [Knowledge] Query embedding failed, full-text only: ${(err as Error).message}`);
    return bm.slice(0, limit);
  }
  const r = await pool.query(
    `SELECT c.id, c.embedding FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id
      WHERE s.active AND s.kind = ANY($1::text[]) AND c.embedding IS NOT NULL AND c.embedding_model = $2
        AND (NOT $3::boolean OR EXISTS (SELECT 1 FROM ticket_records tr WHERE tr.chunk_id = c.id AND tr.confirmed_fix))
        AND ($4::text IS NULL OR $4 = ANY(c.device_models) OR $4 = ANY(s.device_models)
             OR (cardinality(c.device_models) = 0 AND cardinality(s.device_models) = 0))`,
    [kinds, embModel, confirmedOnly, model],
  );
  const sem = r.rows.map((c) => ({ id: c.id as number, sim: cosine(qv, (c.embedding as number[]).map(Number)) }))
    .sort((a, b) => b.sim - a.sim).slice(0, POOL);
  const simById = new Map(sem.map((x) => [x.id, x.sim]));
  const rank = new Map<number, number>();
  bm.forEach((h, i) => rank.set(h.id, (rank.get(h.id) ?? 0) + 1 / (RRF_K + i + 1)));
  sem.forEach((x, i) => rank.set(x.id, (rank.get(x.id) ?? 0) + 1 / (RRF_K + i + 1)));
  const missing = sem.map((x) => x.id).filter((id) => !bm.some((h) => h.id === id));
  const extra = missing.length
    ? (await pool.query(
      `SELECT ${HIT_COLUMNS}, 0 AS score FROM knowledge_chunks k JOIN knowledge_sources s ON s.id = k.source_id
         LEFT JOIN ticket_records tr ON tr.chunk_id = k.id WHERE k.id = ANY($1::int[])`,
      [missing, codes],
    )).rows.map(toHit)
    : [];
  return [...bm, ...extra]
    .map((h) => {
      const sim = simById.get(h.id);
      return { ...h, semantic: sim == null ? null : Math.round(sim * 1000) / 1000, rank: Math.round(((rank.get(h.id) ?? 0) + CODE_BOOST * h.matched_codes.length) * 10000) / 10000 };
    })
    .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0) || b.score - a.score || a.id - b.id)
    .slice(0, limit);
}

async function bm25Search(q: string, codes: string[], model: string | null, limit: number, kinds: string[], confirmedOnly: boolean): Promise<SearchHit[]> {
  const r = await pool.query(
    `WITH ql AS (SELECT DISTINCT lexeme FROM unnest(to_tsvector('english', $1::text))),
     tsq AS (SELECT to_tsquery('simple', string_agg(quote_literal(lexeme), ' | ')) AS q FROM ql),
     stats AS (SELECT COUNT(*)::float8 AS n, GREATEST(COALESCE(AVG(c.words), 1), 1)::float8 AS avgdl
                 FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE s.active AND s.kind = ANY($5::text[])),
     cand AS (
       SELECT c.id, c.words, c.section_path, c.text, c.error_codes, c.device_models, s.device_models AS source_models
         FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id, tsq
        WHERE s.active AND s.kind = ANY($5::text[])
          AND (NOT $6::boolean OR EXISTS (SELECT 1 FROM ticket_records tr WHERE tr.chunk_id = c.id AND tr.confirmed_fix))
          AND ((tsq.q IS NOT NULL AND to_tsvector('english', c.search_text) @@ tsq.q) OR c.error_codes && $2::text[])
          AND ($3::text IS NULL OR $3 = ANY(c.device_models) OR $3 = ANY(s.device_models)
               OR (cardinality(c.device_models) = 0 AND cardinality(s.device_models) = 0))),
     terms AS (
       SELECT c.id, t.lexeme, c.words,
              cardinality(t.positions) + (SELECT COUNT(*) FROM unnest(t.weights) w WHERE w = 'A') AS tf
         FROM cand c,
              unnest(setweight(to_tsvector('english', c.section_path), 'A') || setweight(to_tsvector('english', c.text), 'D')) t
        WHERE t.lexeme IN (SELECT lexeme FROM ql)),
     df AS (SELECT lexeme, COUNT(DISTINCT id)::float8 AS df FROM terms GROUP BY lexeme),
     bm AS (
       SELECT t.id, SUM(LN(1 + (st.n - d.df + 0.5) / (d.df + 0.5)) * t.tf * 2.2 / (t.tf + 1.2 * (0.25 + 0.75 * t.words / st.avgdl))) AS score
         FROM terms t JOIN df d USING (lexeme), stats st GROUP BY t.id)
     SELECT k.id, s.kind, k.section_num, k.heading, k.section_path, k.text, k.error_codes, s.doc_ref, s.title, s.version, s.version_label,
            tr.outcome, tr.confirmed_fix, tr.resolved_at,
            ARRAY(SELECT unnest(k.error_codes) INTERSECT SELECT unnest($2::text[])) AS matched_codes,
            COALESCE(bm.score, 0)
              + 3 * cardinality(ARRAY(SELECT unnest(k.error_codes) INTERSECT SELECT unnest($2::text[])))
              + CASE WHEN $3::text IS NOT NULL AND $3 = ANY(c.device_models) THEN 0.5 ELSE 0 END AS score
       FROM cand c JOIN knowledge_chunks k ON k.id = c.id JOIN knowledge_sources s ON s.id = k.source_id
       LEFT JOIN bm ON bm.id = c.id
       LEFT JOIN ticket_records tr ON tr.chunk_id = k.id
      ORDER BY score DESC, k.id
      LIMIT $4`,
    [q, codes, model, limit, kinds, confirmedOnly],
  );
  return r.rows.map(toHit);
}

// ---------- incidents ----------

/** Words that describe each incident type in the manuals' terms; added to the incident's own log lines. */
const TYPE_WORDS: Record<string, string> = {
  app_crash: "app stopped crash restart",
  app_freeze: "app frozen not responding restart",
  app_error: "",
  kiosk_offline: "kiosk offline network cable",
  spooler_stopped: "print spooler stopped receipts not printing",
  printer_fault: "receipt printer offline paper cover",
  print_jobs_stuck: "print jobs stuck queue",
  resource_high: "high memory disk full",
  resource_unusual: "high memory",
  kiosk_out_of_service: "out of service maintenance lock",
};

/** The search text for an incident: what kind of fault it is and what its log lines say. */
export function incidentQuery(type: string, lines: string[]): { query: string; codes: string[] } {
  const cleaned = lines.slice(0, 3).map((l) =>
    l.replace(/^\S+\s+\S+\s+(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\s+/i, "")
      .replace(/\b(store|kiosk)=\S+/g, "")
      .replace(/\[[^\]]*\]/g, " "),
  );
  const codes = Array.from(new Set(lines.flatMap((l) => errorCodesIn(l)))).slice(0, 5);
  return { query: [TYPE_WORDS[type] ?? type.replace(/_/g, " "), ...cleaned].join(" ").trim(), codes };
}

/** True when any source of the kind is switched on, so callers can skip the search otherwise. */
export async function hasActiveKnowledge(kind: KnowledgeKind = "manual"): Promise<boolean> {
  const r = await pool.query(`SELECT EXISTS (SELECT 1 FROM knowledge_sources WHERE active AND kind = $1) AS e`, [kind]);
  return !!r.rows[0]?.e;
}
