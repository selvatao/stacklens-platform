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
