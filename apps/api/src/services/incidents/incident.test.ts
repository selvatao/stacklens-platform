import { test } from "node:test";
import assert from "node:assert/strict";
import { explainPrompt, mergeTouches, type IncidentMember } from "./incident-service.js";

test("only serious errors count, and repeats of one error merge to its earliest time", () => {
  const t0 = new Date("2026-12-16T03:00:00Z");
  const t1 = new Date("2026-12-16T03:00:05Z");
  const merged = mergeTouches(
    [
      { errorId: 1, severity: "high", at: t1, count: 2 },
      { errorId: 1, severity: "high", at: t0, count: 1 },
      { errorId: 2, severity: "medium", at: t0, count: 1 },
      { errorId: 3, severity: "CRITICAL", at: t1, count: 1 },
    ],
    ["critical", "high"],
  );
  assert.deepEqual(merged.map((m) => [m.errorId, m.at.toISOString(), m.count]), [
    [1, t0.toISOString(), 3],
    [3, t1.toISOString(), 1],
  ]);
});

test("the AI prompt lists errors in order with seconds from the first, and reuses earlier analyses", () => {
  const m = (errorId: number, at: string, extra: Partial<IncidentMember> = {}): IncidentMember => ({
    errorId,
    message: `message ${errorId}`,
    service: "svc",
    severity: "high",
    errorType: "Database",
    firstSeenAt: at,
    lastSeenAt: at,
    occurrences: 1,
    resolved: false,
    ...extra,
  });
  const prompt = explainPrompt([
    m(7, "2026-12-16T03:00:00Z", { aiRootCause: "Postgres is down" }),
    m(9, "2026-12-16T03:00:02Z"),
  ]);
  assert.match(prompt, /errorId 7 \| \+0s/);
  assert.match(prompt, /errorId 9 \| \+2s/);
  assert.match(prompt, /Earlier analysis of this error alone: Postgres is down/);
  assert.match(prompt, /"unrelated"/);
});
