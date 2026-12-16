import { test } from "node:test";
import assert from "node:assert/strict";
import { findRiskyCommands, scoreConfidence } from "./suggestion-checks.js";
import { isTransientAIError, isUsableSuggestion } from "../ai-service.js";

test("flags data-deleting commands once each, keeping the stronger docker match", () => {
  const found = findRiskyCommands([
    "Prune unused Docker data (`docker system prune -a --volumes`).",
    "sudo rm -rf /var/lib/app/*",
    "DROP TABLE orders;",
  ]);
  assert.equal(found.length, 3);
  assert.match(found[0].command, /--volumes/);
  assert.match(found[0].risk, /volumes/i);
  assert.ok(found.some((f) => /rm -rf/.test(f.command)));
  assert.ok(found.some((f) => /DROP TABLE orders/i.test(f.command)));
});

test("leaves read-only checks alone", () => {
  assert.deepEqual(findRiskyCommands(["df -h", "du -sh /tmp/cache", "docker logs checkout-app", "SELECT * FROM orders WHERE id = 1"]), []);
});

test("DELETE without WHERE is risky, with WHERE is not", () => {
  assert.equal(findRiskyCommands(["DELETE FROM sessions;"]).length, 1);
  assert.equal(findRiskyCommands(["DELETE FROM sessions WHERE expires_at < now();"]).length, 0);
});

test("confidence comes from evidence, and the AI's self-rating can only lower it", () => {
  const thin = scoreConfidence({ source: "ai_service", modelConfidence: 0.99, rootCause: "Disk full", steps: ["df -h"] });
  assert.equal(thin.score, 0.4);

  const rich = scoreConfidence({
    source: "ai_service",
    modelConfidence: 0.99,
    rootCause: "checkout-app writes its cache to /tmp/cache, which filled the container's writable layer after the deploy",
    steps: ["a", "b", "c"],
    hadLogContext: true,
    pastCases: 2,
  });
  assert.equal(rich.score, 0.95);

  const doubtful = scoreConfidence({ source: "ai_service", modelConfidence: 0.3, rootCause: "x".repeat(80), steps: ["a", "b", "c"] });
  assert.equal(doubtful.score, 0.3);
  assert.ok(doubtful.reasons.includes("The AI itself was unsure"));

  assert.equal(scoreConfidence({ source: "fallback" }).score, 0);
});

test("unreadable AI answers are not treated as suggestions", () => {
  assert.equal(isUsableSuggestion({ rootCause: "Could not parse AI response", resolutionSteps: [], preventionMeasures: [], confidence: 0 }), false);
  assert.equal(isUsableSuggestion({ rootCause: "Disk full", resolutionSteps: [] }), false);
  assert.equal(isUsableSuggestion({ rootCause: "Disk full", resolutionSteps: ["df -h"] }), true);
  assert.equal(isUsableSuggestion(null), false);
});

test("busy or rate-limited providers are retried, real failures are not", () => {
  assert.equal(isTransientAIError({ status: 503, message: "x" }), true);
  assert.equal(isTransientAIError(new Error("[503 Service Unavailable] This model is currently experiencing high demand.")), true);
  assert.equal(isTransientAIError({ status: 429 }), true);
  assert.equal(isTransientAIError(new Error("API key not valid")), false);
  assert.equal(isTransientAIError(new Error("gemini did not answer within 25s")), false);
});
