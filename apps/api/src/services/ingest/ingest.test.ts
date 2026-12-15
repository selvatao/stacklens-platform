// Run: node --import tsx --test apps/api/src/services/ingest/ingest.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "zlib";
import { decodeBody, fromLine, serviceFromLogGroup, DecodeError } from "./decode.js";
import { classify, fingerprint, levelToSeverity, type LineParser } from "./classify.js";
import { redact } from "./redact.js";
import { LogParser } from "../log-parser.js";

const parser: LineParser = new LogParser([]);

function cloudWatch(logGroup: string, messages: string[], messageType = "DATA_MESSAGE") {
  return {
    messageType,
    owner: "123456789012",
    logGroup,
    logStream: "2026/12/15/[$LATEST]abcdef",
    subscriptionFilters: ["stacklens"],
    logEvents: messages.map((m, i) => ({ id: String(i), timestamp: 1797320000000 + i, message: m })),
  };
}

const b64gz = (v: unknown) => gzipSync(Buffer.from(JSON.stringify(v))).toString("base64");

test("Firehose delivery of gzipped CloudWatch subscription data", () => {
  const body = {
    requestId: "ed4acda5-034f-9f42-bba1-f29aea6d7d8f",
    timestamp: 1797320000000,
    records: [
      { data: b64gz(cloudWatch("/aws/lambda/checkout-api", [
        "2026-12-15T10:00:00.000Z\t0d3c2b1a-1111-2222-3333-444455556666\tERROR\tInvoke Error {\"errorType\":\"TypeError\"}",
        "2026-12-15T10:00:01.000Z\t0d3c2b1a-1111-2222-3333-444455556666\tINFO\tcart loaded",
      ])) },
      { data: b64gz(cloudWatch("/aws/lambda/checkout-api", [], "CONTROL_MESSAGE")) },
    ],
  };
  const out = decodeBody(Buffer.from(JSON.stringify(body)), "application/json");
  assert.equal(out.format, "firehose");
  assert.equal(out.firehoseRequestId, body.requestId);
  assert.equal(out.controlMessages, 1);
  assert.equal(out.events.length, 2);
  const [err] = out.events;
  assert.equal(err.level, "error");
  assert.equal(err.service, "checkout-api");
  assert.equal(err.logGroup, "/aws/lambda/checkout-api");
  assert.equal(err.requestId, "0d3c2b1a-1111-2222-3333-444455556666");
  assert.equal(err.timestamp?.toISOString(), "2026-12-15T10:00:00.000Z");
});

test("Firehose records with decompression on: several CloudWatch JSON objects joined", () => {
  const joined = JSON.stringify(cloudWatch("/ecs/orders", ["a failed"])) + JSON.stringify(cloudWatch("/ecs/orders", ["b failed"]));
  const body = { requestId: "r1", timestamp: 1, records: [{ data: Buffer.from(joined).toString("base64") }] };
  const out = decodeBody(JSON.stringify(body));
  assert.deepEqual(out.events.map((e) => e.message), ["a failed", "b failed"]);
  assert.equal(out.events[0].service, "orders");
});

test("CloudWatch event passed through by a forwarder Lambda", () => {
  const out = decodeBody(JSON.stringify({ awslogs: { data: b64gz(cloudWatch("/aws/lambda/pay", ["Task timed out after 6.01 seconds"])) } }));
  assert.equal(out.format, "cloudwatch");
  assert.equal(out.events[0].message, "Task timed out after 6.01 seconds");
});

test("Fluent Bit JSON array with kubernetes metadata and a JSON log inside", () => {
  const body = [
    { date: 1797320000.5, log: '{"level":"error","msg":"db connection refused","service":"orders"}', kubernetes: { container_name: "orders" } },
    { date: 1797320001, log: "plain line", container_name: "web" },
  ];
  const out = decodeBody(JSON.stringify(body));
  assert.equal(out.format, "fluentbit");
  assert.equal(out.events[0].message, "db connection refused");
  assert.equal(out.events[0].level, "error");
  assert.equal(out.events[0].service, "orders");
  assert.equal(out.events[1].service, "web");
  assert.equal(out.events[1].timestamp?.getTime(), 1797320001000);
});

test("JSON lines, generic events, pino levels and plain text", () => {
  assert.equal(decodeBody('{"message":"x failed","level":"warn"}\n{"message":"y","level":"info"}').events.length, 2);
  const generic = decodeBody(JSON.stringify({ events: [{ message: "boom", level: 50 }, "raw error line"] }));
  assert.equal(generic.events[0].level, "error");
  assert.equal(generic.events[1].message, "raw error line");
  const text = decodeBody(Buffer.from("line one error\n\nline two"), "text/plain");
  assert.equal(text.format, "text");
  assert.equal(text.events.length, 2);
  assert.equal(decodeBody(gzipSync(Buffer.from('[{"message":"gz error"}]'))).events[0].message, "gz error");
});

test("bad JSON with a JSON content type is refused", () => {
  assert.throws(() => decodeBody("{not json", "application/json"), DecodeError);
});

test("log group to service name", () => {
  assert.equal(serviceFromLogGroup("/aws/lambda/checkout-api"), "checkout-api");
  assert.equal(serviceFromLogGroup("/aws/ecs/containerinsights/prod/application"), "application");
  assert.equal(serviceFromLogGroup(undefined), undefined);
});

test("Lambda line with structured JSON payload", () => {
  const ev = fromLine('2026-12-15T10:00:00.000Z\tabcdef01-1111-2222-3333-444455556666\tINFO\t{"level":"error","message":"charge declined"}');
  assert.equal(ev?.level, "error");
  assert.equal(ev?.message, "charge declined");
});

test("classify: explicit level wins over keywords", () => {
  assert.equal(classify({ message: "retry succeeded after error", level: "info" }, parser, "warning"), null);
  const warn = classify({ message: "slow response, connection error retried", level: "warn" }, parser, "error");
  assert.equal(warn, null, "a WARN line is not raised to error by the word 'error'");
  const err = classify({ message: "payment declined", level: "error" }, parser, "error");
  assert.equal(err?.severity, "high");
});

test("classify: Lambda runtime failures without a level", () => {
  const t = classify({ message: "2026-12-15T10:00:00Z abc Task timed out after 6.01 seconds" }, parser, "error");
  assert.equal(t?.severity, "high");
  assert.equal(t?.errorType, "Timeout");
  const oom = classify({ message: "Runtime.OutOfMemory: function ran out of memory", level: "info" }, parser, "critical");
  assert.equal(oom?.severity, "critical");
  assert.equal(oom?.errorType, "Memory");
});

test("classify: lines with no level use the upload parser, and the minimum level applies", () => {
  assert.equal(classify({ message: "GET /health 200 OK" }, parser, "warning"), null);
  const e = classify({ message: "FATAL database connection lost", service: "orders", logGroup: "/ecs/orders" }, parser, "error");
  assert.ok(e);
  assert.ok(e!.fullText.startsWith("[orders | /ecs/orders]"));
  assert.equal(classify({ message: "WARNING disk 85% full" }, parser, "critical"), null);
});

test("classify redacts secrets and personal data", () => {
  const e = classify(
    { message: "ERROR login failed for jane@example.com token=abc123secret card 4111 1111 1111 1111 Bearer eyJabc.def.ghi" , level: "error" },
    parser,
    "error",
  );
  assert.ok(e);
  for (const leak of ["jane@example.com", "abc123secret", "4111 1111 1111 1111"]) {
    assert.ok(!e!.message.includes(leak) && !e!.fullText.includes(leak), `leaked ${leak}`);
  }
});

test("redact keeps ordinary numbers and ids", () => {
  assert.equal(redact("order 1234567890123 failed"), "order 1234567890123 failed"); // fails Luhn
  assert.equal(redact("AKIAABCDEFGHIJKLMNOP used"), "[aws-key] used");
  assert.equal(redact('{"password": "hunter2"}'), '{"password": "[redacted]"}');
});

test("fingerprint folds ids and numbers", () => {
  const a = fingerprint("svc", "Network", "timeout after 3000ms on order 8f14e45f-ceea-467f-a0e6-5b5b2f0e7a11");
  const b = fingerprint("svc", "Network", "timeout after 2500ms on order 1c9d2a3b-0000-4000-8000-000000000001");
  assert.equal(a, b);
  assert.notEqual(a, fingerprint("other", "Network", "timeout after 3000ms"));
});

test("level names", () => {
  assert.equal(levelToSeverity("ERROR"), "high");
  assert.equal(levelToSeverity("Warning"), "medium");
  assert.equal(levelToSeverity("fatal"), "critical");
  assert.equal(levelToSeverity("debug"), "low");
  assert.equal(levelToSeverity("something"), undefined);
});

test("Lambda runtime line with spaces, and Fluent Bit date kept for a JSON log", () => {
  const ev = fromLine("2026-12-15T10:00:06.010Z 0d3c2b1a-1111-2222-3333-444455556666 Task timed out after 6.01 seconds");
  assert.equal(ev?.message, "Task timed out after 6.01 seconds");
  assert.equal(ev?.requestId, "0d3c2b1a-1111-2222-3333-444455556666");
  assert.equal(ev?.timestamp?.toISOString(), "2026-12-15T10:00:06.010Z");
  const fb = decodeBody(JSON.stringify([{ date: 1797320000, log: '{"level":"error","msg":"x"}' }]));
  assert.equal(fb.events[0].timestamp?.getTime(), 1797320000000);
});
