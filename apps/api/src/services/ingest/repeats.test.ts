// Run: node --import tsx --test apps/api/src/services/ingest/repeats.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, type LineParser } from "./classify.js";
import { groupByFingerprint, REPEAT_WINDOW_MINUTES } from "./ingest-service.js";
import { LogParser } from "../log-parser.js";

const parser: LineParser = new LogParser([]);
const err = (message: string, service = "checkout") => classify({ message, level: "error", service }, parser, "error")!;

test("a batch's errors are grouped by fingerprint, first occurrence first", () => {
  const batch = [
    err("Payment gateway timeout after 30000ms for order A-1001"),
    err("Database connection refused"),
    err("Payment gateway timeout after 29000ms for order A-1002"),
    err("Payment gateway timeout after 30000ms for order A-1003"),
  ].map((error, index) => ({ index, error }));
  const groups = groupByFingerprint(batch);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].indexes, [0, 2, 3]);
  assert.equal(groups[0].error.message, "Payment gateway timeout after 30000ms for order A-1001");
  assert.deepEqual(groups[1].indexes, [1]);
});

test("the same error from different services is kept apart", () => {
  const groups = groupByFingerprint([
    { index: 0, error: err("Database connection refused", "orders") },
    { index: 1, error: err("Database connection refused", "billing") },
  ]);
  assert.equal(groups.length, 2);
});

test("the repeat window defaults to an hour", () => {
  assert.equal(REPEAT_WINDOW_MINUTES, 60);
});
