import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStackTrace, stackForPrompt } from "@shared/stack-trace";

test("Lambda Invoke Error: headline from the JSON, frames from its stack, user code told apart", () => {
  const text =
    '[stacklens-test | /aws/lambda/stacklens-test 2026/12/16/[$LATEST]c232 | request 629b] Invoke Error \t' +
    JSON.stringify({
      errorType: "Error",
      errorMessage: "Checkout failed: card processor unavailable",
      stack: [
        "Error: Checkout failed: card processor unavailable",
        "    at Runtime.handler (file:///var/task/index.mjs:5:25)",
        "    at Runtime.handleOnceNonStreaming (file:///var/runtime/index.mjs:1207:29)",
      ],
    });
  const t = parseStackTrace(text)!;
  assert.equal(t.headline, "Error: Checkout failed: card processor unavailable");
  assert.equal(t.frames.length, 2);
  assert.deepEqual(
    { fn: t.frames[0].fn, file: t.frames[0].file, line: t.frames[0].line, column: t.frames[0].column, own: t.frames[0].own },
    { fn: "Runtime.handler", file: "/var/task/index.mjs", line: 5, column: 25, own: true },
  );
  assert.equal(t.frames[1].own, false, "the Lambda runtime is not the user's code");
});

test("multi-line Node trace, with frames that have no function name", () => {
  const t = parseStackTrace(
    "TypeError: Cannot read properties of undefined (reading 'id')\n    at loadOrder (/app/orders.js:42:17)\n    at /app/server.js:10:5\n    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
  )!;
  assert.equal(t.headline, "TypeError: Cannot read properties of undefined (reading 'id')");
  assert.deepEqual(t.frames.map((f) => [f.fn, f.file, f.line, f.own]), [
    ["loadOrder", "/app/orders.js", 42, true],
    [undefined, "/app/server.js", 10, true],
    ["process.processTicksAndRejections", "node:internal/process/task_queues", 95, false],
  ]);
});

test("JSON log with a stack string (pino style)", () => {
  const t = parseStackTrace(
    JSON.stringify({ level: 50, msg: "checkout failed", err: { type: "Error", message: "boom", stack: "Error: boom\n    at pay (/app/pay.js:3:9)" } }),
  )!;
  assert.equal(t.headline, "Error: boom");
  assert.equal(t.frames[0].file, "/app/pay.js");
});

test("Python traceback: frames with their code line, most recent last", () => {
  const t = parseStackTrace(
    'Traceback (most recent call last):\n  File "/var/task/app.py", line 12, in handler\n    charge(order)\n  File "/var/lang/lib/python3.12/site-packages/stripe/api.py", line 88, in charge\n    raise TimeoutError("gateway")\nTimeoutError: gateway',
  )!;
  assert.equal(t.headline, "TimeoutError: gateway");
  assert.equal(t.order, "recent-last");
  assert.deepEqual(t.frames.map((f) => [f.file, f.line, f.fn, f.code, f.own]), [
    ["/var/task/app.py", 12, "handler", "charge(order)", true],
    ["/var/lang/lib/python3.12/site-packages/stripe/api.py", 88, "charge", 'raise TimeoutError("gateway")', false],
  ]);
  assert.match(stackForPrompt(t), /most recent call first[\s\S]*\nFile "\/var\/lang[\s\S]*\n\[your code\] File "\/var\/task\/app.py"/);
});

test("Java trace, with Caused by and '... N more' lines", () => {
  const t = parseStackTrace(
    "java.lang.IllegalStateException: pool closed\n\tat com.shop.Checkout.pay(Checkout.java:31)\n\tat java.base/java.lang.Thread.run(Thread.java:833)\n\t... 3 more",
  )!;
  assert.equal(t.headline, "java.lang.IllegalStateException: pool closed");
  assert.deepEqual(t.frames.map((f) => [f.fn, f.file, f.line]), [
    ["com.shop.Checkout.pay", "Checkout.java", 31],
    ["java.base/java.lang.Thread.run", "Thread.java", 833],
  ]);
  assert.equal(t.frames[0].own, true);
});

test("no trace: plain error lines and JSON without a stack give null", () => {
  assert.equal(parseStackTrace("Payment gateway timeout after 30000ms for order A-1"), null);
  assert.equal(parseStackTrace('{"level":"error","msg":"Database connection failed"}'), null);
  assert.equal(parseStackTrace(""), null);
  assert.equal(stackForPrompt(null), "");
});
