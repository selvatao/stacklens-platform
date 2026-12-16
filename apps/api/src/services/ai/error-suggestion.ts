/**
 * Builds, checks and saves the AI suggestion for one stored error. Used by the "Generate AI Suggestion"
 * button and by automatic analysis of new serious errors, so both get the same context, safety checks
 * and confidence scoring.
 */
import { storage } from "../../database/database-storage.js";
import { suggestor } from "../suggestor.js";
import { aiResponseEvaluationService } from "../ai-response-evaluation-service.js";
import { buildErrorContext, contextPrompt } from "./error-context.js";
import { findPastFixes, pastFixesPrompt } from "./past-fixes.js";
import { findRiskyCommands, scoreConfidence } from "./suggestion-checks.js";

/** ok with the saved suggestion, or not ok with an HTTP status and a message for the reader. */
export interface SuggestionOutcome {
  ok: boolean;
  suggestion?: Record<string, any>;
  status?: number;
  message?: string;
  retryable?: boolean;
}

export async function generateErrorSuggestion(
  errorId: number,
  opts: { generatedBy: string; auto?: boolean },
): Promise<SuggestionOutcome> {
  const error = await storage.getErrorLog(errorId);
  if (!error) return { ok: false, status: 404, message: "Error log not found" };

  console.log(`🤖 [AI-Suggestion] Generating suggestion for error ${errorId}${opts.auto ? " (automatic)" : ""}: ${error.message?.substring(0, 100)}...`);

  // Where and how often it happened, the log lines before it, any auto-heal runbook, and fixes that worked before.
  const [errorContext, pastFixes] = await Promise.all([
    buildErrorContext(errorId, error.message || ""),
    findPastFixes(errorId),
  ]);
  const logContext = [contextPrompt(errorContext), pastFixesPrompt(pastFixes)].filter(Boolean).join("\n\n");

  const errorWithMlData = {
    ...error,
    mlConfidence: (error as any).mlConfidence || 0,
    createdAt: error.createdAt || new Date(),
    stackTrace: (error as any).stackTrace,
    context: (error as any).context,
    logContext: logContext || undefined,
    // Different services, or newly recorded fixes, must not get an older cached answer.
    cacheScope: `${errorContext.service ?? ""}#${pastFixes.map((f) => f.key).join(",")}`,
  };

  const startedAt = Date.now();
  const suggestion = await suggestor.getSuggestion(errorWithMlData as any);

  // A failure is not an answer: report it and save nothing, so the next try starts clean.
  if (suggestion.source === "fallback") {
    console.warn(`⚠️ [AI-Suggestion] No analysis produced for error ${errorId}; nothing saved`);
    return {
      ok: false,
      status: 503,
      message: "AI analysis is unavailable right now (the AI provider did not answer). Nothing was saved; try again in a minute.",
      retryable: true,
    };
  }

  const warnings = findRiskyCommands([
    ...(suggestion.resolutionSteps || []),
    suggestion.codeExample,
    ...(suggestion.preventionMeasures || []),
  ]);
  const confidence = scoreConfidence({
    source: suggestion.source,
    modelConfidence: suggestion.confidence,
    rootCause: suggestion.rootCause,
    steps: suggestion.resolutionSteps,
    pastCases: (suggestion.historicalIncidents?.length ?? 0) + pastFixes.length,
    hadLogContext: !!logContext && (!!errorContext.source || errorContext.occurrences > 1),
    hadStackTrace: !!(error as any).stackTrace,
  });

  const metrics = await aiResponseEvaluationService.recordSuggestionEvaluation({
    error: errorWithMlData as any,
    suggestion,
    latencyMs: Date.now() - startedAt,
    metadata: { route: opts.auto ? "auto-analysis" : "/api/errors/:id/suggestion", generatedBy: opts.generatedBy },
  });

  const saved = {
    rootCause: suggestion.rootCause,
    howCaused: suggestion.howCaused,
    resolutionSteps: suggestion.resolutionSteps,
    codeExample: suggestion.codeExample,
    preventionMeasures: suggestion.preventionMeasures,
    confidence: confidence.score,
    confidenceReasons: confidence.reasons,
    warnings,
    context: {
      source: errorContext.source?.name,
      sourceKind: errorContext.source?.label,
      service: errorContext.service,
      occurrences: errorContext.occurrences,
      firstSeen: errorContext.firstSeen,
      lastSeen: errorContext.lastSeen,
      nearbyLines: errorContext.nearbyLines.length,
      runbooks: errorContext.runbooks.map((r) => r.name),
      pastFixes: pastFixes.length,
    },
    auto: !!opts.auto,
    generatedAt: new Date().toISOString(),
    provider: suggestion.source,
    impact: suggestion.businessImpact,
    relatedLogs: [],
    suggestionId: metrics.requestId,
    metrics,
  };

  await storage.updateErrorLog(errorId, {
    aiSuggestion: JSON.stringify(saved),
    aiAnalyzed: true,
    analyzedAt: new Date(),
  } as any);
  console.log(`💾 [AI-Suggestion] Saved suggestion for error ${errorId} (source: ${suggestion.source})`);

  return { ok: true, suggestion: saved };
}
