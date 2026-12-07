/**
 * Enhanced Jira Integration Service
 * Handles automatic ticket creation and management in Jira Cloud
 * Integrates with StackLens AI error detection system
 * Now supports per-user JIRA configuration and ticket tracking
 */

import axios, { AxiosInstance } from "axios";
import { db } from "../database/db.js";
import { jiraIntegrationConfig, jiraTickets } from "@shared/postgres-schema";
import { eq, and, desc, gt, ne, like, sql } from "drizzle-orm";

export interface JiraTicketData {
    errorType: string;
    severity: string;
    message: string;
    storeNumber?: string;
    kioskNumber?: string;
    mlConfidence?: number;
    errorDetails?: Record<string, unknown>;
    fileId?: number;
    automationId?: number;
    aiAnalysis?: any;
    title?: string;
    description?: string;
}

export interface JiraCreateResponse {
    id: string;
    key: string;
    self: string;
}

interface JiraRichDescription {
    type: string;
    version: number;
    content: any[];
}

export interface JiraConfig {
    userId: number;
    host: string;
    projectKey: string;
    userEmail: string;
    apiToken: string;
    isActive?: boolean;
}

export class JiraIntegrationService {
    private defaultClient?: AxiosInstance;
    private defaultConfigured: boolean = false;
    private defaultHost: string = "";
    private defaultProjectKey: string = "";

    constructor() {
        // Initialize default configuration from environment variables
        const host = process.env.JIRA_HOST || (process.env.JIRA_DOMAIN ? `https://${process.env.JIRA_DOMAIN}` : "");
        const projectKey = process.env.JIRA_PROJECT_KEY || "";
        const userEmail = process.env.JIRA_USER_EMAIL || process.env.JIRA_EMAIL || "";
        const apiToken = process.env.JIRA_API_TOKEN || "";

        if (host && projectKey && userEmail && apiToken) {
            this.defaultHost = host;
            this.defaultProjectKey = projectKey;
            this.defaultConfigured = true;

            this.defaultClient = axios.create({
                baseURL: `${host}/rest/api/3`,
                auth: {
                    username: userEmail,
                    password: apiToken,
                },
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json",
                },
            });

            console.log(`[JiraIntegrationService] Default configuration loaded from environment`);
        } else {
            console.log(`[JiraIntegrationService] No default configuration found. Per-user configs required.`);
        }
    }

    private isMissingColumnError(error: unknown, columnName: string): boolean {
        if (!error || typeof error !== "object") {
            return false;
        }

        const code = (error as any).code;
        const message = String((error as any).message || "");
        return code === "42703" && message.includes(columnName);
    }

    private extractRows(result: unknown): any[] {
        if (Array.isArray(result)) {
            return result;
        }

        if (result && typeof result === "object" && Array.isArray((result as any).rows)) {
            return (result as any).rows;
        }

        return [];
    }

    // ==================== CONFIGURATION MANAGEMENT ====================

    /**
     * Save or update JIRA configuration for a user
     */
    async saveConfig(config: JiraConfig): Promise<void> {
        console.log(`[JiraIntegrationService] Saving config for user ${config.userId}`, { 
            host: config.host, 
            projectKey: config.projectKey, 
            userEmail: config.userEmail,
            hasApiToken: !!config.apiToken
        });

        try {
            const existing = await this.getConfig(config.userId);

            if (existing) {
                console.log(`[JiraIntegrationService] Updating existing config for user ${config.userId}`);
                const updateData: any = {
                    jiraHost: config.host,
                    jiraProjectKey: config.projectKey,
                    jiraUserEmail: config.userEmail,
                    isActive: config.isActive ?? true,
                    updatedAt: new Date(),
                };
                
                // Only update token if provided
                if (config.apiToken) {
                    updateData.jiraApiToken = config.apiToken;
                }

                await db
                    .update(jiraIntegrationConfig)
                    .set(updateData)
                    .where(eq(jiraIntegrationConfig.userId, config.userId));
            } else {
                console.log(`[JiraIntegrationService] Creating new config for user ${config.userId}`);
                await db.insert(jiraIntegrationConfig).values({
                    userId: config.userId,
                    jiraHost: config.host,
                    jiraProjectKey: config.projectKey,
                    jiraUserEmail: config.userEmail,
                    jiraApiToken: config.apiToken || "",
                    isActive: config.isActive ?? true,
                } as any);
            }
            console.log(`[JiraIntegrationService] Config saved successfully for user ${config.userId}`);
        } catch (error) {
            console.error(`[JiraIntegrationService] Error in saveConfig:`, error);
            throw error;
        }
    }

    /**
     * Get JIRA configuration for a user
     */
    async getConfig(userId: number) {
        const [config] = await db
            .select()
            .from(jiraIntegrationConfig)
            .where(eq(jiraIntegrationConfig.userId, userId))
            .limit(1);

        return config;
    }

    /**
     * Get all active JIRA configurations
     */
    async listConfigs() {
        return await db
            .select()
            .from(jiraIntegrationConfig)
            .where(eq(jiraIntegrationConfig.isActive, true));
    }

    /**
     * Delete JIRA configuration for a user
     */
    async deleteConfig(userId: number): Promise<boolean> {
        await db
            .delete(jiraIntegrationConfig)
            .where(eq(jiraIntegrationConfig.userId, userId));
        return true;
    }

    /**
     * Create an Axios client for a specific user's configuration
     */
    private async getClientForUser(userId: number): Promise<{ client: AxiosInstance; projectKey: string; host: string } | null> {
        const config = await this.getConfig(userId);

        if (!config || !config.isActive) {
            return null;
        }

        const client = axios.create({
            baseURL: `${config.jiraHost}/rest/api/3`,
            auth: {
                username: config.jiraUserEmail,
                password: config.jiraApiToken,
            },
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
            },
        });

        return {
            client,
            projectKey: config.jiraProjectKey,
            host: config.jiraHost,
        };
    }

    private async getClientContext(userId?: number): Promise<{ client: AxiosInstance; projectKey: string; host: string }> {
        if (userId) {
            const userClient = await this.getClientForUser(userId);
            if (!userClient) {
                throw new Error(`No active JIRA configuration found for user ${userId}`);
            }
            return userClient;
        }

        if (!this.defaultConfigured || !this.defaultClient) {
            throw new Error("Jira integration not configured. Please set JIRA_* environment variables or configure per-user.");
        }

        return {
            client: this.defaultClient,
            projectKey: this.defaultProjectKey,
            host: this.defaultHost,
        };
    }

    async testConnection(userId?: number) {
        const { client, projectKey, host } = await this.getClientContext(userId);
        const response = await client.get("/myself");
        return {
            accountId: response.data?.accountId,
            displayName: response.data?.displayName,
            emailAddress: response.data?.emailAddress,
            projectKey,
            host,
        };
    }

    // ==================== TICKET MANAGEMENT ====================

    /**
     * Create a new Jira ticket
     * @param userId - User ID to use their JIRA config, or undefined to use default
     */
    async createTicket(data: JiraTicketData, userId?: number): Promise<JiraCreateResponse> {
        let client: AxiosInstance;
        let projectKey: string;
        let host: string;

        if (userId) {
            const userClient = await this.getClientForUser(userId);
            if (!userClient) {
                throw new Error(`No active JIRA configuration found for user ${userId}`);
            }
            client = userClient.client;
            projectKey = userClient.projectKey;
            host = userClient.host;
        } else {
            if (!this.defaultConfigured || !this.defaultClient) {
                throw new Error("Jira integration not configured. Please set JIRA_* environment variables or configure per-user.");
            }
            client = this.defaultClient;
            projectKey = this.defaultProjectKey;
            host = this.defaultHost;
        }

        // Check for existing ticket
        const existingTicket = await this.findExistingTicket(data.errorType, data.storeNumber, userId);
            if (existingTicket) {
                console.log(`[JiraIntegrationService] Ticket already exists: ${existingTicket.ticketKey}. Updating...`);
                await this.updateTicket(existingTicket.ticketKey, data, userId);
                return { id: existingTicket.jiraId ?? existingTicket.ticketKey, key: existingTicket.ticketKey, self: `${host}/browse/${existingTicket.ticketKey}` };
            }

        const priority = this.mapSeverityToPriority(data.severity, data.aiAnalysis?.severity);

        // Build summary: AI analysis error types > data.title > message
        const primaryErrorType = data.aiAnalysis?.errorTypes?.[0] || data.errorType || '';
        const severityPrefix = data.severity.toUpperCase();
        const ticketSummary = data.title ||
            (primaryErrorType
                ? `[${severityPrefix}] ${primaryErrorType}: ${data.message.substring(0, 100)}`
                : `[${severityPrefix}] ${data.errorType}: ${data.message.substring(0, 100)}`);

        // Build rich description
        const descriptionObj = data.aiAnalysis
            ? this.buildRichDescription(data, data.aiAnalysis)
            : {
                version: 1,
                type: "doc",
                content: [{
                    type: "paragraph",
                    content: [{ type: "text", text: data.description || this.formatDescription(data) }]
                }]
            };

        // Labels
        const labels = this.buildLabels(data, data.aiAnalysis);

        try {
            const response = await client.post<JiraCreateResponse>("/issue", {
                fields: {
                    project: { key: projectKey },
                    summary: ticketSummary.substring(0, 255),
                    description: descriptionObj,
                    issuetype: { name: "Task" }, // Default to Task for AI generated
                    priority: { name: priority },
                    labels: labels,
                },
            });

            const ticket = response.data;

            // Persisting the local tracking row is useful, but a schema mismatch
            // should not make the already-created Jira issue look like a failure.
            try {
                await this.saveTicket({
                    jiraKey: ticket.key,
                    jiraId: ticket.id,
                    errorType: data.errorType,
                    severity: data.severity,
                    message: data.message,
                    storeNumber: data.storeNumber,
                    kioskNumber: data.kioskNumber,
                    mlConfidence: data.mlConfidence,
                    errorDetails: data.errorDetails,
                    fileId: data.fileId,
                    automationId: data.automationId,
                    status: "open",
                    priority: priority,
                    createdBy: userId || 1, // Default to system user if no userId
                });
            } catch (saveError) {
                console.error("[JiraIntegrationService] Jira issue created but local ticket persistence failed:", saveError);
                try {
                    await client.delete(`/issue/${ticket.key}`);
                    console.warn(`[JiraIntegrationService] Deleted Jira issue ${ticket.key} after local persistence failed`);
                } catch (deleteError) {
                    console.error(`[JiraIntegrationService] Failed to delete Jira issue ${ticket.key} after local persistence failed:`, deleteError);
                }
                throw saveError;
            }

            console.log(`[JiraIntegrationService] Created ticket: ${ticket.key}`);
            return {
                id: ticket.id,
                key: ticket.key,
                self: `${host}/browse/${ticket.key}`,
            };
        } catch (error: any) {
            if (axios.isAxiosError(error)) {
                const errorMsg = error.response?.data?.errorMessages?.join(", ") || error.message;
                console.error(`[JiraIntegrationService] Failed to create ticket: ${errorMsg}`);
                throw new Error(`Jira ticket creation failed: ${errorMsg}`);
            }
            throw error;
        }
    }

    /**
     * Find existing ticket in database
     */
    async findExistingTicket(errorType: string, _storeNumber?: string, userId?: number): Promise<any | null> {
        const duplicateWindowHours = this.getDuplicateWindowHours();
        const duplicateSince = duplicateWindowHours > 0
            ? new Date(Date.now() - duplicateWindowHours * 60 * 60 * 1000)
            : null;

        try {
            const conditions = [
                like(jiraTickets.title, `%${errorType}%`),
                ne(jiraTickets.status, "closed"),
                ne(jiraTickets.status, "resolved"),
                ne(jiraTickets.status, "done"),
            ];

            if (duplicateSince) {
                conditions.push(gt(jiraTickets.detectedAt, duplicateSince));
            }

            if (userId) {
                conditions.push(eq(jiraTickets.createdBy, userId));
            }

            const existing = await db
                .select()
                .from(jiraTickets)
                .where(and(...conditions))
                .limit(1);

            return existing[0] || null;
        } catch (error) {
            if (this.isMissingColumnError(error, "created_by")) {
                console.warn("[JiraIntegrationService] jira_tickets.created_by is missing, using compatibility lookup");
                const result = await db.execute(sql`
                    SELECT
                        id,
                        ticket_key AS "ticketKey",
                        jira_id AS "jiraId",
                        error_log_id AS "errorLogId",
                        automation_id AS "automationId",
                        title,
                        description,
                        severity,
                        jira_severity AS "jiraSeverity",
                        status,
                        detected_at AS "detectedAt",
                        created_at AS "createdAt",
                        updated_at AS "updatedAt"
                    FROM jira_tickets
                    WHERE title ILIKE ${`%${errorType}%`}
                      ${duplicateSince ? sql`AND COALESCE(detected_at, created_at, NOW()) > ${duplicateSince}` : sql``}
                      AND status NOT IN ('closed', 'resolved', 'done')
                    ORDER BY COALESCE(detected_at, created_at, NOW()) DESC
                    LIMIT 1
                `);

                return this.extractRows(result)[0] || null;
            }

            console.error('Error finding existing ticket:', error);
            return null;
        }
    }

    /**
     * Update existing ticket
     */
    async updateTicket(ticketKey: string, data: JiraTicketData, userId?: number): Promise<void> {
        if (!ticketKey) {
            throw new Error("Jira ticket key is required for update");
        }

        const { client } = await this.getClientContext(userId);
        const priority = this.mapSeverityToPriority(data.severity, data.aiAnalysis?.severity);
        const descriptionObj = data.aiAnalysis
            ? this.buildRichDescription(data, data.aiAnalysis)
            : {
                version: 1,
                type: "doc",
                content: [{
                    type: "paragraph",
                    content: [{ type: "text", text: data.description || this.formatDescription(data) }]
                }]
            };

        await client.put(`/issue/${ticketKey}`, {
            fields: {
                description: descriptionObj,
                priority: { name: priority },
                labels: this.buildLabels(data, data.aiAnalysis),
            },
        });

        await this.addComment(ticketKey, `New occurrence detected: ${data.message}`, userId);

        // Update in database
        await db
            .update(jiraTickets)
            .set({
                detectedAt: new Date(),
                updatedAt: new Date(),
                description: data.message,
                severity: data.severity,
                jiraSeverity: priority,
            } as any)
            .where(eq(jiraTickets.ticketKey, ticketKey));

        console.log(`[JiraIntegrationService] Updated ticket in Jira and database: ${ticketKey}`);
    }

    /**
     * Add comment to ticket
     */
    async addComment(ticketKey: string, message: string, userId?: number): Promise<void> {
        let client: AxiosInstance;

        if (userId) {
            const userClient = await this.getClientForUser(userId);
            if (!userClient) {
                throw new Error(`No active JIRA configuration found for user ${userId}`);
            }
            client = userClient.client;
        } else {
            if (!this.defaultConfigured || !this.defaultClient) {
                throw new Error("Jira integration not configured.");
            }
            client = this.defaultClient;
        }

        try {
            await client.post(`/issue/${ticketKey}/comment`, {
                body: {
                    version: 1,
                    type: "doc",
                    content: [
                        {
                            type: "paragraph",
                            content: [{ type: "text", text: message }],
                        },
                    ],
                },
            });
        } catch (error) {
            console.error("[JiraIntegrationService] Failed to add comment:", error);
            throw error;
        }
    }

    /**
     * Save ticket to database
     */
    private async saveTicket(ticketData: {
        jiraKey: string;
        jiraId: string;
        errorType: string;
        severity: string;
        message: string;
        storeNumber?: string;
        kioskNumber?: string;
        mlConfidence?: number;
        errorDetails?: Record<string, unknown>;
        fileId?: number;
        automationId?: number;
        status: string;
        priority: string;
        createdBy: number;
    }) {
        const insertPayload: any = {
            ticketKey: ticketData.jiraKey,
            jiraId: ticketData.jiraId,
            errorLogId: ticketData.fileId,
            automationId: ticketData.automationId,
            title: `[${ticketData.severity}] ${ticketData.errorType}`,
            description: ticketData.message,
            severity: ticketData.severity,
            jiraSeverity: ticketData.priority,
            status: ticketData.status,
            detectedAt: new Date(),
            createdBy: ticketData.createdBy,
        };

        try {
            await (db.insert(jiraTickets) as any).values(insertPayload);
        } catch (error) {
            if (!this.isMissingColumnError(error, "created_by")) {
                throw error;
            }

            console.warn("[JiraIntegrationService] jira_tickets.created_by is missing, saving ticket without createdBy");
            await db.execute(sql`
                INSERT INTO jira_tickets (
                    ticket_key,
                    jira_id,
                    error_log_id,
                    automation_id,
                    title,
                    description,
                    severity,
                    jira_severity,
                    status,
                    detected_at
                ) VALUES (
                    ${insertPayload.ticketKey},
                    ${insertPayload.jiraId},
                    ${insertPayload.errorLogId ?? null},
                    ${insertPayload.automationId ?? null},
                    ${insertPayload.title},
                    ${insertPayload.description ?? null},
                    ${insertPayload.severity},
                    ${insertPayload.jiraSeverity ?? null},
                    ${insertPayload.status},
                    ${insertPayload.detectedAt}
                )
            `);
        }

        console.log(`[JiraIntegrationService] Saved ticket to database: ${ticketData.jiraKey}`);
    }

    /**
     * Get tickets for a user
     */
    async getUserTickets(userId: number, limit = 50) {
        try {
            return await db
                .select()
                .from(jiraTickets)
                .where(eq(jiraTickets.createdBy, userId))
                .orderBy(desc(jiraTickets.createdAt))
                .limit(limit);
        } catch (error) {
            if (!this.isMissingColumnError(error, "created_by")) {
                throw error;
            }

            console.warn("[JiraIntegrationService] jira_tickets.created_by is missing, returning no user-scoped tickets");
            return [];
        }
    }

    /**
     * Get all tickets
     */
    async getAllTickets(limit = 100) {
        try {
            return await db
                .select()
                .from(jiraTickets)
                .orderBy(desc(jiraTickets.createdAt))
                .limit(limit);
        } catch (error) {
            if (!this.isMissingColumnError(error, "created_by")) {
                throw error;
            }

            console.warn("[JiraIntegrationService] jira_tickets.created_by is missing, falling back to compatibility query");
            const result = await db.execute(sql`
                SELECT
                    id,
                    ticket_key AS "ticketKey",
                    jira_id AS "jiraId",
                    error_log_id AS "errorLogId",
                    automation_id AS "automationId",
                    title,
                    description,
                    severity,
                    jira_severity AS "jiraSeverity",
                    status,
                    detected_at AS "detectedAt",
                    created_at AS "createdAt",
                    updated_at AS "updatedAt"
                FROM jira_tickets
                ORDER BY created_at DESC
                LIMIT ${limit}
            `);

            return (result as any).rows ?? result;
        }
    }

    /**
     * Update ticket status
     */
    async updateTicketStatus(ticketId: number, status: string): Promise<void> {
        await (db.update(jiraTickets) as any)
            .set({ status, updatedAt: new Date() })
            .where(eq(jiraTickets.id, ticketId));
    }

    /**
     * Get total ticket count directly from Jira for a user
     */
    async getTicketCountFromJira(userId?: number): Promise<number> {
        let client: AxiosInstance;
        let projectKey: string;

        if (userId) {
            const userClient = await this.getClientForUser(userId);
            if (!userClient) throw new Error("Jira not configured for user");
            client = userClient.client;
            projectKey = userClient.projectKey;
        } else {
            if (!this.defaultConfigured || !this.defaultClient) throw new Error("Jira not configured");
            client = this.defaultClient;
            projectKey = this.defaultProjectKey;
        }

        try {
            // Search with maxResults=0 just to get the total count
            const response = await client.get("/search/jql", {
                params: {
                    jql: `project = "${projectKey}"`,
                    maxResults: 0
                }
            });
            return response.data.total || 0;
        } catch (error) {
            console.error("[JiraIntegrationService] Failed to get ticket count:", error);
            throw error;
        }
    }

    /**
     * Resolved tickets for the knowledge import (plan §6 phase 6b): pages through /search/jql with
     * nextPageToken. Uses the user's own Jira settings when they have them, otherwise the server's.
     */
    async searchResolvedIssues(opts: { userId?: number; jql?: string; max?: number }): Promise<{ issues: any[]; projectKey: string; host: string; jql: string; truncated: boolean }> {
        const ctx = (opts.userId ? await this.getClientForUser(opts.userId).catch(() => null) : null) ?? await this.getClientContext();
        const jql = opts.jql?.trim() || `project = "${ctx.projectKey}" AND statusCategory = Done ORDER BY resolved DESC`;
        const max = Math.min(Math.max(opts.max ?? 500, 1), 2000);
        const issues: any[] = [];
        let nextPageToken: string | undefined;
        let truncated = false;
        do {
            const response = await ctx.client.get("/search/jql", {
                params: {
                    jql,
                    maxResults: Math.min(100, max - issues.length),
                    fields: "summary,status,resolution,created,updated,resolutiondate,components,description,comment,reporter,assignee,creator",
                    ...(nextPageToken ? { nextPageToken } : {}),
                },
            });
            issues.push(...(response.data?.issues ?? []));
            nextPageToken = response.data?.nextPageToken || undefined;
            if (issues.length >= max && nextPageToken) truncated = true;
        } while (nextPageToken && issues.length < max);
        return { issues: issues.slice(0, max), projectKey: ctx.projectKey, host: ctx.host, jql, truncated };
    }

    // ==================== HELPER METHODS ====================

    /**
     * Map severity to Jira priority
     * Jira priorities: Highest, High, Medium, Low, Lowest
     */
    private mapSeverityToPriority(severity: string, aiSeverity?: string): string {
        const effectiveSeverity = (aiSeverity || severity || 'medium').toLowerCase();

        switch (effectiveSeverity) {
            case 'critical':
            case 'highest':
            case 'emergency':
            case 'fatal':
                return 'Highest';
            case 'high':
            case 'severe':
            case 'error':
                return 'High';
            case 'medium':
            case 'warning':
            case 'warn':
                return 'Medium';
            case 'low':
                return 'Low';
            case 'info':
            case 'informational':
                return 'Lowest';
            default:
                return 'Medium';
        }
    }

    /**
     * Build rich Jira description from AI analysis data
     */
    private buildRichDescription(alert: any, aiAnalysisData: any): JiraRichDescription {
        const severityValue = (aiAnalysisData.severity || alert.severity || 'alert').toUpperCase();
        const categoryValue = alert.errorType || 'System Alert';
        const messageValue = alert.message || 'Alert triggered';

        const content: any[] = [];

        // Alert Details Section
        content.push({
            type: "heading",
            attrs: { level: 2 },
            content: [{ type: "text", text: "Alert Details" }]
        });
        content.push({
            type: "paragraph",
            content: [
                { type: "text", text: "Severity: ", marks: [{ type: "strong" }] },
                { type: "text", text: `${severityValue}\n` },
                { type: "text", text: "Category: ", marks: [{ type: "strong" }] },
                { type: "text", text: `${categoryValue}\n` },
                { type: "text", text: "Message: ", marks: [{ type: "strong" }] },
                { type: "text", text: messageValue }
            ]
        });

        if (aiAnalysisData) {
            // Error Categories & Types
            const hasCategories = Array.isArray(aiAnalysisData.errorCategories) && aiAnalysisData.errorCategories.length > 0;
            const hasErrorTypes = Array.isArray(aiAnalysisData.errorTypes) && aiAnalysisData.errorTypes.length > 0;

            if (hasCategories || hasErrorTypes) {
                content.push({
                    type: "heading", attrs: { level: 2 },
                    content: [{ type: "text", text: "Error Classification" }]
                });
                if (hasCategories) {
                    content.push({
                        type: "paragraph",
                        content: [
                            { type: "text", text: "Error Categories: ", marks: [{ type: "strong" }] },
                            { type: "text", text: aiAnalysisData.errorCategories.join(", ") }
                        ]
                    });
                }
                if (hasErrorTypes) {
                    content.push({
                        type: "paragraph",
                        content: [
                            { type: "text", text: "Error Types: ", marks: [{ type: "strong" }] },
                            { type: "text", text: aiAnalysisData.errorTypes.join(", ") }
                        ]
                    });
                }
                if (aiAnalysisData.errorPattern) {
                    content.push({
                        type: "paragraph",
                        content: [
                            { type: "text", text: "Error Pattern: ", marks: [{ type: "strong" }] },
                            { type: "text", text: aiAnalysisData.errorPattern }
                        ]
                    });
                }
            }

            // Root Cause
            if (aiAnalysisData.rootCause) {
                content.push({
                    type: "heading", attrs: { level: 2 },
                    content: [{ type: "text", text: "Root Cause Analysis" }]
                });
                content.push({
                    type: "paragraph",
                    content: [{ type: "text", text: aiAnalysisData.rootCause }]
                });
            }

            // System Impact
            if (aiAnalysisData.estimatedImpact) {
                content.push({
                    type: "heading", attrs: { level: 2 },
                    content: [{ type: "text", text: "System Impact" }]
                });
                content.push({
                    type: "paragraph",
                    content: [{ type: "text", text: aiAnalysisData.estimatedImpact }]
                });
            }

            // Immediate Actions
            const immediateActions = aiAnalysisData.immediateActions || aiAnalysisData.immediate_actions;
            if (Array.isArray(immediateActions) && immediateActions.length > 0) {
                content.push({
                    type: "heading", attrs: { level: 2 },
                    content: [{ type: "text", text: "Immediate Actions" }]
                });
                content.push({
                    type: "bulletList",
                    content: immediateActions.map((action: string) => ({
                        type: "listItem",
                        content: [{ type: "paragraph", content: [{ type: "text", text: action }] }]
                    }))
                });
            }

            // AI Suggestions
            if (Array.isArray(aiAnalysisData.suggestions) && aiAnalysisData.suggestions.length > 0) {
                content.push({
                    type: "heading", attrs: { level: 2 },
                    content: [{ type: "text", text: "AI Suggestions" }]
                });
                content.push({
                    type: "bulletList",
                    content: aiAnalysisData.suggestions.map((s: string) => ({
                        type: "listItem",
                        content: [{ type: "paragraph", content: [{ type: "text", text: s }] }]
                    }))
                });
            }

            // Long-term Fixes
            const longTermFixes = aiAnalysisData.longTermFixes || aiAnalysisData.long_term_fixes || aiAnalysisData.longTermRecommendations;
            if (Array.isArray(longTermFixes) && longTermFixes.length > 0) {
                content.push({
                    type: "heading", attrs: { level: 2 },
                    content: [{ type: "text", text: "Long-term Fixes" }]
                });
                content.push({
                    type: "bulletList",
                    content: longTermFixes.map((fix: string) => ({
                        type: "listItem",
                        content: [{ type: "paragraph", content: [{ type: "text", text: fix }] }]
                    }))
                });
            }
        }

        // Footer
        content.push({ type: "rule" });
        content.push({
            type: "paragraph",
            content: [
                { type: "text", text: "Created automatically by ", marks: [{ type: "em" }] },
                { type: "text", text: "StackLens AI", marks: [{ type: "strong" }, { type: "em" }] }
            ]
        });

        return {
            type: "doc",
            version: 1,
            content
        };
    }

    /**
     * Build labels from error categories, error types, and other metadata
     */
    private buildLabels(data: JiraTicketData, aiAnalysisData: any): string[] {
        const labels: string[] = ['ai-generated', 'stacklens'];
        const addedLabels = new Set<string>(['ai-generated', 'stacklens']);

        // Add severity as label
        const severity = (aiAnalysisData?.severity || data.severity || '').toLowerCase();
        if (severity && !addedLabels.has(severity)) {
            labels.push(severity);
            addedLabels.add(severity);
        }

        // Add Error Categories from AI analysis
        if (aiAnalysisData?.errorCategories && Array.isArray(aiAnalysisData.errorCategories)) {
            for (const cat of aiAnalysisData.errorCategories) {
                const sanitizedCat = this.sanitizeLabel(cat);
                if (sanitizedCat && !addedLabels.has(sanitizedCat)) {
                    labels.push(sanitizedCat);
                    addedLabels.add(sanitizedCat);
                }
            }
        }

        return labels.slice(0, 15);
    }

    /**
     * Sanitize a string to be used as a Jira label
     */
    private sanitizeLabel(value: string): string {
        if (typeof value !== 'string') return '';
        return value
            .replace(/\s+/g, '-')
            .replace(/[^a-zA-Z0-9\-_]/g, '')
            .toLowerCase()
            .substring(0, 50);
    }

    private getDuplicateWindowHours(): number {
        const parsed = Number(process.env.JIRA_DUPLICATE_WINDOW_HOURS ?? 24);
        if (!Number.isFinite(parsed)) return 24;
        return Math.max(0, parsed);
    }

    /**
     * Format description for Jira ticket (legacy fallback)
     */
    private formatDescription(data: JiraTicketData): string {
        let description = `*Error Type:* ${data.errorType}\n`;
        description += `*Severity:* ${data.severity}\n`;
        description += `*Message:* ${data.message}\n`;

        if (data.storeNumber) description += `*Store:* ${data.storeNumber}\n`;
        if (data.kioskNumber) description += `*Kiosk:* ${data.kioskNumber}\n`;
        if (data.mlConfidence) description += `*ML Confidence:* ${(data.mlConfidence * 100).toFixed(2)}%\n`;

        description += `\n_Created automatically by StackLens AI_`;
        return description;
    }

    /**
     * Get Jira status/configuration
     */
    async getStatus(userId?: number): Promise<{
        configured: boolean;
        host?: string;
        projectKey?: string;
        userEmail?: string;
        message: string;
    }> {
        console.log(`[JiraIntegrationService] getStatus called with userId:`, userId);
        // First check if user has a specific config. If the DB is behind the
        // current schema, fall back to the default env-based configuration
        // instead of throwing a 500 to the UI.
        if (userId) {
            try {
                const userConfig = await this.getConfig(userId);
                console.log(`[JiraIntegrationService] getConfig returned:`, userConfig ? { ...userConfig, jiraApiToken: "***" } : null);
                if (userConfig && userConfig.isActive) {
                    return {
                        configured: true,
                        host: userConfig.jiraHost,
                        projectKey: userConfig.jiraProjectKey,
                        userEmail: userConfig.jiraUserEmail,
                        message: "User-specific Jira integration is configured and ready",
                    };
                }
            } catch (error) {
                console.warn("[JiraIntegrationService] getStatus failed to load user-specific config, falling back to default config:", error);
            }
        }

        // Fallback to default config
        return {
            configured: this.defaultConfigured,
            host: this.defaultConfigured ? this.defaultHost : undefined,
            projectKey: this.defaultConfigured ? this.defaultProjectKey : undefined,
            userEmail: this.defaultConfigured ? (process.env.JIRA_USER_EMAIL || process.env.JIRA_EMAIL || "") : undefined,
            message: this.defaultConfigured
                ? "Default Jira integration is configured and ready"
                : "No Jira configuration found. Please configure Jira to enable automation.",
        };
    }

    isConfigured(): boolean {
        return this.defaultConfigured;
    }
}

// Export singleton
export const jiraService = new JiraIntegrationService();
