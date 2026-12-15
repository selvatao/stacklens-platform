import { test } from "node:test";
import assert from "node:assert/strict";
import { checkClearablePath, checkTarget, runbookMatches, HealError } from "./heal-service.js";

test("only folders under the clearable roots can be emptied", () => {
  assert.equal(checkClearablePath("/tmp/cache/"), "/tmp/cache");
  assert.equal(checkClearablePath("/var/tmp"), "/var/tmp");
  assert.equal(checkClearablePath("/var/cache/app"), "/var/cache/app");
  for (const bad of ["/", "/etc", "/var", "/tmpfoo", "tmp/cache", "/tmp/../etc", "/tmp/a/../../etc", "", "/var/lib/postgresql"]) {
    assert.throws(() => checkClearablePath(bad), HealError, bad);
  }
});

test("container names cannot carry anything but a name", () => {
  assert.equal(checkTarget(" checkout-app "), "checkout-app");
  for (const bad of ["", "a b", "x;rm -rf /", "../x", "-rm", "a/b"]) {
    assert.throws(() => checkTarget(bad), HealError, bad);
  }
});

test("runbooks match on text, case-insensitively, and on service when set", () => {
  const rb = { matchText: "No space left on device", matchService: null };
  assert.ok(runbookMatches(rb, { message: "disk write failed: no space left on device" }));
  assert.ok(!runbookMatches(rb, { message: "Payment gateway timeout" }));

  const scoped = { matchText: "timeout", matchService: "checkout-app" };
  assert.ok(runbookMatches(scoped, { message: "Payment gateway timeout", service: "Checkout-App" }));
  assert.ok(!runbookMatches(scoped, { message: "Payment gateway timeout", service: "orders-db-client" }));
  assert.ok(!runbookMatches(scoped, { message: "Payment gateway timeout" }));
});
