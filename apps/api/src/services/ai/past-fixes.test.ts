import { test } from "node:test";
import assert from "node:assert/strict";
import { pastFixesPrompt } from "./past-fixes.js";
import { queueAutoAnalysis, autoAnalysisStatus } from "./auto-analyze.js";

test("past fixes are given to the AI as evidence, people and auto-heal alike", () => {
  assert.equal(pastFixesPrompt([]), "");
  const prompt = pastFixesPrompt([
    { key: "r1", kind: "person", note: "Raised the gateway timeout to 45s", by: "devadmin", at: "2026-12-10T09:00:00.000Z", errorId: 1 },
    { key: "h2", kind: "auto_heal", note: 'Auto-heal runbook "Disk full": Empty /tmp/cache', at: "2026-12-12T09:00:00.000Z", errorId: 2 },
  ]);
  assert.match(prompt, /2026-12-10, resolved by devadmin: Raised the gateway timeout to 45s/);
  assert.match(prompt, /2026-12-12: Auto-heal runbook "Disk full"/);
  assert.match(prompt, /strong evidence/);
});

test("automatic analysis can be turned off with a daily limit of 0", () => {
  const before = process.env.AUTO_ANALYZE_PER_DAY;
  process.env.AUTO_ANALYZE_PER_DAY = "0";
  try {
    assert.equal(queueAutoAnalysis([{ errorId: 1, severity: "critical" }]), 0);
    assert.equal(autoAnalysisStatus().enabled, false);
  } finally {
    if (before === undefined) delete process.env.AUTO_ANALYZE_PER_DAY;
    else process.env.AUTO_ANALYZE_PER_DAY = before;
  }
});

test("past fixes leave out notes copied from resolving a whole incident", async () => {
  const { pool } = await import("../../database/db.js");
  const { findPastFixes, incidentResolutionNote, INCIDENT_NOTE_PREFIX } = await import("./past-fixes.js");
  const note = incidentResolutionNote(1, "extended the storage space");
  assert.ok(note.startsWith(INCIDENT_NOTE_PREFIX));
  // A real LIKE check on the pattern the query is given, so the SQL and the note format stay in step.
  const like = (text: string, pattern: string) => new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`).test(text);
  const people = [
    { id: 11, resolution_note: note, resolved_at: null, username: "devadmin" },
    { id: 12, resolution_note: "Raised the gateway timeout to 45s", resolved_at: null, username: "devadmin" },
  ];
  const realQuery = pool.query.bind(pool);
  (pool as any).query = async (sql: string, args: unknown[]) => {
    if (/FROM heal_actions|JOIN heal_actions/.test(sql)) return { rows: [] };
    assert.match(sql, /NOT LIKE \$2/);
    return { rows: people.filter((r) => !like(r.resolution_note, String(args[1]))) };
  };
  try {
    const fixes = await findPastFixes(5);
    assert.deepEqual(fixes.map((f) => f.note), ["Raised the gateway timeout to 45s"]);
  } finally {
    (pool as any).query = realQuery;
  }
});
