import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeTestToken } from "./firebase-auth.js";

// An unsigned token anyone could write by hand.
const forged = ["e30", Buffer.from(JSON.stringify({ email: "admin@example.com", sub: "x" })).toString("base64"), "sig"].join(".");

function withEnv(value: string | undefined, fn: () => void) {
  const before = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    fn();
  } finally {
    process.env.NODE_ENV = before;
  }
}

test("unsigned tokens are refused outside the automated tests", () => {
  for (const env of ["production", "development", undefined]) {
    withEnv(env, () => assert.equal(decodeTestToken(forged), null, `NODE_ENV=${env}`));
  }
});

test("the automated tests (NODE_ENV=test) can still sign in with a mock token", () => {
  withEnv("test", () => assert.equal(decodeTestToken(forged)?.email, "admin@example.com"));
});
