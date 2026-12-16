import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { count, totals, series, BUCKET_MS, _resetRates } from "./rates.js";
import { publish, _resetLiveTail } from "./live-tail.js";

beforeEach(() => {
  _resetRates();
  _resetLiveTail();
});

const T0 = 1_700_000_000_000 - (1_700_000_000_000 % BUCKET_MS);

test("counts lines by level within the window", () => {
  count(["info", "info", "warn", "error", "fatal"], T0);
  count(["info"], T0 + 30_000);
  assert.deepEqual(totals(60_000, T0 + 40_000), { total: 6, warn: 1, error: 2 });
  // Only the later bucket is inside a 20-second window.
  assert.deepEqual(totals(20_000, T0 + 40_000), { total: 1, warn: 0, error: 0 });
});

test("series splits the window into steps, oldest first, with empty steps as zeros", () => {
  count(["error"], T0);
  count(["info", "info"], T0 + 50_000);
  const s = series(60_000, 6, T0 + 50_000);
  assert.equal(s.length, 6);
  assert.equal(s[0].stepMs, BUCKET_MS);
  assert.deepEqual(s.map((p) => p.total), [1, 0, 0, 0, 0, 2]);
  assert.deepEqual(s.map((p) => p.error), [1, 0, 0, 0, 0, 0]);
});

test("drops counts older than two hours", () => {
  count(["error"], T0);
  count(["info"], T0 + 3 * 60 * 60 * 1000);
  assert.deepEqual(totals(4 * 60 * 60 * 1000, T0 + 3 * 60 * 60 * 1000), { total: 1, warn: 0, error: 0 });
});

test("the live tail counts every line, including ones past its per-request cap", () => {
  const events = Array.from({ length: 600 }, (_, i) => ({ message: `line ${i}`, level: i < 3 ? "error" : "info" }));
  publish({ id: 1, name: "src" }, events as any, new Map(), new Date(T0));
  assert.deepEqual(totals(60_000, T0 + 1000), { total: 600, warn: 0, error: 3 });
});
