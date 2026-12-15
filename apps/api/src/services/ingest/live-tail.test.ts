import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { publish, recent, subscribe, liveLevel, matches, _resetLiveTail, type LiveOutcome } from "./live-tail.js";

beforeEach(() => _resetLiveTail());

const src = { id: 7, name: "lambdas" };

test("publishes every line with its level and error outcome", () => {
  const got: any[] = [];
  const off = subscribe((l) => got.push(...l));
  const outcomes = new Map<number, LiveOutcome>([[1, { severity: "high", stored: "stored", errorId: 42 }]]);
  publish(src, [
    { message: "START RequestId: abc", level: "info" },
    { message: "boom user a@b.com", service: "orders" },
    { message: "plain" },
  ], outcomes);
  off();
  assert.equal(got.length, 3);
  assert.deepEqual(got.map((l) => l.level), ["info", "error", "log"]);
  assert.equal(got[1].stored, "stored");
  assert.equal(got[1].errorId, 42);
  assert.ok(!got[1].message.includes("a@b.com"), "message is redacted");
  assert.equal(got[1].source, "lambdas");
});

test("caps one request, keeping errors, in arrival order", () => {
  const events = Array.from({ length: 1200 }, (_, i) => ({ message: `line ${i}` }));
  const outcomes = new Map<number, LiveOutcome>([[1100, { severity: "critical", stored: "stored" }]]);
  const left = publish(src, events, outcomes);
  assert.equal(left, 700);
  const lines = recent({}, 1000);
  assert.equal(lines.length, 500);
  assert.ok(lines.some((l) => l.message === "line 1100" && l.level === "fatal"));
  assert.ok(lines.every((l, i) => i === 0 || l.seq > lines[i - 1].seq));
});

test("filters by source and level", () => {
  publish(src, [{ message: "a", level: "debug" }, { message: "b", level: "warn" }], new Map());
  publish({ id: 8, name: "ecs" }, [{ message: "c", level: "error" }], new Map());
  assert.deepEqual(recent({ minLevel: "warn" }).map((l) => l.message), ["b", "c"]);
  assert.deepEqual(recent({ sourceId: 7 }).map((l) => l.message), ["a", "b"]);
  assert.equal(matches(recent({})[0], { minLevel: "info" }), false);
});

test("liveLevel names", () => {
  assert.equal(liveLevel("WARNING"), "warn");
  assert.equal(liveLevel("panic"), "fatal");
  assert.equal(liveLevel(undefined, "medium"), "warn");
  assert.equal(liveLevel("custom"), "log");
});
