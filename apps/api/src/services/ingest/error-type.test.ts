// Run: node --import tsx --test apps/api/src/services/ingest/error-type.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, headline, type LineParser } from "./classify.js";
import { fromLine } from "./decode.js";
import { LogParser } from "../log-parser.js";

const parser: LineParser = new LogParser([]);
const typeOf = (message: string, level = "error") =>
  classify({ message, level, service: "checkout" }, parser, "error")?.errorType;

test("a Lambda crash is typed by its message, not the file:// paths in its stack", () => {
  const crash =
    'Invoke Error \t{"errorType":"Error","errorMessage":"Checkout failed: card processor unavailable",' +
    '"stack":["Error: Checkout failed: card processor unavailable","    at Runtime.handler (file:///var/task/index.mjs:5:25)",' +
    '"    at Runtime.handleOnceNonStreaming (file:///var/runtime/index.mjs:1207:29)"]}';
  assert.equal(headline(crash), "Error: Checkout failed: card processor unavailable");
  assert.equal(typeOf(crash), "General");

  const dbCrash = crash.replace("Checkout failed: card processor unavailable", "Database connection refused");
  assert.equal(typeOf(dbCrash), "Database");
});

test("the real Lambda line format, decoded from CloudWatch, is not typed IO", () => {
  const line =
    '2026-12-15T11:00:07.757Z\taa2b5816-87f1-4297-b6b9-273e9c221b10\tERROR\tInvoke Error \t{"errorType":"Error",' +
    '"errorMessage":"Checkout failed: card processor unavailable","stack":["Error: x","    at Runtime.handler (file:///var/task/index.mjs:5:25)"]}';
  const ev = fromLine(line);
  assert.ok(ev);
  const c = classify({ ...ev, service: "stacklens-test" }, parser, "error");
  assert.equal(c?.severity, "high");
  assert.notEqual(c?.errorType, "IO");
  // The message is the error's headline, not the raw JSON; the trace stays in the full text.
  assert.equal(c?.message, "Error: Checkout failed: card processor unavailable");
  assert.match(c?.fullText ?? "", /at Runtime\.handler \(file:\/\/\/var\/task\/index\.mjs:5:25\)/);
});

test("multi-line stack traces are typed by the lines before the first frame", () => {
  const js = "TypeError: Cannot read properties of undefined (reading 'id')\n    at handler (/app/src/file-service.js:10:5)";
  assert.equal(headline(js), "TypeError: Cannot read properties of undefined (reading 'id')");
  assert.equal(typeOf(js), "Runtime");

  const py = 'Traceback (most recent call last):\n  File "/app/io_utils.py", line 3, in run\nTimeoutError: upstream timed out';
  assert.equal(typeOf(py), "Network");
});

test("words that merely contain 'io' are no longer IO", () => {
  assert.equal(typeOf("ERROR Unhandled exception in function processOrder"), "General");
  assert.equal(typeOf("ERROR permission denied for user app"), "Security");
  assert.equal(typeOf("ERROR authorization failed: token expired"), "Security");
  assert.equal(typeOf("ERROR session store unavailable"), "General");
});

test("real IO problems are still IO", () => {
  assert.equal(typeOf("ERROR ENOENT: no such file or directory, open '/data/report.csv'"), "IO");
  assert.equal(typeOf("ERROR java.io.IOException: Broken pipe"), "IO");
  assert.equal(typeOf("ERROR disk write failed: No space left on device"), "IO");
});

test("other types keep working", () => {
  assert.equal(typeOf("ERROR Payment gateway timeout after 30000ms"), "Network");
  assert.equal(typeOf("ERROR JavaScript heap out of memory"), "Memory");
  assert.equal(typeOf("ERROR could not serialize access due to concurrent update in database"), "Database");
  assert.equal(typeOf("ERROR java.lang.NullPointerException at com.app.Order.total"), "Runtime");
});
