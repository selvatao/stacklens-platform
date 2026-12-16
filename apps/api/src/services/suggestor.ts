import { ErrorLog } from "@shared/schema";
import { predictor } from "./predictor";
import crypto from "crypto";
import { cacheService } from "./cache-service.js";
import { db as globalPostgresDb } from "../database/db.js";
import { PgRagSuggestor } from "./pg-rag-suggestor.js";

export interface SimilarIncident {
  id: number;
  errorType: string;
  severity: string;
  resolutionTime: number;
  wasSuccessful: boolean;
  summary: string;
  similarity?: number;
}

export interface SuggestionResult {
  source: 'ml_model' | 'rag' | 'static_map' | 'ai_service' | 'fallback';
  confidence: number;
  rootCause: string;
  howCaused?: string;
  resolutionSteps: string[];
  codeExample?: string;
  preventionMeasures: string[];
  reasoning: string;
  relatedPatterns: string[];
  estimatedResolutionTime: string;
  priority: 'immediate' | 'urgent' | 'normal' | 'low';

  // NEW: Operational context fields
  systemImpact: string;
  affectedComponents: string[];
  businessImpact: string;
  rollbackProcedures: string[];
  monitoringRecommendations: string[];
  historicalIncidents?: SimilarIncident[];
}

export class Suggestor {
  private static readonly CONFIDENCE_THRESHOLDS = {
    HIGH: 0.8,
    MEDIUM: 0.6,
    LOW: 0.4
  };
  private static readonly ENABLE_ML_RULE_SUGGESTION_FALLBACK =
    process.env.ENABLE_ML_SUGGESTION_FALLBACK === 'true';

  public ragSuggestor?: PgRagSuggestor;
  private initialized: boolean = false;

  /**
   * Initialize the suggestor with optional RAG support
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      this.ragSuggestor = new PgRagSuggestor();
      await this.ragSuggestor.initialize();
      console.log('✅ Suggestor initialized with Postgres RAG support');
    } catch (error) {
      console.error('⚠️  Failed to initialize Postgres RAG suggestor:', (error as Error)?.message);
      this.ragSuggestor = undefined;
    }

    this.initialized = true;
  }

  async getSuggestion(errorLog: ErrorLog): Promise<SuggestionResult> {
    try {
      const cacheKey = this.generateCacheKey(errorLog);

      const cached = await cacheService.getSuggestion(cacheKey);
      if (cached) {
        console.log('✅ Cache hit for error suggestion');
        return cached as SuggestionResult;
      }

      console.log('❌ Cache miss - generating new suggestion');

      const ragResult = await this.tryRAGSearch(errorLog);
      if (ragResult && ragResult.confidence >= Suggestor.CONFIDENCE_THRESHOLDS.MEDIUM) {
        await cacheService.setSuggestion(cacheKey, ragResult);
        return ragResult;
      }

      const aiResult = await this.tryAIService(errorLog, ragResult ?? undefined);
      if (aiResult) {
        await cacheService.setSuggestion(cacheKey, aiResult);
        return aiResult;
      }

      // AI service failed — fall back to raw RAG result if confidence is sufficient
      if (ragResult && ragResult.confidence >= Suggestor.CONFIDENCE_THRESHOLDS.LOW) {
        await cacheService.setSuggestion(cacheKey, ragResult);
        return ragResult;
      }

      if (Suggestor.ENABLE_ML_RULE_SUGGESTION_FALLBACK) {
        const mlResult = await this.tryMLPrediction(errorLog);
        if (mlResult && mlResult.confidence >= Suggestor.CONFIDENCE_THRESHOLDS.MEDIUM) {
          await cacheService.setSuggestion(cacheKey, mlResult);
          return mlResult;
        }
      }

      // Not cached: a failure (e.g. the AI provider was briefly down) must not stick when someone retries.
      return this.getFallbackSuggestion(errorLog);
    } catch (err) {
      console.error('Suggestion generation failed:', (err as Error)?.message || err);
      return this.getFallbackSuggestion(errorLog);
    }
  }

  async getBatchSuggestions(errors: ErrorLog[]): Promise<SuggestionResult[]> {
    const results = await Promise.allSettled(
      errors.map(errorLog => this.getSuggestion(errorLog))
    );

    return results.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value;
      } else {
        console.error(`Suggestion failed for error ${index}:`, result.reason);
        return this.getFallbackSuggestion(errors[index]);
      }
    });
  }

  private async tryMLPrediction(error: ErrorLog): Promise<SuggestionResult | null> {
    try {
      const prediction = await predictor.predictSingle(error);

      if (!prediction) {
        return null;
      }

      if (prediction.confidence < Suggestor.CONFIDENCE_THRESHOLDS.MEDIUM) {
        return null;
      }

      return {
        source: 'ml_model',
        confidence: prediction.confidence,
        rootCause: prediction.reasoning,
        resolutionSteps: prediction.suggestedActions,
        preventionMeasures: this.getPreventionMeasures(prediction.predictedErrorType),
        reasoning: `ML model prediction with ${(prediction.confidence * 100).toFixed(1)}% confidence`,
        relatedPatterns: this.getRelatedPatterns(prediction.predictedErrorType),
        estimatedResolutionTime: this.getEstimatedResolutionTime(prediction.predictedSeverity),
        priority: this.getPriority(prediction.predictedSeverity),
        systemImpact: this.getSystemImpact(prediction.predictedErrorType, prediction.predictedSeverity),
        affectedComponents: this.getAffectedComponents(prediction.predictedErrorType),
        businessImpact: this.getBusinessImpact(prediction.predictedSeverity),
        rollbackProcedures: this.getRollbackProcedures(prediction.predictedErrorType),
        monitoringRecommendations: this.getMonitoringRecommendations(prediction.predictedErrorType)
      };
    } catch (err) {
      console.error('ML prediction failed:', err);
      return null;
    }
  }

  private async tryRAGSearch(error: ErrorLog): Promise<SuggestionResult | null> {
    if (!this.ragSuggestor) {
      return null;
    }

    try {
      console.log('🔍 Attempting RAG vector search...');

      const ragSuggestion = await this.ragSuggestor.generateEnhancedSuggestion(
        error.message,
        error.severity,
        error.fullText
      );

      if (!ragSuggestion || ragSuggestion.confidence < Suggestor.CONFIDENCE_THRESHOLDS.LOW) {
        return null;
      }

      // Convert RAG suggestion to SuggestionResult format
      return {
        source: 'rag',
        confidence: ragSuggestion.confidence,
        rootCause: ragSuggestion.reasoning,
        howCaused: ragSuggestion.howCaused,
        resolutionSteps: ragSuggestion.suggestion.split('\n').filter(Boolean),
        codeExample: ragSuggestion.codeSnippet,
        preventionMeasures: ragSuggestion.contextualInsights || [],
        reasoning: `RAG vector search (${ragSuggestion.similarCases.length} similar cases found)`,
        relatedPatterns: ragSuggestion.similarCases.map(c => c.metadata.pattern).filter(Boolean),
        estimatedResolutionTime: ragSuggestion.estimatedTime,
        priority: this.getPriority(ragSuggestion.severity),
        systemImpact: this.getSystemImpact(ragSuggestion.category, ragSuggestion.severity),
        affectedComponents: this.getAffectedComponents(ragSuggestion.category),
        businessImpact: this.getBusinessImpact(ragSuggestion.severity),
        rollbackProcedures: this.getRollbackProcedures(ragSuggestion.category),
        monitoringRecommendations: this.getMonitoringRecommendations(ragSuggestion.category),
        historicalIncidents: ragSuggestion.similarCases.map(c => ({
          id: c.id,
          errorType: c.metadata.type,
          severity: c.metadata.severity,
          resolutionTime: c.metadata.resolutionTime || 0,
          wasSuccessful: (c.metadata.successRate || 0) > 0.7,
          summary: c.solution,
          similarity: c.similarity
        }))
      };
    } catch (err) {
      console.error('❌ RAG search failed:', err);
      return null;
    }
  }

  private async tryAIService(error: ErrorLog, ragContext?: SuggestionResult): Promise<SuggestionResult | null> {
    try {
      const { aiService } = await import('./ai-service.js');

      // Don't inject RAG context if the actual message indicates success — it would cause wrong diagnosis
      const messageText = (error.message + ' ' + (error.fullText || '')).toLowerCase();
      const messageIndicatesSuccess = /status:\s*ok|"status":200|http 200|status\s*=\s*ok|ok response|200 ok/.test(messageText);

      const ragContextString = (ragContext && !messageIndicatesSuccess)
        ? [
            `RAG Training Context (${ragContext.historicalIncidents?.length ?? 0} similar resolved cases found):`,
            `Root Cause from training data: ${ragContext.rootCause}`,
            ragContext.howCaused ? `Definition / How Caused from training data: ${ragContext.howCaused}` : '',
            `Trained resolution steps:\n${ragContext.resolutionSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
            ragContext.preventionMeasures.length
              ? `Prevention measures from training:\n${ragContext.preventionMeasures.join('\n')}`
              : '',
            ragContext.codeExample
              ? `Reference code example from training:\n${ragContext.codeExample}`
              : '',
          ].filter(Boolean).join('\n\n')
        : undefined;

      console.log(ragContext
        ? '\ud83e\udd16 Attempting AI service suggestion (RAG-enhanced)...'
        : '\ud83e\udd16 Attempting AI service suggestion...');

      const aiSuggestion = await aiService.generateErrorSuggestion({
        message: error.message,
        errorType: error.errorType,
        severity: error.severity,
        fullText: error.fullText,
        stackTrace: (error as any).stackTrace,
        context: ragContextString ?? (error as any).context,
        logContext: (error as any).logContext,
      });

      if (!aiSuggestion) {
        console.warn('\u26a0\ufe0f  AI service returned null suggestion');
        return null;
      }

      const ragNote = ragContext ? ` (RAG-enhanced: ${ragContext.historicalIncidents?.length ?? 0} similar cases)` : '';

      // Convert AI service response to SuggestionResult format
      return {
        source: 'ai_service',
        confidence: aiSuggestion.confidence || 0.75,
        rootCause: aiSuggestion.rootCause || 'AI-generated analysis',
        howCaused: aiSuggestion.howCaused,
        resolutionSteps: aiSuggestion.resolutionSteps || [],
        codeExample: aiSuggestion.codeExample,
        preventionMeasures: aiSuggestion.preventionMeasures || [],
        reasoning: `AI service suggestion (Provider: ${aiSuggestion.provider || 'unknown'})${ragNote}`,
        relatedPatterns: aiSuggestion.relatedPatterns || [],
        estimatedResolutionTime: aiSuggestion.estimatedResolutionTime || this.getEstimatedResolutionTime(error.severity),
        priority: this.getPriority(error.severity),
        systemImpact: aiSuggestion.systemImpact || this.getSystemImpact(error.errorType, error.severity),
        affectedComponents: aiSuggestion.affectedComponents || this.getAffectedComponents(error.errorType),
        businessImpact: aiSuggestion.businessImpact || this.getBusinessImpact(error.severity),
        rollbackProcedures: aiSuggestion.rollbackProcedures || this.getRollbackProcedures(error.errorType),
        monitoringRecommendations: aiSuggestion.monitoringRecommendations || this.getMonitoringRecommendations(error.errorType),
        historicalIncidents: ragContext?.historicalIncidents
      };
    } catch (err) {
      console.error('\u274c AI service failed:', (err as Error)?.message || err);
      return null;
    }
  }
  private getPreventionMeasures(errorType: string): string[] {
    const commonMeasures = [
      'Implement proper error handling',
      'Add logging and monitoring',
      'Use defensive programming practices',
      'Implement unit tests',
      'Regular code reviews'
    ];

    const specificMeasures: Record<string, string[]> = {
      'Database Error': [
        'Use connection pooling',
        'Implement database health checks',
        'Use parameterized queries',
        'Monitor database performance'
      ],
      'Network Error': [
        'Implement retry logic',
        'Use circuit breakers',
        'Monitor network connectivity',
        'Set appropriate timeouts'
      ],
      'Memory Error': [
        'Monitor memory usage',
        'Implement memory profiling',
        'Use streaming for large data',
        'Proper cleanup of resources'
      ],
      'Runtime Error': [
        'Use TypeScript for type safety',
        'Implement null checks',
        'Use static analysis tools',
        'Add comprehensive testing'
      ]
    };

    return [...commonMeasures, ...(specificMeasures[errorType] || [])];
  }

  private getRelatedPatterns(errorType: string): string[] {
    const patterns: Record<string, string[]> = {
      'Database Error': ['connection', 'query', 'timeout', 'syntax'],
      'Network Error': ['connection', 'timeout', 'refused', 'unreachable'],
      'Memory Error': ['heap', 'memory', 'allocation', 'leak'],
      'Runtime Error': ['null', 'undefined', 'reference', 'type'],
      'Permission Error': ['access', 'denied', 'permission', 'unauthorized'],
      'File System Error': ['file', 'path', 'directory', 'not found']
    };

    return patterns[errorType] || ['error', 'exception', 'failed'];
  }

  private getEstimatedResolutionTime(severity: string): string {
    const timeEstimates: Record<string, string> = {
      'critical': '30 minutes - 2 hours',
      'high': '1 - 4 hours',
      'medium': '4 - 8 hours',
      'low': '1 - 2 days'
    };

    return timeEstimates[severity] || '2 - 4 hours';
  }

  private getPriority(severity: string): 'immediate' | 'urgent' | 'normal' | 'low' {
    const priorities: Record<string, 'immediate' | 'urgent' | 'normal' | 'low'> = {
      'critical': 'immediate',
      'high': 'urgent',
      'medium': 'normal',
      'low': 'low'
    };

    return priorities[severity] || 'normal';
  }

  private getFallbackSuggestion(error: ErrorLog): SuggestionResult {
    const severity = (error as any)?.severity || 'medium';
    return {
      source: 'fallback',
      confidence: 0,
      rootCause: 'Analysis unavailable — ML model, RAG, and all AI providers were unable to process this error.',
      resolutionSteps: [],
      preventionMeasures: [],
      reasoning: 'All suggestion sources failed or are not configured',
      relatedPatterns: [],
      estimatedResolutionTime: this.getEstimatedResolutionTime(severity),
      priority: this.getPriority(severity),
      systemImpact: this.getSystemImpact((error as any)?.errorType, severity),
      affectedComponents: this.getAffectedComponents((error as any)?.errorType),
      businessImpact: this.getBusinessImpact(severity),
      rollbackProcedures: [],
      monitoringRecommendations: []
    };
  }

  // NEW: Cache key generation
  private generateCacheKey(error: ErrorLog): string {
    return crypto
      .createHash('md5')
      .update(JSON.stringify({
        type: error.errorType,
        message: error.message,
        severity: error.severity,
        // Same message from different services can have different causes.
        scope: (error as any).cacheScope ?? '',
        policy: 'trained-rag-first-v3',
        mlFallback: Suggestor.ENABLE_ML_RULE_SUGGESTION_FALLBACK,
      }))
      .digest('hex');
  }

  // NEW: Helper methods for operational context fields

  private getSystemImpact(errorType: string, severity: string): string {
    const impactMap: Record<string, Record<string, string>> = {
      'Database Error': {
        'critical': 'Complete database unavailability - all data operations blocked',
        'high': 'Significant database performance degradation - slow queries and timeouts',
        'medium': 'Intermittent database connectivity issues - some operations may fail',
        'low': 'Minor database performance impact - negligible user impact'
      },
      'Network Error': {
        'critical': 'Total network connectivity loss - system completely unreachable',
        'high': 'Major network disruption - frequent connection failures',
        'medium': 'Intermittent network issues - occasional request failures',
        'low': 'Minor network latency - minimal impact on operations'
      },
      'Memory Error': {
        'critical': 'System out of memory - immediate crash risk',
        'high': 'Severe memory pressure - performance severely degraded',
        'medium': 'Elevated memory usage - potential stability issues',
        'low': 'Minor memory leak - long-term monitoring required'
      },
      'Runtime Error': {
        'critical': 'Application crash - complete service unavailability',
        'high': 'Critical functionality broken - major features unavailable',
        'medium': 'Partial functionality impaired - some features affected',
        'low': 'Minor functionality issue - limited user impact'
      }
    };

    return impactMap[errorType]?.[severity] || `${severity} severity error affecting ${errorType} operations`;
  }

  private getAffectedComponents(errorType: string): string[] {
    const componentMap: Record<string, string[]> = {
      'Database Error': ['Database Connection Pool', 'ORM Layer', 'Data Access Layer', 'Transaction Manager'],
      'Network Error': ['API Gateway', 'Load Balancer', 'Network Stack', 'HTTP Client', 'WebSocket Server'],
      'Memory Error': ['Heap Manager', 'Garbage Collector', 'Memory Allocator', 'Cache Layer'],
      'Runtime Error': ['Application Runtime', 'Error Handler', 'Event Loop', 'Request Processor'],
      'Permission Error': ['Authentication Service', 'Authorization Middleware', 'Access Control Layer'],
      'File System Error': ['File I/O Manager', 'Storage Layer', 'File Upload Service', 'Asset Manager']
    };

    return componentMap[errorType] || ['Application Core', 'Error Handling System'];
  }

  private getBusinessImpact(severity: string): string {
    const impactMap: Record<string, string> = {
      'critical': 'Complete service outage - all users affected, revenue loss, SLA breach',
      'high': 'Major functionality unavailable - significant user impact, potential revenue loss',
      'medium': 'Degraded user experience - some users affected, minor business disruption',
      'low': 'Minimal user impact - isolated issues, no significant business effect'
    };

    return impactMap[severity] || 'Moderate business impact - requires investigation';
  }

  private getRollbackProcedures(errorType: string): string[] {
    const rollbackMap: Record<string, string[]> = {
      'Database Error': [
        'Restore database from last known good backup',
        'Revert recent database migrations',
        'Switch to read-only mode if applicable',
        'Failover to standby database instance',
        'Clear corrupted cache entries'
      ],
      'Network Error': [
        'Restart network services',
        'Revert firewall rule changes',
        'Switch to backup network path',
        'Clear DNS cache',
        'Reset connection pools'
      ],
      'Memory Error': [
        'Restart application to clear memory',
        'Revert recent code changes',
        'Reduce cache size temporarily',
        'Scale down non-critical services',
        'Enable memory limits'
      ],
      'Runtime Error': [
        'Revert to previous stable release',
        'Disable recently deployed features',
        'Restart affected services',
        'Clear application cache',
        'Restore configuration from backup'
      ]
    };

    return rollbackMap[errorType] || [
      'Revert to last known good configuration',
      'Restart affected services',
      'Monitor system stability',
      'Escalate to senior team if issues persist'
    ];
  }

  private getMonitoringRecommendations(errorType: string): string[] {
    const monitoringMap: Record<string, string[]> = {
      'Database Error': [
        'Monitor database connection pool metrics',
        'Track query execution times',
        'Alert on connection failures',
        'Monitor database CPU and memory usage',
        'Set up slow query logging'
      ],
      'Network Error': [
        'Monitor network latency and packet loss',
        'Track API response times',
        'Alert on connection timeouts',
        'Monitor bandwidth utilization',
        'Set up endpoint health checks'
      ],
      'Memory Error': [
        'Monitor heap memory usage',
        'Track garbage collection frequency',
        'Alert on memory threshold breaches',
        'Monitor memory leak indicators',
        'Set up heap dump on OOM'
      ],
      'Runtime Error': [
        'Monitor error rates and patterns',
        'Track application uptime',
        'Alert on crash events',
        'Monitor request success rates',
        'Set up distributed tracing'
      ]
    };

    return monitoringMap[errorType] || [
      'Monitor error occurrence frequency',
      'Track system health metrics',
      'Set up alerts for similar errors',
      'Monitor user impact metrics',
      'Review logs regularly'
    ];
  }
}

export const suggestor = new Suggestor();
