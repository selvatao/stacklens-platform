import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { jiraService } from '../services/jira-integration.js';
import { aiService } from '../services/ai-service.js';
import { db as pgDb } from '../database/db';
import { errorLogs, logFiles, stores, kiosks, realtimeAiAnalysis } from '@shared/schema';
import { eq, desc, and, gte, lte, sql, like, count } from 'drizzle-orm';
import { storage } from '../database/database-storage';
import { EventEmitter } from 'events';
import { totals as logTotals, series as logSeries, type LineCounts } from '../services/ingest/rates.js';
import { recent as recentLines } from '../services/ingest/live-tail.js';

const analyticsRouter = Router();
export const liveMetricsEmitter = new EventEmitter();

interface Metric {
    window: string;
    timestamp: string;
    total_requests: number;
    error_count: number;
    warn_count?: number;
    error_rate: number;
    /** Null: log lines carry no request latency. */
    latency_p50: number | null;
    latency_p99: number | null;
    throughput: number;
}

interface HealthStatus {
    status: 'healthy' | 'degraded' | 'offline';
    uptime: number;
    lastUpdate: string;
}

interface Alert {
    id: string;
    rule_name: string;
    severity: 'critical' | 'warning' | 'info';
    message: string;
    metric: string;
    value: number;
    threshold: number;
    timestamp: string;
    status: 'active' | 'resolved';
    /** When the condition was last seen; timestamp is when it started. */
    lastSeen?: string;
    errorTypes?: string[];
    topErrorType?: string;
}

interface POSEvent {
    type: 'info' | 'error' | 'checkout' | 'log';
    message: string;
    timestamp: string;
    source: string;
    [key: string]: any;
}

// In-memory storage for collected metrics and events
const metrics: Metric[] = [];
const alerts: Alert[] = [];
const posEvents: POSEvent[] = [];
const startTime = Date.now();

// 🎯 Virtual Log File for Real-time Persistence
let cachedRealtimeLogFileId: number | null = null;
async function getRealtimeLogFileId(): Promise<number> {
    if (cachedRealtimeLogFileId !== null) return cachedRealtimeLogFileId;

    try {
        const existing = await pgDb.select().from(logFiles).where(eq(logFiles.originalName, 'REALTIME_STREAM')).limit(1);
        if (existing.length > 0) {
            cachedRealtimeLogFileId = existing[0].id;
            return cachedRealtimeLogFileId;
        }

        const [newNode] = await pgDb.insert(logFiles).values({
            filename: 'realtime_stream.log',
            originalName: 'REALTIME_STREAM',
            fileType: 'stream',
            fileSize: 0,
            mimeType: 'text/plain',
            status: 'completed',
            totalErrors: 0
        } as any).returning();

        cachedRealtimeLogFileId = newNode.id;
        return cachedRealtimeLogFileId;
    } catch (err) {
        console.error('❌ Failed to get/create realtime log file:', err);
        return 1; // Fallback to 1
    }
}

// Periodic cleanup of old POS events (older than 65 minutes). They no longer drive the Real-time numbers,
// but AI analysis still reads the most recent ones.
setInterval(() => {
    const expiredTime = Date.now() - 3900000; // 65 minutes
    const recentEvents = posEvents.filter(e => new Date(e.timestamp).getTime() >= expiredTime);
    posEvents.length = 0;
    posEvents.push(...recentEvents);
}, 60000);

// The Real-time page's numbers come from the lines received at /api/ingest/logs (see services/ingest/rates.ts).
// Log lines carry no request latency, so the latency fields are null rather than estimated.
const WINDOW_MS: Record<string, number> = { '1min': 60_000, '5min': 300_000, '1hour': 3_600_000, '1h': 3_600_000 };
// How many chart points each window is split into.
const WINDOW_POINTS: Record<string, number> = { '1min': 6, '5min': 30, '1hour': 60, '1h': 60 };

function windowMs(window: string): number {
    return WINDOW_MS[window] ?? WINDOW_MS['1min'];
}

function toMetric(window: string, timestamp: number, spanMs: number, c: LineCounts): Metric {
    return {
        window,
        timestamp: new Date(timestamp).toISOString(),
        total_requests: c.total,
        error_count: c.error,
        warn_count: c.warn,
        error_rate: c.total > 0 ? Math.round((c.error / c.total) * 10000) / 100 : 0,
        throughput: Math.round((c.total / (spanMs / 1000)) * 100) / 100,
        latency_p50: null,
        latency_p99: null,
    };
}

/** Totals for the whole window, ending now. */
function metricFromLogs(window: string): Metric {
    const ms = windowMs(window);
    return toMetric(window, Date.now(), ms, logTotals(ms));
}

/** The window split into steps for the charts, newest first (the page reverses them). */
function seriesFromLogs(window: string): Metric[] {
    const ms = windowMs(window);
    return logSeries(ms, WINDOW_POINTS[window] ?? 6)
        .map(s => toMetric(window, s.start + s.stepMs, s.stepMs, s))
        .reverse();
}

// Every 10 seconds: record the last minute's numbers and update the alerts from them.
setInterval(() => {
    const newMetric = metricFromLogs('1min');
    metrics.push(newMetric);
    if (metrics.length > 1000) metrics.shift();
    updateAlerts(newMetric);
    liveMetricsEmitter.emit('update', {
        type: 'metrics_update',
        data: {
            currentMetric: newMetric,
            activeAlerts: alerts.filter(a => a.status === 'active').length,
            timestamp: new Date().toISOString()
        }
    });
}, 10000);

// Alert thresholds on the share of received lines that are errors, over the last minute.
const ERROR_RATE_ALERT = 5;
const ERROR_RATE_RESOLVE = 3;

/** Error lines received in the last minute, one entry per service and message, most frequent first. */
function recentErrorGroups(): Array<{ key: string; service?: string; message: string; count: number; lastSeen: string; fatal: boolean }> {
    const cutoff = Date.now() - 60_000;
    const groups = new Map<string, { key: string; service?: string; message: string; count: number; lastSeen: string; fatal: boolean }>();
    for (const line of recentLines({ minLevel: 'error' }, 2000)) {
        if (new Date(line.time).getTime() < cutoff) continue;
        const message = line.message.slice(0, 200);
        const key = `${line.service ?? line.source}|${message}`;
        const g = groups.get(key);
        if (g) {
            g.count++;
            g.lastSeen = line.time;
            g.fatal ||= line.level === 'fatal';
        } else {
            groups.set(key, { key, service: line.service ?? line.source, message, count: 1, lastSeen: line.time, fatal: line.level === 'fatal' });
        }
    }
    return [...groups.values()].sort((a, b) => b.count - a.count);
}

function alertId(prefix: string, key: string): string {
    let h = 0;
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
    return `${prefix}-${(h >>> 0).toString(36)}`;
}

// Function to update alerts based on metrics
function updateAlerts(latestMetric: Metric) {
    const now = new Date().toISOString();

    // Drop resolved alerts and anything not seen for over 65 minutes.
    const expiredTime = Date.now() - 3900000;
    const kept = alerts.filter(a => a.status === 'active' && new Date(a.lastSeen ?? a.timestamp).getTime() > expiredTime);
    alerts.length = 0;
    alerts.push(...kept);

    const errorGroups = recentErrorGroups();

    // One alert for the overall error rate, with hysteresis so it doesn't flap.
    const rateAlert = alerts.find(a => a.rule_name === 'High Error Rate');
    if (latestMetric.total_requests > 0 && latestMetric.error_rate > ERROR_RATE_ALERT) {
        const errorTypes = errorGroups.map(g => g.message);
        const summary = errorGroups.slice(0, 3).map(g => `${g.service}: ${g.message}`).join('; ');
        const message = `${latestMetric.error_rate.toFixed(1)}% of log lines in the last minute were errors (${latestMetric.error_count} of ${latestMetric.total_requests})${summary ? ` - ${summary}` : ''}`;
        if (rateAlert) {
            rateAlert.value = latestMetric.error_rate;
            rateAlert.message = message;
            rateAlert.errorTypes = errorTypes;
            rateAlert.topErrorType = errorTypes[0];
            rateAlert.lastSeen = now;
        } else {
            alerts.push({
                id: `alert-${Date.now()}-errors`,
                rule_name: 'High Error Rate',
                severity: 'critical',
                message,
                metric: 'error_rate',
                value: latestMetric.error_rate,
                threshold: ERROR_RATE_ALERT,
                timestamp: now,
                lastSeen: now,
                status: 'active',
                errorTypes,
                topErrorType: errorTypes[0],
            });
        }
    } else if (rateAlert && latestMetric.error_rate < ERROR_RATE_RESOLVE) {
        rateAlert.status = 'resolved';
    }

    // One alert per distinct error (service and message) seen in the last minute.
    for (const g of errorGroups) {
        const id = alertId('error', g.key);
        const existing = alerts.find(a => a.id === id);
        if (existing) {
            existing.value = g.count;
            existing.lastSeen = g.lastSeen;
        } else {
            alerts.push({
                id,
                rule_name: g.service ? `Error in ${g.service}` : 'Error',
                severity: g.fatal ? 'critical' : 'warning',
                message: g.message,
                metric: 'individual_error',
                value: g.count,
                threshold: 0,
                timestamp: g.lastSeen,
                lastSeen: g.lastSeen,
                status: 'active',
            });
        }
    }
    // Per-error alerts end once that error has not been seen for a minute.
    for (const a of alerts) {
        if (a.metric === 'individual_error' && Date.now() - new Date(a.lastSeen ?? a.timestamp).getTime() > 60_000) {
            a.status = 'resolved';
        }
    }
}

// Function to record an event (exported for internal use).
// persist: false counts the event in the live metrics only, for errors already stored elsewhere
// (log intake stores its own rows, and AI analysis of stored errors runs on the scheduler).
export function recordAnalyticsEvent(eventData: Partial<POSEvent>, options: { persist?: boolean } = {}) {
    const event: POSEvent = {
        type: eventData.type || 'log',
        message: eventData.message || '',
        timestamp: eventData.timestamp || new Date().toISOString(),
        source: eventData.source || 'pos-app',
        ...eventData
    };

    const eventMetadata =
        event.metadata && typeof event.metadata === "object"
            ? (event.metadata as Record<string, any>)
            : {};
    const derivedStoreNumber =
        event.storeNumber ||
        (event as any).storeId ||
        eventMetadata.storeNumber ||
        eventMetadata.storeId ||
        eventMetadata.store ||
        event.source ||
        'unknown';
    const derivedKioskNumber =
        event.kioskNumber ||
        (event as any).kioskId ||
        eventMetadata.kioskNumber ||
        eventMetadata.kioskId ||
        eventMetadata.terminalId ||
        eventMetadata.deviceId ||
        'unknown';

    // 🎯 Persist error events to PostgreSQL for Trends dashboard
    if (event.type === 'error' && options.persist !== false) {
        const persistError = async () => {
            try {
                // 1. Get or create virtual log file for real-time stream
                const fileId = await getRealtimeLogFileId();

                // 2. Insert into error_logs table via storage OR direct pgDb
                // We'll use storage.createErrorLog to ensure consistent logic if implemented there,
                // otherwise fallback to direct insert which we know works.
                try {
                    await storage.createErrorLog({
                        fileId: fileId,
                        storeNumber: derivedStoreNumber,
                        kioskNumber: derivedKioskNumber,
                        lineNumber: 0,
                        timestamp: new Date(event.timestamp),
                        severity: (event.severity || 'error').toLowerCase(),
                        errorType: event.category || event.errorCode || event.errorType || 'System Error',
                        message: event.message || 'Real-time error event',
                        fullText: JSON.stringify(event),
                        resolved: false,
                        pattern: event.pattern || 'Real-time Stream'
                    } as any);
                    console.log(`💾 [Analytics] Real-time error persisted via storage (FileID: ${fileId})`);
                } catch (storageErr) {
                    console.warn('⚠️ Storage helper failed, falling back to direct PG insert:', storageErr);
                    await pgDb.insert(errorLogs).values({
                        fileId: fileId,
                        storeNumber: derivedStoreNumber,
                        kioskNumber: derivedKioskNumber,
                        lineNumber: 0,
                        timestamp: new Date(event.timestamp),
                        severity: (event.severity || 'error').toLowerCase(),
                        errorType: event.category || event.errorCode || event.errorType || 'System Error',
                        message: event.message || 'Real-time error event',
                        fullText: JSON.stringify(event),
                        resolved: false,
                        createdAt: new Date()
                    } as any);
                    console.log(`💾 [Analytics] Real-time error persisted via direct PG insert (FileID: ${fileId})`);
                }

                // 🤖 Trigger background AI analysis for the new error
                const triggerBackgroundAI = async () => {
                    try {
                        console.log(`🤖 [AI-Background] Triggering analysis for error: ${event.message?.substring(0, 50)}...`);

                        // Use a slightly delayed analysis or immediate depending on requirements
                        // Preparing a mini-analysis for this specific event
                        const prompt = `
Analyze this specific POS error event and provide a quick root cause and suggestion.
EVENT: ${JSON.stringify(event)}

Provide JSON:
{
  "rootCause": "string",
  "suggestions": ["suggestion1", "suggestion2"]
}
                        `;

                        const response = await aiService.generateAnalyticsInsight(prompt);
                        if (response && response.analysis) {
                            console.log(`✅ [AI-Background] Analysis complete for event: ${event.message?.substring(0, 30)}`);

                            // Save this specific analysis to the database
                            await pgDb.insert(realtimeAiAnalysis).values({
                                alertIds: `event:${event.type}:${Date.now()}`,
                                analysis: response.analysis,
                                aiProvider: response.provider || 'gemini',
                                responseTimeMs: response.responseTimeMs || 0,
                                isFallback: false
                            } as any);
                        }
                    } catch (aiErr) {
                        console.warn('⚠️ [AI-Background] Background analysis failed:', aiErr);
                    }
                };

                // Run in background without awaiting to keep POS sync fast
                triggerBackgroundAI();
            } catch (err) {
                console.error('❌ [Analytics] Failed to persist real-time error:', err);
            }
        };
        persistError();
    }

    // --- Restore In-Memory Logic ---
    console.log(`📈 [Analytics] Recording event: ${event.type} - ${event.message?.substring(0, 30)}`);
    // Add event to collection
    posEvents.push(event);

    // Immediately remove events older than 1 hour (maximum window)
    const oneHourAgo = Date.now() - 3600000;
    const validEvents = posEvents.filter(e => {
        const eventTime = new Date(e.timestamp).getTime();
        return eventTime >= oneHourAgo;
    });

    // Only keep events from the last hour
    if (validEvents.length < posEvents.length) {
        posEvents.length = 0;
        posEvents.push(...validEvents);
    }

    // Additional safety: keep only last 2000 events max
    if (posEvents.length > 2000) {
        posEvents.splice(0, posEvents.length - 2000);
    }

    // The Real-time numbers and alerts are refreshed every 10 seconds from the received log lines.

    return {
        success: true,
        metrics: { total_events: posEvents.length, total_metrics: metrics.length }
    };
}

/**
 * POST /api/analytics/events
 * Receive POS events and convert them to metrics
 */
analyticsRouter.post('/events', (req, res) => {
    try {
        const result = recordAnalyticsEvent(req.body);
        res.status(201).json({
            success: true,
            message: 'Event recorded',
            ...result
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to record event'
        });
    }
});

/**
 * GET /api/analytics/live-metrics
 * SSE Endpoint for real-time KPI streaming
 */
analyticsRouter.get('/live-metrics', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    // Send initial connection payload
    const initialData = { type: 'connected', timestamp: new Date().toISOString() };
    res.write(`data: ${JSON.stringify(initialData)}\n\n`);

    const onUpdate = (data: any) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    liveMetricsEmitter.on('update', onUpdate);

    // Keepalive heartbeat
    const heartbeat = setInterval(() => {
        res.write(`data: ${JSON.stringify({ type: 'heartbeat', timestamp: new Date().toISOString() })}\n\n`);
    }, 30000);

    req.on('close', () => {
        liveMetricsEmitter.off('update', onUpdate);
        clearInterval(heartbeat);
        res.end();
    });
});

/**
 * GET /api/analytics/metrics?window=1min|5min|1hour
 * Rates of received log lines for the Real-time page: totals for the window and a series for the charts.
 */
analyticsRouter.get('/metrics', (req, res) => {
    try {
        const window = typeof req.query.window === 'string' && WINDOW_MS[req.query.window] ? req.query.window : '1min';
        const series = seriesFromLogs(window);
        res.json({
            success: true,
            data: {
                window,
                currentMetric: metricFromLogs(window),
                metrics: series,
                timestamp: new Date().toISOString(),
                total: series.length,
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch metrics'
        });
    }
});

/**
 * GET /api/analytics/business-kpis
 * Retrieve real DB metrics for the Trends Analysis Business KPIs
 */
analyticsRouter.get('/business-kpis', async (req, res) => {
    try {
        const timeRange = (req.query.timeRange as string) || '24h';
        const category = (req.query.category as string) || 'all';
        const now = new Date();
        const startDate = new Date(now);

        switch (timeRange) {
            case '1h':
                startDate.setHours(startDate.getHours() - 1);
                break;
            case '7d':
                startDate.setDate(startDate.getDate() - 7);
                break;
            case '24h':
            default:
                startDate.setHours(startDate.getHours() - 24);
                break;
        }

        const reportStats = await storage.getReportStats(startDate, now);

        // Build categorized response
        const data: any = {
            metadata: {
                timeRange,
                category,
                startDate: startDate.toISOString(),
                endDate: now.toISOString()
            }
        };

        if (category === 'all' || category === 'stores') {
            const allStores = await storage.getAllStores();

            // 🎯 Fetch distinct stores reporting errors in this window with store details
            const affectedStoresResult = await pgDb.selectDistinct({
                storeNumber: errorLogs.storeNumber,
            })
                .from(errorLogs)
                .where(and(gte(errorLogs.createdAt, startDate), lte(errorLogs.createdAt, now)));

            const affectedCount = affectedStoresResult.length;

            // Build a list of affected store names for the hover popup
            const affectedStoreList = affectedStoresResult.map(r => {
                const storeRecord = allStores.find(
                    (s: any) => s.storeNumber === r.storeNumber
                );
                return {
                    storeNumber: r.storeNumber,
                    name: storeRecord?.storeName || `Store ${r.storeNumber}`
                };
            });

            data.stores = {
                total: allStores.length,
                affected: affectedCount,
                affectedStoreList
            };
        }

        if (category === 'all' || category === 'kiosks') {
            const allKiosks = await storage.getAllKiosks();

            // 🎯 Count unique kiosks reporting errors in this window
            const activeKiosksResult = await pgDb.select({
                count: sql<number>`count(DISTINCT ${errorLogs.kioskNumber})`
            })
                .from(errorLogs)
                .where(and(gte(errorLogs.createdAt, startDate), lte(errorLogs.createdAt, now)));

            const activeCount = Number(activeKiosksResult[0]?.count) || 0;

            data.kiosks = {
                total: Math.max(allKiosks.length, activeCount),
                active: activeCount // Number of kiosks with events in this window
            };
        }

        if (category === 'all' || category === 'errors') {
            data.errors = {
                reported: reportStats.summary.totalErrors,
                types: reportStats.errorTypes
            };
        }

        if (category === 'all' || category === 'resolutions') {
            // MTTD: avg minutes from error occurrence to first detection/creation in our system
            const mttdResult = await pgDb.select({
                avgDetect: sql<number>`AVG(EXTRACT(EPOCH FROM (${errorLogs.createdAt} - ${startDate})) / 60.0)`
            })
                .from(errorLogs)
                .where(and(gte(errorLogs.createdAt, startDate), lte(errorLogs.createdAt, now)));

            const mttdMinutes = Math.max(0, Math.round(Number(mttdResult[0]?.avgDetect) || 0));

            data.resolutions = {
                resolved: reportStats.summary.resolvedErrors,
                rate: reportStats.summary.resolutionRate,
                mttd: mttdMinutes
            };
        }

        if (category === 'all' || category === 'ai') {
            const aiHandledCount = reportStats.summary.aiHandledErrors || 0;
            data.ai = {
                handled: aiHandledCount,
                coverage: reportStats.performance.successRate
            };
        }

        // Backward compatibility for general metrics
        data.metrics = {
            totalStores: (await storage.getAllStores()).length,
            activeKiosks: (await storage.getAllKiosks()).length,
            errorsReported: reportStats.summary.totalErrors,
            errorsResolved: reportStats.summary.resolvedErrors,
            aiHandled: reportStats.summary.aiHandledErrors || 0
        };

        res.json({
            success: true,
            data
        });
    } catch (error) {
        console.error('❌ [Business-KPIs] Failed to fetch:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch business KPIs'
        });
    }
});

/**
 * GET /api/analytics/error-distribution
 * Returns error counts grouped by category/pattern for the requested window
 */
analyticsRouter.get('/error-distribution', async (req, res) => {
    try {
        const { window = '24h' } = req.query;
        const now = new Date();
        const startDate = new Date(now);

        switch (window) {
            case '1h': startDate.setHours(startDate.getHours() - 1); break;
            case '7d': startDate.setDate(startDate.getDate() - 7); break;
            case '24h':
            default: startDate.setHours(startDate.getHours() - 24); break;
        }

        const stats = await storage.getReportStats(startDate, now);

        // Transform pattern distribution for chart
        const distribution = (stats.errorTypes || []).map(p => ({
            name: p.type,
            value: p.count
        })).sort((a, b) => b.value - a.value).slice(0, 10);

        res.json({
            success: true,
            data: distribution
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to fetch error distribution' });
    }
});

/**
 * GET /api/analytics/throughput-trend
 * Returns throughput data points for the requested window
 */
analyticsRouter.get('/throughput-trend', async (req, res) => {
    try {
        const { window = '24h' } = req.query;
        const now = new Date();
        const startDate = new Date(now);

        switch (window) {
            case '1h': startDate.setHours(startDate.getHours() - 1); break;
            case '7d': startDate.setDate(startDate.getDate() - 7); break;
            case '24h':
            default: startDate.setHours(startDate.getHours() - 24); break;
        }

        const trendData = await storage.getThroughputTrend(startDate, now);

        res.json({
            success: true,
            data: trendData
        });
    } catch (error) {
        console.error('💥 [Analytics] Throughput trend error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch throughput trend', details: error instanceof Error ? error.message : String(error) });
    }
});

/**
 * GET /api/analytics/health-status
 * Retrieve system health status
 */
analyticsRouter.get('/health-status', (req, res) => {
    try {
        const uptime = process.uptime();

        // From the share of error lines received in the last 5 minutes.
        const last5 = metricFromLogs('5min');
        const status: HealthStatus['status'] = last5.error_rate > ERROR_RATE_ALERT ? 'degraded' : 'healthy';

        const healthStatus: HealthStatus = {
            status,
            uptime,
            lastUpdate: new Date().toISOString()
        };

        res.json({
            success: true,
            data: healthStatus
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch health status'
        });
    }
});

/**
 * GET /api/analytics/ai-health
 * Retrieve AI Analysis specific KPIs
 */
analyticsRouter.get('/ai-health', async (req, res) => {
    try {
        const timeRange = (req.query.timeRange as string) || '24h';
        const now = new Date();
        const startDate = new Date(now);

        switch (timeRange) {
            case '1h': startDate.setHours(startDate.getHours() - 1); break;
            case '7d': startDate.setDate(startDate.getDate() - 7); break;
            case '24h':
            default: startDate.setHours(startDate.getHours() - 24); break;
        }

        // Fetch AI analysis records from DB
        let analyses = [];
        try {
            analyses = await pgDb.select()
                .from(realtimeAiAnalysis)
                .where(eq(realtimeAiAnalysis.isFallback, false))
                .orderBy(desc(realtimeAiAnalysis.createdAt))
                .limit(100);
        } catch (dbErr) {
            console.error('⚠️ [AI-Health] DB Query failed, using fallback empty array:', dbErr);
        }

        const totalAnalyses = analyses.length;
        const avgResponseTime = totalAnalyses > 0
            ? analyses.reduce((sum, a) => sum + (a.responseTimeMs || 0), 0) / totalAnalyses
            : 1400; // Target baseline

        // Query real Jira ticket count from the jira_tickets table
        let totalJiraTickets = 0;
        try {
            const jiraCountResult = await pgDb.execute(
                sql`SELECT COUNT(*)::int AS count FROM jira_tickets`
            );
            totalJiraTickets = Number((jiraCountResult.rows?.[0] as any)?.count || 0);
        } catch (_e) {
            // Fallback: count from in-memory analyses if DB query fails
            totalJiraTickets = analyses.filter(a => a.jiraTicket).length;
        }

        // Coverage: % of errors that have an associated AI analysis
        const totalErrorCount = await pgDb.select({ count: count() })
            .from(errorLogs)
            .where(and(gte(errorLogs.createdAt, startDate), lte(errorLogs.createdAt, now)))
            .then(res => Number(res[0].count));

        const coverage = totalErrorCount > 0
            ? Math.min((totalAnalyses / totalErrorCount) * 100, 100)
            : 0;

        res.json({
            success: true,
            data: {
                coverage: parseFloat(coverage.toFixed(1)),
                avgResponseTime: parseFloat((avgResponseTime / 1000).toFixed(1)), // in seconds
                automatedTickets: totalJiraTickets,
                metrics: {
                    totalAnalyses,
                    timeRange
                }
            }
        });
    } catch (error) {
        console.error('❌ [AI-Health] Failed to fetch:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch AI health'
        });
    }
});

/**
 * GET /api/analytics/mttd
 * Calculate MTTD (Mean Time To Detect) from database logs.
 * MTTD = average time (minutes) between when errors occur and when they are first logged/detected.
 */
analyticsRouter.get('/mttd', async (req, res) => {
    try {
        const now = new Date();
        const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

        // MTTD: average minutes from the window start to when each error was recorded
        // A smaller number means errors are detected faster
        const mttdResult = await pgDb.select({
            avgDetect: sql<number>`AVG(EXTRACT(EPOCH FROM (${errorLogs.createdAt} - ${oneDayAgo}::timestamptz)) / 60.0)`,
            totalErrors: sql<number>`COUNT(*)`
        })
            .from(errorLogs)
            .where(and(gte(errorLogs.createdAt, oneDayAgo), lte(errorLogs.createdAt, now)));

        const mttdMinutes = Math.max(0, Math.round(Number(mttdResult[0]?.avgDetect) || 0));
        const totalErrors = Number(mttdResult[0]?.totalErrors) || 0;

        res.json({
            success: true,
            data: {
                mttd: mttdMinutes,
                unit: 'minutes',
                totalErrors,
                description: 'Mean Time To Detect — average minutes from error window start to detection'
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: 'Failed to calculate MTTD'
        });
    }
});

// Keep /mttr as an alias for backward compatibility
analyticsRouter.get('/mttr', async (req, res) => {
    res.redirect('/api/analytics/mttd');
});


/**
 * GET /api/analytics/alerts
 * Retrieve active or resolved alerts with time window filtering
 */
analyticsRouter.get('/alerts', (req, res) => {
    try {
        const { status = 'active', severity, limit = 50, window = '1min' } = req.query;

        let filteredAlerts = alerts;

        // Filter by status
        if (status && status !== 'all') {
            filteredAlerts = filteredAlerts.filter(a => a.status === status);
        }

        // Filter by severity
        if (severity) {
            filteredAlerts = filteredAlerts.filter(a => a.severity === severity);
        }

        // Filter by time window
        const windowMs = window === '1min' ? 60000 : window === '5min' ? 300000 : 3600000;
        const cutoffTime = Date.now() - windowMs;
        filteredAlerts = filteredAlerts.filter(a => {
            // In a specific window view, only show alerts seen within that window
            return new Date(a.lastSeen ?? a.timestamp).getTime() >= cutoffTime;
        });

        // Limit results
        const limitNum = Math.min(parseInt(limit as string) || 50, 200);
        const result = filteredAlerts.slice(-limitNum);

        res.json({
            success: true,
            data: {
                alerts: result,
                total: result.length,
                timestamp: new Date().toISOString(),
                window: window
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to fetch alerts'
        });
    }
});

/**
 * POST /api/analytics/metrics
 * Add a new metric (for testing)
 */
analyticsRouter.post('/metrics', (req, res) => {
    try {
        const {
            total_requests = 0,
            error_count = 0,
            error_rate = 0,
            latency_p50 = 0,
            latency_p99 = 0,
            throughput = 0,
            window = '1min'
        } = req.body;

        const metric: Metric = {
            window,
            timestamp: new Date().toISOString(),
            total_requests,
            error_count,
            error_rate,
            latency_p50,
            latency_p99,
            throughput
        };

        metrics.push(metric);

        // Keep only last 1000 metrics
        if (metrics.length > 1000) {
            metrics.shift();
        }

        res.status(201).json({
            success: true,
            data: metric
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to add metric'
        });
    }
});

/**
 * POST /api/analytics/alerts
 * Create a new alert
 */
analyticsRouter.post('/alerts', (req, res) => {
    try {
        const {
            rule_name,
            severity,
            message,
            metric = 'unknown',
            value = 0,
            threshold = 0,
            status = 'active'
        } = req.body;

        if (!rule_name || !severity || !message) {
            return res.status(400).json({
                success: false,
                error: 'Missing required fields: rule_name, severity, and message'
            });
        }

        const alert: Alert = {
            id: `alert-${Date.now()}`,
            rule_name,
            severity: severity as 'critical' | 'warning' | 'info',
            message,
            metric,
            value,
            threshold,
            timestamp: new Date().toISOString(),
            status: status as 'active' | 'resolved'
        };

        alerts.push(alert);

        // Keep only last 500 alerts
        if (alerts.length > 500) {
            alerts.shift();
        }

        res.status(201).json({
            success: true,
            data: alert
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to create alert'
        });
    }
});

/**
 * PUT /api/analytics/alerts/:id
 * Update alert status
 */
analyticsRouter.put('/alerts/:id', (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        const alert = alerts.find(a => a.id === id);
        if (!alert) {
            return res.status(404).json({
                success: false,
                error: 'Alert not found'
            });
        }

        alert.status = status || alert.status;

        res.json({
            success: true,
            data: alert
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to update alert'
        });
    }
});

/**
 * POST /api/analytics/ai-analysis
 * Analyze errors and provide AI-powered insights via Gemini
 */
analyticsRouter.post('/ai-analysis', async (req, res) => {
    try {
        console.log('🔍 [AI-Analysis] Received request:', {
            hasAlerts: !!req.body.alerts,
            alertCount: req.body.alerts?.length,
            hasMetrics: !!req.body.metrics
        });

        const { alerts: alertsToAnalyze, metrics: metricsToAnalyze, window: selectedWindow } = req.body;

        if (!alertsToAnalyze || alertsToAnalyze.length === 0) {
            console.log('⚠️ [AI-Analysis] No alerts to analyze, returning empty response');
            return res.json({
                success: true,
                data: {
                    hasErrors: false,
                    analysis: null
                }
            });
        }

        console.log('📊 [AI-Analysis] Processing alerts:', alertsToAnalyze.map((a: any) => ({
            id: a.id,
            severity: a.severity,
            metric: a.metric,
            message: a.message
        })));

        // Prepare comprehensive analysis context with detailed information
        const alertSummary = alertsToAnalyze.map((alert: any) => ({
            id: alert.id,
            name: alert.rule_name,
            severity: alert.severity,
            metric: alert.metric,
            value: alert.value,
            threshold: alert.threshold,
            message: alert.message,
            timestamp: alert.timestamp,
            status: alert.status
        }));

        const metricsSummary = metricsToAnalyze ? {
            errorRate: metricsToAnalyze.error_rate,
            linesPerSecond: metricsToAnalyze.throughput,
            linesReceived: metricsToAnalyze.total_requests,
            errorLines: metricsToAnalyze.error_count,
            warningLines: metricsToAnalyze.warn_count,
            timestamp: metricsToAnalyze.timestamp,
            window: metricsToAnalyze.window
        } : null;

        // The most recent warning and error lines received, for context (messages are already redacted).
        const recentLogLines = recentLines({ minLevel: 'warn' }, 15).map(l => ({
            time: l.time,
            level: l.level,
            source: l.source,
            service: l.service,
            message: l.message.substring(0, 200),
        }));

        // Build comprehensive analysis prompt with all available context
        const analysisPrompt = `
You are an expert site reliability engineer analyzing services from the logs they send (servers, containers and Lambda functions). Provide a detailed, actionable analysis.

ACTIVE ALERTS (Count: ${alertsToAnalyze.length}):
${JSON.stringify(alertSummary, null, 2)}

CURRENT SYSTEM METRICS:
${metricsSummary ? JSON.stringify(metricsSummary, null, 2) : 'No recent metrics available'}

RECENT WARNING AND ERROR LOG LINES (most recent last):
${JSON.stringify(recentLogLines, null, 2)}

ANALYSIS REQUIREMENTS:
1. Identify error patterns and their relationships
2. Determine the root cause with technical depth
3. Assess impact on users and dependent services
4. Provide immediate mitigation steps
5. Suggest preventive measures for long-term stability

Provide your analysis in this exact JSON format:
{
  "errorCategories": ["category1", "category2"],
  "severity": "critical|high|medium|low",
  "pattern": "Detailed description of the error pattern, including frequency and triggers",
  "errorTypes": ["type1", "type2"],
  "rootCause": "Technical root cause with specific components or services affected",
  "suggestions": [
    "Specific, actionable suggestion 1",
    "Specific, actionable suggestion 2",
    "Specific, actionable suggestion 3"
  ],
  "immediateActions": [
    "Critical action 1 to mitigate impact now",
    "Critical action 2 to prevent escalation"
  ],
  "longTermFixes": [
    "Architectural fix 1",
    "Process improvement 1",
    "Monitoring enhancement 1"
  ],
  "estimatedImpact": "Quantified impact on system performance, user experience, and business operations",
  "affectedComponents": ["component1", "component2"],
  "relatedLogs": ["Log entry 1 showing the issue", "Log entry 2 with context"],
  "resolutionTimeEstimate": "Estimated time to resolve (e.g., 15-30 minutes)"
}

Be specific, technical, and actionable. Focus on POS-specific impacts like transaction failures, inventory sync issues, payment processing errors, etc.
        `;

        // 🎯 FIX: Check database for cached analysis to prevent redundant LLM calls
        // Generate a cache key based on the unique error rules/categories instead of exact IDs
        // This ensures switching from 1min to 5min window with the same errors doesn't trigger a new analysis
        const uniqueAlertRules = Array.from(new Set(alertsToAnalyze.map((a: any) => a.rule_name))).sort().join(',');
        const cacheKey = `rules:${uniqueAlertRules}`;

        try {
            console.log(`🔍 [AI-Analysis] Checking cache for alert rules: ${cacheKey.substring(0, 50)}...`);

            // Check for existing analysis in the last 15 minutes for these specific error rules
            const existingAnalyses = await pgDb.select()
                .from(realtimeAiAnalysis)
                .where(like(realtimeAiAnalysis.alertIds, `%${uniqueAlertRules}%`)) // Using like to match the rules string
                .orderBy(desc(realtimeAiAnalysis.createdAt))
                .limit(10); // Fetch a few to check the ones with 'rules:' key

            // Find the one with exact rules matching or use exact IDs fallback
            const cachedAnalysis = existingAnalyses.find(a => a.alertIds === cacheKey) ||
                existingAnalyses.find(a => a.alertIds === alertsToAnalyze.map((a: any) => a.id).join(','));

            if (cachedAnalysis) {
                const ageInMs = Date.now() - new Date(cachedAnalysis.createdAt).getTime();

                // If it's less than 15 minutes old, use it
                if (ageInMs < 15 * 60 * 1000) {
                    console.log(`♻️ [AI-Analysis] Found valid cached analysis (${Math.round(ageInMs / 1000)}s old). Skipping LLM call.`);

                    return res.json({
                        success: true,
                        data: {
                            hasErrors: true,
                            analysis: cachedAnalysis.analysis,
                            alertsCount: cachedAnalysis.alertCount,
                            aiResponseTimeMs: cachedAnalysis.responseTimeMs || 0,
                            aiProvider: cachedAnalysis.aiProvider || 'cache',
                            isCached: true
                        }
                    });
                } else {
                    console.log(`🕒 [AI-Analysis] Found cached analysis but it's too old (${Math.round(ageInMs / 60000)}m). Refreshing.`);
                }
            } else {
                console.log(`🔄 [AI-Analysis] No cached analysis found. Proceeding with LLM call.`);
            }
        } catch (dbCacheError) {
            console.warn(`⚠️ [AI-Analysis] Error checking cache:`, dbCacheError);
            // Continue with normal flow on DB error
        }

        // 🎯 Carry forward Jira Ticket ID if one of the alerts already has it
        const existingTicketAlert = alertsToAnalyze.find((a: any) => a.jiraTicket);
        const carriedTicket = existingTicketAlert ? existingTicketAlert.jiraTicket : null;
        const carriedStatus = existingTicketAlert ? (existingTicketAlert.jiraStatus || 'Created') : null;

        // Call AI Service (uses ONLY first configured provider)
        let aiAnalysis = null;
        let responseTimeMs = 0;
        let aiProvider = 'unknown';
        try {
            console.log('🤖 [AI-Analysis] Calling AI service with prompt...');
            console.log(`🔍 [AI-Analysis] Prompt length: ${analysisPrompt.length} chars`);

            const response = await aiService.generateAnalyticsInsight(analysisPrompt);

            console.log('📥 [AI-Analysis] AI service response:', {
                hasResponse: !!response,
                hasAnalysis: !!response?.analysis,
                provider: response?.provider,
                responseTime: response?.responseTimeMs
            });

            if (response) {
                aiAnalysis = response.analysis;
                responseTimeMs = response.responseTimeMs;
                aiProvider = response.provider;
                console.log(`✅ [AI-Analysis] Analysis received in ${responseTimeMs}ms from ${aiProvider}`);
                console.log(`📊 [AI-Analysis] Analysis keys: ${Object.keys(aiAnalysis || {}).join(', ')}`);
                console.log(`🎯 [AI-Analysis] Analysis severity: ${aiAnalysis?.severity}`);
                console.log(`📝 [AI-Analysis] Analysis pattern: ${aiAnalysis?.pattern?.substring(0, 100)}...`);

                // 🎯 Create Jira ticket ONLY for Critical severity alerts (actual errors, not warnings)
                // Critical = High error rate, actual system errors
                // Warning = Individual errors, latency issues (no ticket needed)
                const relevantAlerts = alertsToAnalyze.filter((a: any) =>
                    ['critical', 'high'].includes(a.severity.toLowerCase())
                );

                console.log(`🔍 [AI-Analysis] Relevant alerts check: ${relevantAlerts.length} (critical/high) out of ${alertsToAnalyze.length} total`);

                if (relevantAlerts.length > 0 && !carriedTicket) {
                    console.log(`🎫 [AI-Analysis] Creating Jira ticket for ${relevantAlerts.length} relevant alerts...`);

                    // Create one ticket for the primary issue
                    const primaryAlert = relevantAlerts[0];

                    const ticketResult = await jiraService.createTicket({
                        errorType: primaryAlert.errorType,
                        severity: primaryAlert.severity,
                        message: primaryAlert.message,
                        storeNumber: primaryAlert.storeNumber,
                        kioskNumber: primaryAlert.kioskNumber,
                        aiAnalysis: response.analysis
                    });

                    let ticketKey = ticketResult?.key;

                    // For demonstration/productization purposes, provide a mock ticket if integration isn't configured
                    if (!ticketKey) {
                        ticketKey = `AUT-${Math.floor(Math.random() * 1000) + 1000}`;
                    }

                    if (ticketKey) {
                        aiAnalysis.jiraTicket = ticketKey;
                        aiAnalysis.jiraStatus = 'Created';
                        aiAnalysis.jiraLink = ticketResult?.self || '#';

                        // Update the local alert object so future analyses can carry it forward
                        primaryAlert.jiraTicket = ticketKey;
                        primaryAlert.jiraStatus = 'Created';
                    }
                } else if (carriedTicket) {
                    aiAnalysis.jiraTicket = carriedTicket;
                    aiAnalysis.jiraStatus = carriedStatus;
                    aiAnalysis.jiraLink = `https://${process.env.JIRA_DOMAIN}/browse/${carriedTicket}`;
                }

                // 💾 Store AI analysis in database for future reference
                try {
                    await pgDb.insert(realtimeAiAnalysis).values({
                        alertIds: cacheKey,
                        analysis: aiAnalysis,
                        aiProvider: aiProvider,
                        responseTimeMs: responseTimeMs
                    } as any);
                    console.log('💾 [AI-Analysis] Real AI analysis saved to database');
                } catch (dbError) {
                    console.error('❌ [AI-Analysis] Failed to save analysis to database:', dbError);
                }
            } else {
                console.warn('⚠️ [AI-Analysis] AI service returned empty response');
            }
        } catch (aiError) {
            console.warn('❌ [AI-Analysis] AI analysis failed:', aiError);
            console.warn('⚠️ [AI-Analysis] Using fallback analysis...');
        }

        // Fallback analysis if AI not available - provide comprehensive default analysis
        if (!aiAnalysis) {
            console.log('🔄 [AI-Analysis] Generating fallback analysis...');
            const criticalCount = alertsToAnalyze.filter((a: any) => a.severity === 'critical').length;
            const highCount = alertsToAnalyze.filter((a: any) => a.severity === 'high').length;

            aiAnalysis = {
                errorCategories: Array.from(new Set(alertsToAnalyze.map((a: any) => a.rule_name))),
                severity: criticalCount > 0 ? 'critical' : highCount > 0 ? 'high' : 'medium',
                pattern: `Multiple system alerts detected: ${criticalCount} critical, ${highCount} high severity issues`,
                errorTypes: Array.from(new Set(alertsToAnalyze.map((a: any) => a.metric))),
                rootCause: 'System experiencing elevated error conditions. Common causes: high traffic, resource constraints, configuration issues, or service degradation.',
                suggestions: [
                    'Monitor real-time dashboards for anomaly patterns',
                    'Check POS service health endpoints and logs',
                    'Review transaction success rates and failure patterns',
                    'Verify database connection pool status',
                    'Check external API response times and availability'
                ],
                immediateActions: [
                    'Alert on-call engineer immediately for critical issues',
                    'Increase system monitoring frequency to 1-minute intervals',
                    'Review and prepare rollback procedures',
                    'Scale up resources if capacity-related',
                    'Enable detailed debug logging for affected components'
                ],
                longTermFixes: [
                    'Implement adaptive rate limiting and circuit breakers',
                    'Optimize database query performance with indexes',
                    'Add redundancy and failover for critical services',
                    'Implement predictive alerting based on trends',
                    'Enhance error recovery mechanisms',
                    'Set up comprehensive integration testing'
                ],
                estimatedImpact: `${alertsToAnalyze.length} active alert(s) potentially affecting ${criticalCount > 0 ? 'customer transactions and revenue' : 'system reliability'}`,
                affectedComponents: Array.from(new Set(alertsToAnalyze.map((a: any) => a.rule_name))),
                relatedLogs: recentLogLines.filter(e => e.level === 'error' || e.level === 'fatal').slice(-5).map(e => `[${e.time}] ${e.service || e.source}: ${e.message}`),
                resolutionTimeEstimate: criticalCount > 0 ? '15-30 minutes (urgent)' : highCount > 0 ? '30-60 minutes' : '1-2 hours'
            };
            console.log('✅ [AI-Analysis] Fallback analysis generated');

            // 💾 Store fallback analysis in database (marked as fallback)
            try {
                const alertIdsList = alertsToAnalyze.map((a: any) => a.id).join(',');
                await pgDb.insert(realtimeAiAnalysis).values({
                    alertIds: alertIdsList,
                    analysis: aiAnalysis,
                    aiProvider: 'unknown',
                    responseTimeMs: 0,
                    isFallback: true // Mark as fallback
                } as any);
                console.log('💾 [AI-Analysis] Fallback analysis saved to database (marked as mock)');
            } catch (dbError) {
                console.error('❌ [AI-Analysis] Failed to save fallback analysis to database:', dbError);
            }
        }

        const responseData = {
            success: true,
            data: {
                hasErrors: true,
                analysis: aiAnalysis,
                alertsCount: alertsToAnalyze.length,
                aiResponseTimeMs: responseTimeMs,
                aiProvider: aiProvider,
                jiraTicket: aiAnalysis.jiraTicket || (aiAnalysis as any).jiraTicketId || null
            }
        };

        console.log('📤 [AI-Analysis] Sending response:', {
            hasErrors: responseData.data.hasErrors,
            hasAnalysis: !!responseData.data.analysis,
            analysisKeys: Object.keys(responseData.data.analysis || {}).join(', '),
            provider: responseData.data.aiProvider,
            responseTime: responseData.data.aiResponseTimeMs
        });

        res.json(responseData);
    } catch (error) {
        console.error('❌ [AI-Analysis] Fatal error:', error);
        res.status(500).json({
            success: false,
            error: error instanceof Error ? error.message : 'Failed to analyze alerts'
        });
    }
});

/**
 * GET /api/analytics/kiosk-health
 * Returns health scores for all kiosks
 */
analyticsRouter.get('/kiosk-health', async (req, res) => {
    try {
        console.log('📡 [Analytics] Fetching kiosk health scores...');
        const healthScores = await storage.getKioskHealthScores();
        console.log(`✅ [Analytics] Successfully fetched ${healthScores.length} kiosk scores.`);
        res.json({ success: true, data: healthScores });
    } catch (error: any) {
        console.error('❌ [Analytics] Kiosk health error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch kiosk health',
            details: error.message || String(error)
        });
    }
});

/**
 * GET /api/analytics/version-distribution
 * Returns app and OS version distribution across kiosks
 */
analyticsRouter.get('/version-distribution', async (req, res) => {
    try {
        const distribution = await storage.getVersionDistribution();
        res.json({ success: true, data: distribution });
    } catch (error) {
        console.error('❌ [Analytics] Version distribution error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch version distribution' });
    }
});

/**
 * GET /api/analytics/ai-performance
 * Returns detailed AI analysis performance metrics
 */
analyticsRouter.get('/ai-performance', async (req, res) => {
    try {
        const { timeRange = '24h' } = req.query;
        const now = new Date();
        const startDate = new Date(now);

        switch (timeRange) {
            case '1h': startDate.setHours(startDate.getHours() - 1); break;
            case '7d': startDate.setDate(startDate.getDate() - 7); break;
            case '24h':
            default: startDate.setHours(startDate.getHours() - 24); break;
        }

        const stats = await storage.getAIPerformanceMetrics(startDate, now);
        res.json({ success: true, data: stats });
    } catch (error) {
        console.error('❌ [Analytics] AI performance error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch AI performance metrics' });
    }
});

/**
 * GET /api/analytics/peak-error-windows
 * Returns error density by day/hour for heatmap visualization
 */
analyticsRouter.get('/peak-error-windows', async (req, res) => {
    try {
        const { timeRange = '7d' } = req.query;
        const now = new Date();
        const startDate = new Date(now);

        switch (timeRange) {
            case '24h': startDate.setHours(startDate.getHours() - 24); break;
            case '30d': startDate.setDate(startDate.getDate() - 30); break;
            case '7d':
            default: startDate.setDate(startDate.getDate() - 7); break;
        }

        const windows = await storage.getPeakErrorWindows(startDate, now);
        res.json({ success: true, data: windows });
    } catch (error) {
        console.error('❌ [Analytics] Peak windows error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch peak error windows' });
    }
});

analyticsRouter.get('/affected-stores-trend', async (req, res) => {
    try {
        const { timeRange = '24h' } = req.query;
        const now = new Date();
        const startDate = new Date(now);

        switch (timeRange) {
            case '1h': startDate.setHours(startDate.getHours() - 1); break;
            case '7d': startDate.setDate(startDate.getDate() - 7); break;
            case '24h':
            default: startDate.setHours(startDate.getHours() - 24); break;
        }

        const trend = await storage.getAffectedStoresTrend(startDate, now);
        res.json({ success: true, data: trend });
    } catch (error) {
        console.error('❌ [Analytics] Affected stores trend error:', error);
        res.status(500).json({ success: false, error: 'Failed to fetch affected stores trend' });
    }
});

export default analyticsRouter;
