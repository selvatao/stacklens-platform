import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import http from "http";
import { installSafeConsole, describeError, redactSecrets } from "./safe-log.js";

const FAKE = "nvapi-TESTKEY0xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

test("an axios error logged through console does not print the key", async () => {
  const server = http.createServer((req, res) => { res.statusCode = 410; res.setHeader("content-type","application/json"); res.end(JSON.stringify({ detail: "model retired" })); });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as any).port;
  let err: any;
  try { await axios.post(`http://127.0.0.1:${port}/v1/chat?key=${FAKE}`, { a: 1 }, { headers: { Authorization: `Bearer ${FAKE}` } }); } catch (e) { err = e; }
  server.close();
  const lines: string[] = [];
  const util = await import("util");
  const orig = console.error;
  // capture what the patched console would print
  (console as any).error = (...a: unknown[]) => lines.push(a.map((x) => typeof x === "string" ? x : util.inspect(x, { depth: 6 })).join(" "));
  installSafeConsole();
  console.error("Kimi 2.5 raw analysis error:", err);
  console.error(new Error("wrapped", { cause: err }));
  console.warn(`calling with Authorization: Bearer ${FAKE}`);
  (console as any).error = orig;
  const out = lines.join("\n");
  assert.ok(!out.includes("TESTKEY0"), out);
  assert.ok(out.includes("410") && out.includes("model retired"), out);
  const d: any = describeError(err);
  assert.equal(d.status, 410);
  assert.equal(d.url, `http://127.0.0.1:${port}/v1/chat`);
});

test("redactSecrets", () => {
  assert.equal(redactSecrets("x-api-key: sk-ant-abcdefghijklmnopqrstu"), "x-api-key: [redacted]");
  assert.ok(!redactSecrets(`https://g.example/v1?key=AIza${"a".repeat(35)}`).includes("AIza"));
  assert.equal(redactSecrets("normal log line 123"), "normal log line 123");
});
