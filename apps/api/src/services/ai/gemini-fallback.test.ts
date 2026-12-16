import { test } from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider } from "./providers/gemini-provider.js";

const answer = (text: string) => ({ response: Promise.resolve({ text: () => text }) });

function provider(main: () => Promise<any>, fallback: () => Promise<any>) {
  const p = new GeminiProvider("test-key-not-real") as any;
  const calls: string[] = [];
  p.model = { generateContent: () => (calls.push("main"), main()) };
  p.fallback = { generateContent: () => (calls.push("fallback"), fallback()) };
  return { p, calls };
}

test("an overloaded main model (503 high demand) is retried once on the fallback model", async () => {
  const busy = Object.assign(new Error("[503 Service Unavailable] This model is currently experiencing high demand"), { status: 503 });
  const { p, calls } = provider(() => Promise.reject(busy), () => Promise.resolve(answer('{"summary":"ok"}')));
  assert.deepEqual(await p.generateRawAnalysis("x"), { summary: "ok" });
  assert.deepEqual(calls, ["main", "fallback"]);
});

test("other failures are not sent to the fallback model", async () => {
  const bad = Object.assign(new Error("[400 Bad Request] API key not valid"), { status: 400 });
  const { p, calls } = provider(() => Promise.reject(bad), () => Promise.resolve(answer("{}")));
  await assert.rejects(p.generateRawAnalysis("x"), /API key not valid/);
  assert.deepEqual(calls, ["main"]);
});
