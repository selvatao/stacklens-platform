import { pgTable, serial, text, integer, boolean, timestamp, jsonb, real, doublePrecision, bigint } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { createInsertSchema } from "drizzle-zod";

export const users = pgTable("users", {
    id: serial("id").primaryKey(),
    username: text("username").notNull().unique(),
    email: text("email").notNull().unique(),
    password: text("password").notNull(),
    role: text("role").notNull().default("user"), // user, admin, super_admin
    firstName: text("first_name"),
    lastName: text("last_name"),
    profileImageUrl: text("profile_image_url"),
    department: text("department"),
    isActive: boolean("is_active").default(true),
    lastLogin: timestamp("last_login"),
    // Two-Factor Authentication fields
    twoFactorSecret: text("two_factor_secret"),
    twoFactorEnabled: boolean("two_factor_enabled").default(false),
    twoFactorBackupCodes: text("two_factor_backup_codes"), // JSON array
    // Account Recovery fields
    recoveryEmail: text("recovery_email"),
    emailVerified: boolean("email_verified").default(false),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
    navigationPreferences: jsonb("navigation_preferences").default({}),
    apiSettings: jsonb("api_settings").default({}),
});

export const logFiles = pgTable("log_files", {
    id: serial("id").primaryKey(),
    filename: text("filename").notNull(),
    originalName: text("original_name").notNull(),
    fileType: text("file_type").notNull(),
    fileSize: integer("file_size").notNull(),
    mimeType: text("mime_type").notNull(),
    filePath: text("file_path"),
    uploadedBy: integer("uploaded_by").references(() => users.id),
    storeNumber: text("store_number"),
    kioskNumber: text("kiosk_number"),
    uploadTimestamp: timestamp("upload_timestamp").defaultNow(),
    analysisTimestamp: timestamp("analysis_timestamp"),
    errorsDetected: jsonb("errors_detected"),
    anomalies: jsonb("anomalies"),
    predictions: jsonb("predictions"),
    suggestions: jsonb("suggestions"),
    totalErrors: integer("total_errors").default(0),
    criticalErrors: integer("critical_errors").default(0),
    highErrors: integer("high_errors").default(0),
    mediumErrors: integer("medium_errors").default(0),
    lowErrors: integer("low_errors").default(0),
    status: text("status").notNull().default("pending"),
    errorMessage: text("error_message"),
    analysisResult: jsonb("analysis_result"),
});

export const errorLogs = pgTable("error_logs", {
    id: serial("id").primaryKey(),
    fileId: integer("file_id").notNull().references(() => logFiles.id),
    storeNumber: text("store_number"),
    kioskNumber: text("kiosk_number"),
    lineNumber: integer("line_number").notNull(),
    timestamp: timestamp("timestamp"),
    severity: text("severity").notNull(),
    errorType: text("error_type").notNull(),
    message: text("message").notNull(),
    fullText: text("full_text").notNull(),
    pattern: text("pattern"),
    resolved: boolean("resolved").default(false),
    resolvedAt: timestamp("resolved_at"),
    resolvedBy: integer("resolved_by").references(() => users.id),
    resolutionNote: text("resolution_note"),
    aiSuggestion: text("ai_suggestion"),
    aiAnalyzed: boolean("ai_analyzed").default(false),
    analyzedAt: timestamp("analyzed_at"),
    mlPrediction: text("ml_prediction"),
    mlConfidence: real("ml_confidence").default(0.0),
    createdAt: timestamp("created_at").defaultNow(),
    // Log-source errors only: how often the same error recurred, when it was last received, and the key
    // used to recognise it. Uploaded errors keep occurrences = 1 and no fingerprint.
    occurrences: integer("occurrences").notNull().default(1),
    lastSeenAt: timestamp("last_seen_at"),
    fingerprint: text("fingerprint"),
    // Log-source errors only: the service or container that logged it.
    service: text("service"),
});

// Log sources that push lines to POST /api/ingest/logs (CloudWatch via Firehose, Fluent Bit, ...).
// Only a SHA-256 hash of each token is stored. Errors land in error_logs under the source's log_files row.
export const ingestSources = pgTable("ingest_sources", {
    id: serial("id").primaryKey(),
    name: text("name").notNull().unique(),
    kind: text("kind").notNull().default("generic"),
    tokenHash: text("token_hash").notNull().unique(),
    tokenPrefix: text("token_prefix").notNull(),
    minLevel: text("min_level").notNull().default("error"),
    logFileId: integer("log_file_id").references(() => logFiles.id),
    isActive: boolean("is_active").notNull().default(true),
    createdBy: integer("created_by").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    eventsReceived: bigint("events_received", { mode: "number" }).notNull().default(0),
    errorsStored: bigint("errors_stored", { mode: "number" }).notNull().default(0),
    lastError: text("last_error"),
    /** Days to keep received errors; 0 keeps them forever. */
    retentionDays: integer("retention_days").notNull().default(30),
    errorsExpired: bigint("errors_expired", { mode: "number" }).notNull().default(0),
    lastCleanupAt: timestamp("last_cleanup_at", { withTimezone: true }),
});

export const analysisHistory = pgTable("analysis_history", {
    id: serial("id").primaryKey(),
    fileId: integer("file_id").references(() => logFiles.id),
    userId: integer("user_id").references(() => users.id),
    filename: text("filename").notNull(),
    fileType: text("file_type").notNull(),
    fileSize: integer("file_size").notNull(),
    uploadTimestamp: timestamp("upload_timestamp").notNull(),
    analysisTimestamp: timestamp("analysis_timestamp").notNull(),
    errorsDetected: jsonb("errors_detected"),
    anomalies: jsonb("anomalies"),
    predictions: jsonb("predictions"),
    suggestions: jsonb("suggestions"),
    totalErrors: integer("total_errors").notNull(),
    criticalErrors: integer("critical_errors").notNull(),
    highErrors: integer("high_errors").notNull(),
    mediumErrors: integer("medium_errors").notNull(),
    lowErrors: integer("low_errors").notNull(),
    status: text("status").notNull(),
    progress: integer("progress").default(0),
    currentStep: text("current_step").default("Initializing"),
    processingTime: real("processing_time"),
    modelAccuracy: real("model_accuracy"),
    errorMessage: text("error_message"),
    aiSuggestions: jsonb("ai_suggestions"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const mlModels = pgTable("ml_models", {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    version: text("version").notNull(),
    description: text("description"),
    modelType: text("model_type").notNull(),
    accuracy: real("accuracy"),
    precision: real("precision"),
    recall: real("recall"),
    f1Score: real("f1_score"),
    cvScore: real("cv_score"),
    trainingLoss: real("training_loss"),
    validationLoss: real("validation_loss"),
    topFeatures: jsonb("top_features"),
    modelPath: text("model_path").notNull(),
    isActive: boolean("is_active").default(false),
    trainedAt: timestamp("trained_at"),
    trainingData: jsonb("training_data"),
    trainingDataSize: integer("training_data_size"),
    validationDataSize: integer("validation_data_size"),
    testDataSize: integer("test_data_size"),
    hyperparameters: jsonb("hyperparameters"),
    trainingMetrics: jsonb("training_metrics"),
    createdBy: integer("created_by").references(() => users.id),
    trainingTime: integer("training_time"), // in milliseconds
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const errorPatterns = pgTable("error_patterns", {
    id: serial("id").primaryKey(),
    pattern: text("pattern").notNull(),
    regex: text("regex").notNull(),
    description: text("description"),
    severity: text("severity").notNull(),
    errorType: text("error_type").notNull(),
    category: text("category"),
    suggestedFix: text("suggested_fix"),
    isActive: boolean("is_active").default(true),
    occurrenceCount: integer("occurrence_count").default(1),
    successRate: real("success_rate").default(0.8),
    avgResolutionTime: text("avg_resolution_time").default("30 minutes"),
    createdAt: timestamp("created_at").defaultNow(),
});

export const roles = pgTable("roles", {
    id: serial("id").primaryKey(),
    name: text("name").notNull().unique(),
    description: text("description"),
    permissions: jsonb("permissions").notNull(),
    isActive: boolean("is_active").default(true),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const userRoles = pgTable("user_roles", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    roleId: integer("role_id").references(() => roles.id).notNull(),
    assignedAt: timestamp("assigned_at").defaultNow(),
    assignedBy: integer("assigned_by").references(() => users.id).notNull(),
    isActive: boolean("is_active").default(true),
});

export const trainingModules = pgTable("training_modules", {
    id: serial("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description"),
    content: text("content").notNull(),
    difficultyLevel: text("difficulty_level").notNull().default("beginner"),
    estimatedDuration: integer("estimated_duration"),
    prerequisites: jsonb("prerequisites"),
    tags: jsonb("tags"),
    isActive: boolean("is_active").default(true),
    createdBy: integer("created_by").references(() => users.id).notNull(),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const userTraining = pgTable("user_training", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    moduleId: integer("module_id").references(() => trainingModules.id).notNull(),
    status: text("status").notNull().default("not_started"),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    progress: real("progress").default(0),
    score: real("score"),
    attempts: integer("attempts").default(0),
    lastActivity: timestamp("last_activity"),
    notes: text("notes"),
});

export const modelTrainingSessions = pgTable("model_training_sessions", {
    id: serial("id").primaryKey(),
    modelId: integer("model_id").references(() => mlModels.id),
    sessionName: text("session_name").notNull(),
    trainingData: jsonb("training_data").notNull(),
    hyperparameters: jsonb("hyperparameters"),
    metrics: jsonb("metrics"),
    status: text("status").default("pending"),
    startedAt: timestamp("started_at").defaultNow(),
    completedAt: timestamp("completed_at"),
    initiatedBy: integer("initiated_by").references(() => users.id).notNull(),
});

export const modelDeployments = pgTable("model_deployments", {
    id: serial("id").primaryKey(),
    modelId: integer("model_id").references(() => mlModels.id).notNull(),
    deploymentName: text("deployment_name").notNull().default("Default Deployment"),
    environment: text("environment").notNull().default("production"),
    version: text("version").notNull(),
    deployedBy: integer("deployed_by").references(() => users.id).notNull(),
    status: text("status").notNull().default("active"),
    endpoint: text("endpoint"),
    configuration: jsonb("configuration"),
    healthStatus: text("health_status").default("healthy"),
    lastHealthCheck: timestamp("last_health_check"),
    deployedAt: timestamp("deployed_at").defaultNow(),
    deactivatedAt: timestamp("deactivated_at"),
});

export const auditLogs = pgTable("audit_logs", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: integer("resource_id"),
    oldValues: jsonb("old_values"),
    newValues: jsonb("new_values"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").defaultNow(),
});

export const notifications = pgTable("notifications", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    title: text("title").notNull(),
    message: text("message").notNull(),
    type: text("type").default("info"),
    data: jsonb("data"),
    isRead: boolean("is_read").default(false),
    createdAt: timestamp("created_at").defaultNow(),
    readAt: timestamp("read_at"),
});

export const userSettings = pgTable("user_settings", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    denseMode: boolean("dense_mode").default(false),
    autoRefresh: boolean("auto_refresh").default(false),
    refreshInterval: integer("refresh_interval").default(30),
    theme: text("theme").default("light"),
    language: text("language").default("en"),
    timezone: text("timezone").default("UTC"),
    notificationPreferences: jsonb("notification_preferences").default({ email: true, push: true, sms: false }),
    displayPreferences: jsonb("display_preferences").default({ itemsPerPage: 10, defaultView: "grid" }),
    navigationPreferences: jsonb("navigation_preferences").default({ showTopNav: true, topNavStyle: "fixed", topNavColor: "#1f2937", showSideNav: true, sideNavStyle: "collapsible", sideNavPosition: "left", sideNavColor: "#374151", enableBreadcrumbs: true }),
    apiSettings: jsonb("api_settings").default({ geminiApiKey: "", webhookUrl: "", maxFileSize: "10", autoAnalysis: true }),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const aiTrainingData = pgTable("ai_training_data", {
    id: serial("id").primaryKey(),
    errorType: text("error_type").notNull(),
    severity: text("severity").notNull(),
    suggestedSolution: text("suggested_solution").notNull(),
    sourceFile: text("source_file"),
    lineNumber: integer("line_number"),
    contextBefore: text("context_before"),
    contextAfter: text("context_after"),
    confidence: real("confidence").default(0.8),
    source: text("source"),
    isValidated: boolean("is_validated").default(false),
    validatedBy: text("validated_by"),
    validatedAt: timestamp("validated_at"), // Could be timestamp, but SQLite had integer. Let's keep integer (unix timestamp) or switch to timestamp? SQLite schema said "validatedAt: integer". Let's use integer for compatibility or timestamp? Postgres `timestamp` is standard. Let's use `timestamp` but type it as Date.
    features: jsonb("features"),
    originalData: jsonb("original_data"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const aiAnalysisResults = pgTable("ai_analysis_results", {
    id: serial("id").primaryKey(),
    errorLogId: integer("error_log_id")
        .references(() => errorLogs.id)
        .notNull(),
    rootCauseAnalysis: text("root_cause_analysis").notNull(),
    howCaused: text("how_caused"),
    resolutionSteps: jsonb("resolution_steps").notNull(),
    preventionMeasures: jsonb("prevention_measures").notNull(),
    aiConfidenceScore: real("ai_confidence_score").notNull(),
    relatedErrors: jsonb("related_errors"),
    recommendedActions: jsonb("recommended_actions"),
    codeSnippet: text("code_snippet"),
    documentation: text("documentation"),
    mlPrediction: text("ml_prediction"),
    analyzedAt: timestamp("analyzed_at").defaultNow(),
    createdAt: timestamp("created_at").defaultNow(),
});

export const errorEmbeddings = pgTable("error_embeddings", {
    id: serial("id").primaryKey(),
    errorId: integer("error_id").references(() => errorLogs.id),
    embedding: text("embedding"), // Store as text and parse or use vector type if available. For now, text matches SQLite.
    modelVersion: text("model_version").default("BAAI/bge-base-en-v1.5"),
    createdAt: timestamp("created_at").defaultNow(),
});

export const suggestionFeedback = pgTable("suggestion_feedback", {
    id: serial("id").primaryKey(),
    errorId: integer("error_id").references(() => errorLogs.id),
    suggestionId: text("suggestion_id"),
    wasHelpful: boolean("was_helpful"),
    resolutionTime: integer("resolution_time"), // in minutes
    userRating: integer("user_rating"), // 1-5 scale
    feedbackNotes: text("feedback_notes"),
    createdAt: timestamp("created_at").defaultNow(),
});

export const aiResponseEvaluations = pgTable("ai_response_evaluations", {
    id: serial("id").primaryKey(),
    requestId: text("request_id").notNull().unique(),
    errorId: integer("error_id").references(() => errorLogs.id),
    responseType: text("response_type").notNull().default("suggestion"),
    sourceUsed: text("source_used").notNull(),
    inputHash: text("input_hash").notNull(),
    inputText: text("input_text"),
    responseJson: jsonb("response_json").notNull(),
    matchedReferenceIds: jsonb("matched_reference_ids"),
    referenceText: text("reference_text"),
    retrievalSimilarity: real("retrieval_similarity"),
    confidence: real("confidence"),
    latencyMs: integer("latency_ms"),
    tokenPrecision: real("token_precision"),
    tokenRecall: real("token_recall"),
    tokenF1: real("token_f1"),
    labelPrecision: real("label_precision"),
    labelRecall: real("label_recall"),
    labelF1: real("label_f1"),
    semanticSimilarity: real("semantic_similarity"),
    evaluationStatus: text("evaluation_status").notNull().default("pending_feedback"),
    feedbackId: integer("feedback_id").references(() => suggestionFeedback.id),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const patternMetrics = pgTable("pattern_metrics", {
    id: serial("id").primaryKey(),
    patternHash: text("pattern_hash").notNull().unique(),
    totalOccurrences: integer("total_occurrences").default(0),
    successfulResolutions: integer("successful_resolutions").default(0),
    avgResolutionTime: integer("avg_resolution_time"), // in minutes
    successRate: real("success_rate").default(0),
    lastUpdated: timestamp("last_updated").defaultNow(),
});

export const realtimeAiAnalysis = pgTable("realtime_ai_analysis", {
    id: serial("id").primaryKey(),
    alertIds: text("alert_ids"),
    analysis: jsonb("analysis").notNull(),
    aiProvider: text("ai_provider"),
    responseTimeMs: integer("response_time_ms"),
    alertCount: integer("alert_count").default(1),
    timeWindow: text("time_window"),
    isFallback: boolean("is_fallback").default(false),
    jiraTicket: text("jira_ticket"),
    jiraLink: text("jira_link"),
    analyzedAt: timestamp("analyzed_at").defaultNow(),
    createdAt: timestamp("created_at").defaultNow(),
});

export const userSessions = pgTable("user_sessions", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    sessionToken: text("session_token").notNull().unique(),
    deviceInfo: jsonb("device_info"), // was text in SQLite (JSON), using jsonb
    browserInfo: text("browser_info"),
    ipAddress: text("ip_address"),
    location: text("location"),
    createdAt: timestamp("created_at").defaultNow(),
    lastActive: timestamp("last_active").defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
    isActive: boolean("is_active").default(true),
});

export const passwordResetTokens = pgTable("password_reset_tokens", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    used: boolean("used").default(false),
    createdAt: timestamp("created_at").defaultNow(),
});

export const jiraTickets = pgTable("jira_tickets", {
    id: serial("id").primaryKey(),
    ticketKey: text("ticket_key").unique().notNull(),
    jiraId: text("jira_id").unique(),
    errorLogId: integer("error_log_id"),
    automationId: integer("automation_id"),
    title: text("title").notNull(),
    description: text("description"),
    severity: text("severity").notNull(),
    jiraSeverity: text("jira_severity"),
    status: text("status").notNull().default("open"), // open, in-progress, closed
    createdBy: integer("created_by").references(() => users.id),
    detectedAt: timestamp("detected_at").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const automationLogs = pgTable("automation_logs", {
    id: serial("id").primaryKey(),
    errorLogId: integer("error_log_id"),
    decision: text("decision").notNull(),
    reason: text("reason"),
    severity: text("severity"),
    mlConfidence: real("ml_confidence"),
    threshold: real("threshold"),
    passed: boolean("passed"),
    ticketCreated: boolean("ticket_created").default(false),
    ticketKey: text("ticket_key"),
    error: text("error"),
    executedAt: timestamp("executed_at").defaultNow(),
});

export const jiraIntegrationConfig = pgTable("jira_integration_config", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    jiraHost: text("jira_host").notNull(),
    jiraProjectKey: text("jira_project_key").notNull(),
    jiraUserEmail: text("jira_user_email").notNull(),
    jiraApiToken: text("jira_api_token").notNull(),
    isActive: boolean("is_active").default(true),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const confluenceIntegrationConfig = pgTable("confluence_integration_config", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    confluenceHost: text("confluence_host").notNull(),
    confluenceSpaceKey: text("confluence_space_key").notNull(),
    confluenceUserEmail: text("confluence_user_email").notNull(),
    confluenceApiToken: text("confluence_api_token").notNull(),
    isActive: boolean("is_active").default(true),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const slackIntegrationConfig = pgTable("slack_integration_config", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    slackWebhookUrl: text("slack_webhook_url"),
    slackBotToken: text("slack_bot_token"),
    slackWorkspaceId: text("slack_workspace_id"),
    defaultChannel: text("default_channel"),
    isActive: boolean("is_active").default(true),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const pagerdutyIntegrationConfig = pgTable("pagerduty_integration_config", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id).notNull(),
    routingKey: text("routing_key").notNull(),
    integrationKey: text("integration_key"), // Optional alternative
    restApiKey: text("rest_api_key"),
    region: text("region").default("US"), // US or EU
    isActive: boolean("is_active").default(true),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const externalSyncLog = pgTable("external_sync_log", {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id),
    source: text("source").notNull(),
    status: text("status").notNull(),
    recordsFetched: integer("records_fetched").default(0),
    pairsExtracted: integer("pairs_extracted").default(0),
    pairsSaved: integer("pairs_saved").default(0),
    vectorIndexed: boolean("vector_indexed").default(false),
    errorMessage: text("error_message"),
    metadata: jsonb("metadata"),
    startedAt: timestamp("started_at").defaultNow(),
    completedAt: timestamp("completed_at"),
});

export const apiCredentials = pgTable("api_credentials", {
    id: serial("id").primaryKey(),
    name: text("name").notNull().unique(),
    provider: text("provider").notNull(),
    apiKey: text("api_key"),
    apiSecret: text("api_secret"),
    endpoint: text("endpoint"),
    priority: integer("priority").notNull().default(100),
    isActive: boolean("is_active").notNull().default(true),
    isGlobal: boolean("is_global").notNull().default(true),
    userId: integer("user_id").references(() => users.id),
    rateLimit: integer("rate_limit"),
    usageCount: integer("usage_count").notNull().default(0),
    currentMonthUsage: integer("current_month_usage").notNull().default(0),
    lastUsed: timestamp("last_used"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const stores = pgTable("stores", {
    id: serial("id").primaryKey(),
    storeNumber: text("store_number").notNull().unique(),
    storeName: text("store_name"),
    location: text("location"),
    address: text("address"),
    city: text("city"),
    state: text("state"),
    zipCode: text("zip_code"),
    country: text("country"),
    phoneNumber: text("phone_number"),
    timezone: text("timezone"),
    isActive: boolean("is_active").default(true),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

export const kiosks = pgTable("kiosks", {
    id: serial("id").primaryKey(),
    kioskNumber: text("kiosk_number").notNull().unique(), // e.g., "1234-01"
    storeId: integer("store_id").references(() => stores.id),
    kioskName: text("kiosk_name"),
    ipAddress: text("ip_address"),
    macAddress: text("mac_address"),
    osVersion: text("os_version"),
    appVersion: text("app_version"),
    isActive: boolean("is_active").default(true),
    lastHeartbeat: timestamp("last_heartbeat"),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
});

// Type exports
export type User = typeof users.$inferSelect;
export type InsertUser = {
    username: string;
    password?: string | null;
    email: string;
    firstName?: string | null;
    lastName?: string | null;
    role: string;
    isActive?: boolean | null;
    firebaseUid?: string | null;
    lastLogin?: Date | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
};
export type LogFile = typeof logFiles.$inferSelect;
export type InsertLogFile = {
    filename: string;
    originalName: string;
    fileType: string;
    fileSize: number;
    mimeType: string;
    filePath?: string | null;
    uploadedBy?: number | null;
    storeNumber?: string | null;
    kioskNumber?: string | null;
    uploadTimestamp?: Date | null;
    analysisTimestamp?: Date | null;
    errorsDetected?: any | null;
    anomalies?: any | null;
    predictions?: any | null;
    suggestions?: any | null;
    totalErrors?: number | null;
    criticalErrors?: number | null;
    highErrors?: number | null;
    mediumErrors?: number | null;
    lowErrors?: number | null;
    status?: string;
    errorMessage?: string | null;
    analysisResult?: any | null;
};
export type ErrorLog = typeof errorLogs.$inferSelect;
export type InsertErrorLog = {
    fileId: number;
    storeNumber?: string | null;
    kioskNumber?: string | null;
    lineNumber: number;
    timestamp?: Date | null;
    severity: string;
    errorType: string;
    message: string;
    fullText: string;
    pattern?: string | null;
    resolved?: boolean;
    resolvedAt?: Date | null;
    resolvedBy?: number | null;
    resolutionNote?: string | null;
    aiSuggestion?: string | null;
    aiAnalyzed?: boolean;
    analyzedAt?: Date | null;
    mlPrediction?: string | null;
    mlConfidence?: number | null;
    createdAt?: Date | null;
};
export type AnalysisHistory = typeof analysisHistory.$inferSelect;
export type InsertAnalysisHistory = {
    fileId?: number | null;
    userId?: number | null;
    filename: string;
    fileType: string;
    fileSize: number;
    uploadTimestamp: Date;
    analysisTimestamp: Date;
    errorsDetected?: any | null;
    anomalies?: any | null;
    predictions?: any | null;
    suggestions?: any | null;
    totalErrors: number;
    criticalErrors: number;
    highErrors: number;
    mediumErrors: number;
    lowErrors: number;
    status: string;
    progress?: number | null;
    currentStep?: string | null;
    processingTime?: number | null;
    modelAccuracy?: number | null;
    errorMessage?: string | null;
    aiSuggestions?: any | null;
    createdAt?: Date | null;
};
export type MlModel = typeof mlModels.$inferSelect;
export type InsertMlModel = {
    name: string;
    version: string;
    description?: string | null;
    modelType: string;
    accuracy?: number | null;
    precision?: number | null;
    recall?: number | null;
    f1Score?: number | null;
    cvScore?: number | null;
    trainingLoss?: number | null;
    validationLoss?: number | null;
    topFeatures?: any | null;
    modelPath: string;
    isActive?: boolean;
    trainedAt?: Date | null;
    trainingData?: any | null;
    trainingDataSize?: number | null;
    validationDataSize?: number | null;
    testDataSize?: number | null;
    hyperparameters?: any | null;
    trainingMetrics?: any | null;
    createdBy?: number | null;
    trainingTime?: number | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
};
export type ErrorPattern = typeof errorPatterns.$inferSelect;
export type InsertErrorPattern = {
    pattern: string;
    regex: string;
    description?: string | null;
    severity: string;
    errorType: string;
    category?: string | null;
    suggestedFix?: string | null;
    isActive?: boolean | null;
    occurrenceCount?: number | null;
    successRate?: number | null;
    avgResolutionTime?: string | null;
    createdAt?: Date | null;
};
export type Role = typeof roles.$inferSelect;
export type InsertRole = {
    name: string;
    description?: string | null;
    permissions: any;
    isActive?: boolean | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
};
export type UserRole = typeof userRoles.$inferSelect;
export type InsertUserRole = {
    userId: number;
    roleId: number;
    assignedAt?: Date | null;
    assignedBy: number;
    isActive?: boolean | null;
};
export type TrainingModule = typeof trainingModules.$inferSelect;
export type InsertTrainingModule = {
    title: string;
    description?: string | null;
    content: string;
    difficultyLevel?: string;
    estimatedDuration?: number | null;
    prerequisites?: any | null;
    tags?: any | null;
    isActive?: boolean | null;
    createdBy: number;
    createdAt?: Date | null;
    updatedAt?: Date | null;
};
export type UserTraining = typeof userTraining.$inferSelect;
export type InsertUserTraining = {
    userId: number;
    moduleId: number;
    status?: string;
    startedAt?: Date | null;
    completedAt?: Date | null;
    progress?: number | null;
    score?: number | null;
    attempts?: number | null;
    lastActivity?: Date | null;
    notes?: string | null;
};
export type ModelTrainingSession = typeof modelTrainingSessions.$inferSelect;
export type InsertModelTrainingSession = {
    modelId: number;
    userId: number;
    trainingDataId?: number | null;
    parameters?: any | null;
    status: string;
    metrics?: any | null;
    startedAt?: Date | null;
    completedAt?: Date | null;
};
export type ModelDeployment = typeof modelDeployments.$inferSelect;
export type InsertModelDeployment = {
    modelId: number;
    deploymentName?: string;
    testField?: string;
    environment?: string;
    version: string;
    deployedBy: number;
    status?: string | null;
    endpoint?: string | null;
    configuration?: any | null;
    healthStatus?: string | null;
    lastHealthCheck?: Date | null;
    deployedAt?: Date | null;
    deactivatedAt?: Date | null;
};
export type AuditLog = typeof auditLogs.$inferSelect;
export type InsertAuditLog = {
    userId?: number | null;
    action: string;
    resourceType: string;
    resourceId?: number | null;
    oldValues?: any | null;
    newValues?: any | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    createdAt?: Date | null;
};
export type Notification = typeof notifications.$inferSelect;
export type InsertNotification = {
    userId: number;
    type: string;
    title: string;
    message: string;
    isRead?: boolean | null;
    readAt?: Date | null;
    link?: string | null;
    metaData?: any | null;
    createdAt?: Date | null;
};
export type UserSetting = typeof userSettings.$inferSelect;
export type UserSettings = UserSetting;
export type InsertUserSetting = {
    userId: number;
    denseMode?: boolean | null;
    autoRefresh?: boolean | null;
    refreshInterval?: number | null;
    theme?: string | null;
    language?: string | null;
    timezone?: string | null;
    notificationPreferences?: any | null;
    displayPreferences?: any | null;
    navigationPreferences?: any | null;
    apiSettings?: any | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
};
export type InsertUserSettings = InsertUserSetting;
export type InsertSetting = InsertUserSetting;
export type AiTrainingData = typeof aiTrainingData.$inferSelect;
export type InsertAiTrainingData = typeof aiTrainingData.$inferInsert;
export type AiAnalysisResult = typeof aiAnalysisResults.$inferSelect;
export type InsertAiAnalysisResult = {
    errorLogId?: number | null;
    rootCauseAnalysis?: string | null;
    resolutionSteps?: any | null;
    preventionMeasures?: any | null;
    aiConfidenceScore?: number | null;
    relatedErrors?: any | null;
    recommendedActions?: any | null;
    codeSnippet?: string | null;
    documentation?: string | null;
    feedbackScore?: number | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
};
export type ErrorEmbedding = typeof errorEmbeddings.$inferSelect;
export type InsertErrorEmbedding = {
    errorLogId: number;
    vector: any;
    modelName: string;
    createdAt?: Date | null;
};
export type SuggestionFeedback = typeof suggestionFeedback.$inferSelect;
export type InsertSuggestionFeedback = {
    errorLogId: number;
    userId: number;
    feedbackScore: number;
    comments?: string | null;
    isCorrect?: boolean | null;
    suggestionUsed?: boolean | null;
    createdAt?: Date | null;
};
export type AiResponseEvaluation = typeof aiResponseEvaluations.$inferSelect;
export type InsertAiResponseEvaluation = typeof aiResponseEvaluations.$inferInsert;
export type PatternMetric = typeof patternMetrics.$inferSelect;
export type InsertPatternMetric = {
    patternId: number;
    occurrenceCount: number;
    successRate: number;
    avgResolutionTime: string;
    measuredAt?: Date | null;
};
export type UserSession = typeof userSessions.$inferSelect;
export type InsertUserSession = {
    userId: number;
    token: string;
    expiresAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
    isValid?: boolean | null;
    createdAt?: Date | null;
};
export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;
export type InsertPasswordResetToken = {
    userId: number;
    token: string;
    expiresAt: Date;
    used?: boolean | null;
    createdAt?: Date | null;
};
export type JiraTicket = typeof jiraTickets.$inferSelect;
export type InsertJiraTicket = typeof jiraTickets.$inferInsert;
export type AutomationLog = typeof automationLogs.$inferSelect;
export type InsertAutomationLog = {
    errorLogId?: number | null;
    decision: string;
    reason?: string | null;
    severity?: string | null;
    mlConfidence?: number | null;
    threshold?: number | null;
    passed?: boolean | null;
    ticketCreated?: boolean | null;
    ticketKey?: string | null;
    error?: string | null;
    executedAt?: Date | null;
};
export type JiraIntegrationConfig = typeof jiraIntegrationConfig.$inferSelect;
export type InsertJiraIntegrationConfig = typeof jiraIntegrationConfig.$inferInsert;
export type ConfluenceIntegrationConfig = typeof confluenceIntegrationConfig.$inferSelect;
export type InsertConfluenceIntegrationConfig = typeof confluenceIntegrationConfig.$inferInsert;
export type SlackIntegrationConfig = typeof slackIntegrationConfig.$inferSelect;
export type InsertSlackIntegrationConfig = typeof slackIntegrationConfig.$inferInsert;
export type PagerDutyIntegrationConfig = typeof pagerdutyIntegrationConfig.$inferSelect;
export type InsertPagerDutyIntegrationConfig = typeof pagerdutyIntegrationConfig.$inferInsert;
export type ExternalSyncLog = typeof externalSyncLog.$inferSelect;
export type InsertExternalSyncLog = typeof externalSyncLog.$inferInsert;
export type ApiCredential = typeof apiCredentials.$inferSelect;
export type InsertApiCredential = {
    userId: number;
    provider: string;
    apiKey: string;
    apiSecret?: string | null;
    endpoint?: string | null;
    isActive?: boolean | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
};
export type RealtimeAiAnalysis = typeof realtimeAiAnalysis.$inferSelect;
export type InsertRealtimeAiAnalysis = {
    alertIds?: string | null;
    analysis: any;
    aiProvider?: string | null;
    responseTimeMs?: number | null;
    alertCount?: number | null;
    timeWindow?: string | null;
    isFallback?: boolean | null;
    jiraTicket?: string | null;
    jiraLink?: string | null;
    analyzedAt?: Date | null;
    createdAt?: Date | null;
};
export type Store = typeof stores.$inferSelect;
export type InsertStore = typeof stores.$inferInsert;
export type Kiosk = typeof kiosks.$inferSelect;
export type InsertKiosk = typeof kiosks.$inferInsert;

// Zod schemas
export const insertUserSchema = createInsertSchema(users);
export const insertLogFileSchema = createInsertSchema(logFiles);
export const insertErrorLogSchema = createInsertSchema(errorLogs);
export const insertAnalysisHistorySchema = createInsertSchema(analysisHistory);
export const insertMlModelSchema = createInsertSchema(mlModels);
export const insertErrorPatternSchema = createInsertSchema(errorPatterns);
export const insertRoleSchema = createInsertSchema(roles);
export const insertUserRoleSchema = createInsertSchema(userRoles);
export const insertTrainingModuleSchema = createInsertSchema(trainingModules);
export const insertUserTrainingSchema = createInsertSchema(userTraining);
export const insertModelTrainingSessionSchema = createInsertSchema(modelTrainingSessions);
export const insertModelDeploymentSchema = createInsertSchema(modelDeployments);
export const insertAuditLogSchema = createInsertSchema(auditLogs);
export const insertNotificationSchema = createInsertSchema(notifications);
export const insertUserSettingsSchema = createInsertSchema(userSettings);
export const insertAiTrainingDataSchema = createInsertSchema(aiTrainingData);
export const insertAiAnalysisResultsSchema = createInsertSchema(aiAnalysisResults);
export const insertErrorEmbeddingsSchema = createInsertSchema(errorEmbeddings);
export const insertSuggestionFeedbackSchema = createInsertSchema(suggestionFeedback);
export const insertAiResponseEvaluationSchema = createInsertSchema(aiResponseEvaluations);
export const insertPatternMetricsSchema = createInsertSchema(patternMetrics);
export const insertUserSessionSchema = createInsertSchema(userSessions);
export const insertPasswordResetTokenSchema = createInsertSchema(passwordResetTokens);
export const insertJiraTicketSchema = createInsertSchema(jiraTickets);
export const insertAutomationLogSchema = createInsertSchema(automationLogs);
export const insertJiraIntegrationConfigSchema = createInsertSchema(jiraIntegrationConfig);
export const insertConfluenceIntegrationConfigSchema = createInsertSchema(confluenceIntegrationConfig);
export const insertSlackIntegrationConfigSchema = createInsertSchema(slackIntegrationConfig);
export const insertPagerDutyIntegrationConfigSchema = createInsertSchema(pagerdutyIntegrationConfig);
export const insertExternalSyncLogSchema = createInsertSchema(externalSyncLog);
export const insertApiCredentialSchema = createInsertSchema(apiCredentials);
export const insertRealtimeAiAnalysisSchema = createInsertSchema(realtimeAiAnalysis);
export const insertStoreSchema = createInsertSchema(stores);
export const insertKioskSchema = createInsertSchema(kiosks);
