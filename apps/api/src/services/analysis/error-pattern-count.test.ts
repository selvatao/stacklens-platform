import { test } from "node:test";
import assert from "node:assert/strict";
import { ErrorPatternAnalyzer } from "./error-pattern-analyzer.js";

test("a pattern's count adds up repeats stored on one error, not just rows", () => {
  const patterns = ErrorPatternAnalyzer.extractPatterns([
    { id: 1, errorType: "IO", severity: "critical", message: "disk write failed: No space left on device", occurrences: 41 },
    { id: 2, errorType: "IO", severity: "critical", message: "disk write failed: No space left on device", occurrences: 3 },
    { id: 3, errorType: "Database", severity: "high", message: "Database connection failed" }, // uploaded: no count
  ]);
  const disk = patterns.find((p: any) => /No space left/.test(p.pattern));
  const db = patterns.find((p: any) => /Database connection failed/.test(p.pattern));
  assert.equal(disk.count, 44);
  assert.equal(db.count, 1);
});
