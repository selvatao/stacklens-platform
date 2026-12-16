// Run: node --import tsx --test apps/api/src/services/ingest/plain-text.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeBody, fromLine, splitPrefix } from "./decode.js";
import { classify, type LineParser } from "./classify.js";
import { LogParser } from "../log-parser.js";

const parser: LineParser = new LogParser([]);

test("a leading timestamp and level become fields, and the message is the rest", () => {
  const p = splitPrefix("2026-12-15T13:30:24.844Z ERROR Payment gateway timeout after 30000ms");
  assert.equal(p.message, "Payment gateway timeout after 30000ms");
  assert.equal(p.level, "error");
  assert.equal(p.timestamp?.toISOString(), "2026-12-15T13:30:24.844Z");
});

test("common plain-text formats", () => {
  assert.deepEqual(
    [splitPrefix("2026-12-15 13:30:24,844 [WARN] slow query").level, splitPrefix("2026-12-15 13:30:24,844 [WARN] slow query").message],
    ["warn", "slow query"],
  );
  assert.equal(splitPrefix("[2026-12-15 13:30:24] [error] disk full").message, "disk full");
  assert.equal(splitPrefix("ERROR: connection reset").level, "error");
  assert.equal(splitPrefix("WARNING low disk").level, "warning");
  assert.equal(splitPrefix("2026-12-15T13:30:24Z FATAL | out of memory").message, "out of memory");
});

test("ordinary text is left alone", () => {
  for (const line of ["Error: Checkout failed", "information about orders", "ERRORS were counted", "INFO", "starting worker 3"]) {
    const p = splitPrefix(line);
    assert.equal(p.message, line);
    assert.equal(p.level, undefined);
  }
});

test("a multi-line entry keeps its stack trace", () => {
  const p = splitPrefix("2026-12-15T13:30:24.845Z ERROR Unhandled exception\nTypeError: x\n    at f (/app/a.js:1:1)");
  assert.equal(p.message, "Unhandled exception\nTypeError: x\n    at f (/app/a.js:1:1)");
});

test("Fluent Bit records from Docker get level, time and service from the line", () => {
  const body = JSON.stringify([
    { date: "2026-12-15T13:30:24.000Z", container_name: "checkout-app", source: "stdout", log: "2026-12-15T13:30:24.843Z WARN inventory lookup slow: 1800ms" },
    { date: "2026-12-15T13:30:24.000Z", container_name: "/checkout-app", source: "stderr", log: "2026-12-15T13:30:24.844Z ERROR Payment gateway timeout" },
    { date: "2026-12-15T13:30:24.000Z", container_name: "checkout-app", source: "stdout", log: "2026-12-15T13:30:24.843Z INFO retry succeeded after earlier error" },
  ]);
  const { format, events } = decodeBody(body, "application/json");
  assert.equal(format, "fluentbit");
  assert.deepEqual(events.map((e) => e.level), ["warn", "error", "info"]);
  assert.equal(events[1].message, "Payment gateway timeout");
  assert.equal(events[1].service, "checkout-app");
  assert.equal(events[1].timestamp?.toISOString(), "2026-12-15T13:30:24.844Z");
  // Stored only when it is an error; the INFO line that mentions "error" is not.
  assert.deepEqual(events.map((e) => classify(e, parser, "error")?.severity ?? null), [null, "high", null]);
});

test("a level field wins over the text, and Lambda lines are unchanged", () => {
  const { events } = decodeBody(JSON.stringify([{ level: "info", log: "ERROR looks bad but is info" }]), "application/json");
  assert.equal(events[0].level, "info");
  assert.equal(events[0].message, "ERROR looks bad but is info");
  const lambda = fromLine("2026-12-15T11:00:07.757Z\taa2b5816-87f1-4297-b6b9-273e9c221b10\tERROR\tPayment gateway timeout");
  assert.equal(lambda?.level, "error");
  assert.equal(lambda?.requestId, "aa2b5816-87f1-4297-b6b9-273e9c221b10");
});

test("PostgreSQL server log lines: level from the line, routine LOG lines are not errors", () => {
  const log = splitPrefix("2026-12-16 03:18:44.736 UTC [42] LOG:  aborting any active transactions");
  assert.equal(log.level, "info");
  const fatal = splitPrefix('2026-12-16 03:20:01.002 UTC [77] FATAL:  database "orders" is not currently accepting connections');
  assert.equal(fatal.level, "error");
  assert.equal(fatal.message, 'database "orders" is not currently accepting connections');
  assert.equal(fatal.timestamp?.toISOString(), "2026-12-16T03:20:01.002Z");
  assert.equal(splitPrefix("2026-12-16 03:20:01.002 UTC [77] PANIC:  could not write to file").level, "fatal");
  assert.equal(splitPrefix("2026-12-16 03:20:01 +05:30 [9] WARNING:  out of shared memory").timestamp?.toISOString(), "2026-12-15T21:50:01.000Z");
});
