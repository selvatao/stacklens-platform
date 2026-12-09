import "dotenv/config";
import express, { type Request, Response, NextFunction } from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import multer from "multer";
import { z } from "zod";
import { registerRoutes } from "./routes/main-routes.js";
import { apiAccessGate } from "./middleware/api-access.js";
import agentRoutes from "./routes/agent-routes.js";
import fleetRoutes from "./routes/fleet-routes.js";
import incidentRoutes from "./routes/incident-routes.js";
import remoteRoutes from "./routes/remote-routes.js";
import { attachRemoteRelay } from "./services/remote/remote-sessions.js";
import recoveryRoutes from "./routes/recovery-routes.js";
import knowledgeRoutes from "./routes/knowledge-routes.js";
import { startRuleEngine } from "./services/incidents/rule-engine.js";
import { startNotificationSender } from "./services/incidents/notifier.js";
import { startBriefWorker } from "./services/incidents/brief.js";
import { startBaselineJob } from "./services/incidents/baselines.js";
import { startInvestigator } from "./services/incidents/investigator.js";
import { ensureKioskSchema } from "./database/kiosk-schema.js";
import { bootstrapAdmin } from "./database/bootstrap-admin.js";
import { startKioskStatusJobs } from "./services/agent-intake.js";
import enhancedMlRoutes from "./routes/enhanced-ml-training.js";
import authRoutes from "./routes/auth-routes.js";
import jiraRoutes from "./routes/jira-routes.js";
import confluenceRoutes from "./routes/confluence-routes.js";
import slackRoutes from "./routes/slack-routes.js";
import mlRoutes from "./routes/ml-routes.js";
import userTrainingRoutes from "./routes/user-training-routes.js";
import databaseRouter from "./routes/database-routes.js";
import pagerdutyRoutes from "./routes/pagerduty-routes.js";
import integrationSyncRoutes from "./routes/integration-sync-routes.js";
import { setupVite, serveStatic, log } from "./vite.js";
import { agenticTrainingLoop } from "./services/agents/agentic-training-loop.js";
import { ensureIntegrationSchemaCompatibility } from "./database/schema-compat.js";
import { suggestor } from "./services/suggestor.js";

// SQLite seed removed


const app = express();

// Trust proxy for express-rate-limit and correct IP headers behind Nginx
app.set('trust proxy', 1);

// Health check endpoint for Playwright
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

// CORS configuration - supports both localhost and public IP
const serverIp = process.env.SERVER_IP || 'localhost';
const corsOrigins = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:3000",
  "http://localhost:4000",
  "http://localhost:4001",
  "http://localhost:4002",
  `http://${serverIp}:5173`,
  `http://${serverIp}:5174`,
  `http://${serverIp}:3000`,
  `http://${serverIp}:4000`,
  `http://${serverIp}:4001`,
  `http://${serverIp}:4002`,
  // Current EC2 public IP
  "http://65.0.184.242:5173",
  "http://65.0.184.242:5174",
  "http://65.0.184.242:3000",
  "http://65.0.184.242:4000",
  "http://65.0.184.242:4001",
  "http://65.0.184.242:4002",
  // EC2 hostname (AWS auto-generated DNS name)
  "http://ec2-13-235-73-106.ap-south-1.compute.amazonaws.com:5173",
  "http://ec2-13-235-73-106.ap-south-1.compute.amazonaws.com:5174",
  "http://ec2-13-235-73-106.ap-south-1.compute.amazonaws.com:3000",
  "http://ec2-13-235-73-106.ap-south-1.compute.amazonaws.com:4000",
  "http://ec2-13-235-73-106.ap-south-1.compute.amazonaws.com:4001",
  "http://ec2-13-235-73-106.ap-south-1.compute.amazonaws.com:4002",

  "https://stacklens.app",
  "https://www.stacklens.app",
  "http://stacklens.app:4000",
  "http://stacklens.app:4001",
  "http://api.stacklens.app",
  "http://pos.stacklens.app",
  "http://posapi.stacklens.app",
  "https://api.stacklens.app",
  "https://pos.stacklens.app",
  "https://posapi.stacklens.app",
];

app.use(cors({
  origin: corsOrigins,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-StackLens-Ingest-Key"]
}));

// Configure multer for file uploads (used only for fallback, main routes handle uploads)
const memoryUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// CRITICAL: Only register body parsers for routes that are NOT file uploads
// This prevents express.json() from trying to parse multipart form data
// Routes with multer will handle their own body parsing

// Don't register global body parsers - they interfere with multipart handling
// Instead, parsers will be applied selectively by routes that need them

// Rate limiting for API routes (disabled in test environment)
const apiLimiter = rateLimit({
  windowMs: process.env.NODE_ENV === 'test' ? 1000 : 60 * 1000, // 1s for tests, 1m for prod
  limit: (req: any) => {
    if (process.env.NODE_ENV === 'test' && req.headers['x-test-force-ratelimit']) return 100;
    return process.env.NODE_ENV === 'test' ? 10000 : 100;
  },
  message: { message: "Too many requests, please try again later." },
  standardHeaders: true, // Return rate limit info in `RateLimit-*` headers
  legacyHeaders: false, // Disable `X-RateLimit-*` headers
  skip: (req) =>
    req.path.startsWith('/agent/') || // edge agents have their own limiter (path is relative to /api/)
    (process.env.NODE_ENV === 'test' && !req.headers['x-test-force-ratelimit']), // Skip rate limiting in test mode unless forced
});

// Edge agents: several kiosks in one store can share an IP, each sending every 15 s.
const agentLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  message: { error: "Too many agent requests, slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use("/api/agent/", agentLimiter);

// Apply rate limiter to all API routes
app.use("/api/", apiLimiter);

// Every /api route needs a signed-in user unless it's on the gate's public or ingest list
app.use(apiAccessGate);

// CRITICAL: Conditional body parsing middleware
// This applies body parsing to ALL routes EXCEPT file upload routes
// This prevents body-parser from interfering with multer
app.use((req: any, res: any, next: any) => {
  // Skip body parsing for file upload endpoints and GET /api/files - multer will handle them
  // BUT allow body parsing for POST /api/files/bulk-delete which needs JSON body
  if (req.path === '/api/upload' ||
    (req.path.startsWith('/api/files') &&
      req.path !== '/api/files/bulk-delete' &&
      req.method !== 'DELETE')) {
    console.log('Skipping body parsing for:', req.path);
    return next();
  }

  // For all other routes, apply body parsers
  express.json({ limit: '50mb' })(req, res, (err: any) => {
    if (err) return next(err);
    express.urlencoded({ extended: false, limit: '50mb' })(req, res, next);
  });
}); app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  try {
    console.log("🔄 Starting server initialization...");
    await ensureIntegrationSchemaCompatibility();
    await ensureKioskSchema();
    console.log("✅ Database tables initialized");
    await bootstrapAdmin().catch((e) => console.error("⚠️ [Admin] bootstrap failed:", (e as Error).message));

    // Register specific resource routers FIRST
    app.use("/api/auth", authRoutes);
    app.use("/api/agent", agentRoutes);
    app.use("/api/fleet", fleetRoutes);
    app.use("/api/incidents", incidentRoutes);
    app.use("/api/remote-sessions", remoteRoutes);
    app.use("/api/recovery", recoveryRoutes);
    app.use("/api/knowledge", knowledgeRoutes);
    startKioskStatusJobs();
    startRuleEngine();
    startNotificationSender();
    startBriefWorker();
    startBaselineJob();
    startInvestigator();
    app.use("/api/ml", mlRoutes);
    app.use("/api/user-training", userTrainingRoutes);
    app.use("/api/database", databaseRouter);
    app.use("/api/jira", jiraRoutes);
    app.use("/api/confluence", confluenceRoutes);
    app.use("/api/slack", slackRoutes);
    app.use("/api/pagerduty", pagerdutyRoutes);
    app.use("/api/integrations", integrationSyncRoutes);
    app.use(enhancedMlRoutes);

    // Then register the main catch-all and feature routers
    const server = await registerRoutes(app);
    // Remote desktop (plan §6 phase 4d): the agent's tunnel and the technician's viewer are upgrades.
    attachRemoteRelay(server);

    console.log("✅ Routes registered successfully (including auth, JIRA, ML, user training, and database management routes)");

    // Initialize suggestor RAG (non-blocking — server stays up if vector DB unavailable)
    suggestor.initialize().catch((err: Error) =>
      console.warn("⚠️  Suggestor RAG initialization failed:", err.message)
    );

    app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
      // Handle Zod validation errors
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: "Validation failed",
          errors: err.errors,
        });
      }

      const status = err.status || err.statusCode || 500;
      const message = err.message || "Internal Server Error";

      res.status(status).json({ message });
      console.error("❌ Server error:", err);
    });

    // importantly only setup vite in development and after
    // setting up all the other routes so the catch-all route
    // doesn't interfere with the other routes
    if (app.get("env") === "development") {
      console.log("🔄 Setting up Vite...");
      await setupVite(app, server);
      console.log("✅ Vite setup complete");
    } else {
      // Only serve static files if the request is NOT to the api subdomain
      app.use((req, res, next) => {
        const host = req.headers.host || "";
        if (host.startsWith("api.") || host.startsWith("posapi.")) {
          // If the request reached here, it means it wasn't handled by any /api/ routes
          if (req.path === "/" || req.path === "/health") {
            return res.json({
              status: "ok",
              message: "StackLens API is running",
              timestamp: new Date().toISOString()
            });
          }
          // For all other routes on the api subdomain that aren't /api/*
          return res.status(404).json({
            error: "Not Found",
            message: `Route ${req.path} not found on the API subdomain. API routes are under /api/*`,
            path: req.path
          });
        }
        next();
      });
      serveStatic(app);
    }

    // Seeding now handled via Supabase or separate script
    console.log("ℹ️ Database seeding should be handled externally or via pnpm seed-postgres");

    // Initialize AI Analysis Scheduler
    try {
      const { startAIAnalysisScheduler } = await import(
        "./services/scheduled-analysis.js"
      );
      const scheduleConfig = {
        enabled: process.env.AI_ANALYSIS_ENABLED !== "false", // Default: true
        schedule: process.env.AI_ANALYSIS_SCHEDULE || "0 */2 * * *", // Every 2 hours
        batchSize: parseInt(process.env.AI_ANALYSIS_BATCH_SIZE || "50"),
        severityFilter: (process.env.AI_ANALYSIS_SEVERITY_FILTER || "critical,high")
          .split(",")
          .map((s) => s.trim()),
        maxConcurrency: parseInt(process.env.AI_ANALYSIS_CONCURRENCY || "3"),
      };
      await startAIAnalysisScheduler(scheduleConfig);
      console.log("✅ AI Analysis Scheduler initialized");
      
      // Initialize Agentic Training Loop
      agenticTrainingLoop.start(600000); // Every 10 minutes
      console.log("✅ Agentic Training Loop initialized (Predictive RAG 2.0)");
    } catch (error) {
      console.warn("⚠️ AI Analysis Scheduler initialization failed:", error);
      console.log("ℹ️ Application will continue without scheduled AI analysis");
    }

    // ALWAYS serve the app on port 4001 (standardized)
    // this serves both the API and the client.
    // Bind to 0.0.0.0 to allow external access (public IP)
    const port = Number(process.env.PORT || 4001);
    const host = process.env.BIND_HOST || '0.0.0.0';
    server.listen(port, host, () => {
      log(`serving on ${host}:${port}`);
    });
  } catch (error) {
    console.error("❌ Fatal server startup error:", error);
    console.error("Stack trace:", (error as Error).stack);
    // Don't exit, just log the error
    console.log("🔄 Server will continue running in limited mode...");
  }
})();
