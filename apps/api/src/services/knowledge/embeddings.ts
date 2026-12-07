import { pool } from "../../database/db.js";

/**
 * Meaning-based search for the knowledge base (plan §6 phase 6d). Off unless STACKLENS_EMBEDDINGS
 * names a provider:
 *
 * - "local": the sentence-transformers service in services/python (POST {sentences} to
 *   STACKLENS_EMBED_URL, default http://127.0.0.1:8006/embed). Passages stay on our servers.
 * - "voyage": Voyage AI (VOYAGE_API_KEY; model STACKLENS_EMBED_MODEL, default voyage-3.5). Passages
 *   are sent to Voyage, which question Q15 must allow first.
 *
 * Embeddings are stored as REAL[] on knowledge_chunks and compared in Node: the POC has a few
 * thousand passages at most, and pgvector isn't needed until there are many more.
 */

export type Provider = "local" | "voyage";

export function embeddingState(): { enabled: boolean; provider: Provider | null; model: string | null } {
  const p = (process.env.STACKLENS_EMBEDDINGS ?? "").trim().toLowerCase();
  if (p === "local") return { enabled: true, provider: "local", model: process.env.STACKLENS_EMBED_MODEL || "all-MiniLM-L6-v2" };
  if (p === "voyage" && process.env.VOYAGE_API_KEY) return { enabled: true, provider: "voyage", model: process.env.STACKLENS_EMBED_MODEL || "voyage-3.5" };
  return { enabled: false, provider: null, model: null };
}

const BATCH = 64;
const TIMEOUT_MS = 60_000;

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
    if (!r.ok) throw new Error(`embeddings: HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/** Embeds texts with the configured provider; vectors are normalised to length 1. */
export async function embedTexts(texts: string[], kind: "document" | "query"): Promise<number[][]> {
  const st = embeddingState();
  if (!st.enabled) throw new Error("embeddings are off");
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH).map((t) => t.slice(0, 8000));
    let vecs: number[][];
    if (st.provider === "local") {
      const r = await post(process.env.STACKLENS_EMBED_URL || "http://127.0.0.1:8006/embed", { sentences: batch });
      vecs = r.embeddings;
    } else {
      const r = await post(process.env.VOYAGE_API_URL || "https://api.voyageai.com/v1/embeddings",
        { input: batch, model: st.model, input_type: kind }, { Authorization: `Bearer ${process.env.VOYAGE_API_KEY}` });
      vecs = (r.data ?? []).sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
    }
    if (!Array.isArray(vecs) || vecs.length !== batch.length) throw new Error("embeddings: the provider returned the wrong number of vectors");
    out.push(...vecs.map(normalise));
  }
  return out;
}

function normalise(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / n);
}

export function cosine(a: number[], b: number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

let running: Promise<{ embedded: number; failed: string | null }> | null = null;

/**
 * Embeds the passages of active sources that have no embedding from the current model. Safe to call
 * after every import: one run at a time, and a failure leaves full-text search working as before.
 */
export function embedMissing(): Promise<{ embedded: number; failed: string | null }> {
  const st = embeddingState();
  if (!st.enabled) return Promise.resolve({ embedded: 0, failed: null });
  running ??= (async () => {
    let embedded = 0;
    try {
      for (;;) {
        const r = await pool.query(
          `SELECT c.id, c.section_path, c.text FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id
            WHERE s.active AND (c.embedding IS NULL OR c.embedding_model IS DISTINCT FROM $1) ORDER BY c.id LIMIT 256`,
          [st.model],
        );
        if (!r.rows.length) break;
        const vecs = await embedTexts(r.rows.map((c) => `${c.section_path}\n${c.text}`), "document");
        for (let i = 0; i < r.rows.length; i++) {
          await pool.query(`UPDATE knowledge_chunks SET embedding = $2, embedding_model = $3 WHERE id = $1`, [r.rows[i].id, vecs[i], st.model]);
        }
        embedded += r.rows.length;
      }
      return { embedded, failed: null };
    } catch (err) {
      console.warn(`⚠️ [Knowledge] Embedding passages failed: ${(err as Error).message}`);
      return { embedded, failed: (err as Error).message };
    } finally {
      running = null;
    }
  })();
  return running;
}

export async function embeddingCoverage() {
  const st = embeddingState();
  const r = await pool.query(
    `SELECT COUNT(*)::int AS passages, COUNT(*) FILTER (WHERE c.embedding IS NOT NULL AND c.embedding_model = $1)::int AS embedded
       FROM knowledge_chunks c JOIN knowledge_sources s ON s.id = c.source_id WHERE s.active`,
    [st.model],
  );
  return { ...st, ...r.rows[0] };
}
