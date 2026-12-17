import "dotenv/config";
import "./utils/install-safe-console.js";
import express, { type Request, Response, NextFunction } from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import multer from "multer";
import { z } from "zod";
import { registerRoutes } from "./routes/main-routes.js";
import { bootstrapAdmin } from "./database/bootstrap-admin.js";

// Without JWT_SECRET sessions are signed with a fixed, published value, so anyone could forge one.
if (process.env.NODE_ENV?.trim() === "production" && !process.env.JWT_SECRET?.trim()) {
  console.error("❌ JWT_SECRET is not set. Refusing to start in production.");
  process.exit(1);
}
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
import ingestRoutes from "./routes/ingest-routes.js";
import healRoutes from "./routes/heal-routes.js";
import incidentRoutes from "./routes/incident-routes.js";
import notifyRoutes from "./routes/notify-routes.js";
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
  allowedHeaders: ["Content-Type", "Authorization"]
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
    // Log intake has its own per-source limit; shippers send many requests from few IPs.
    req.originalUrl.startsWith('/api/ingest/logs') ||
    // Auto-heal runners poll every few seconds and are checked by their own token.
    req.originalUrl.startsWith('/api/heal/runner/') ||
    (process.env.NODE_ENV === 'test' && !req.headers['x-test-force-ratelimit']), // Skip rate limiting in test mode unless forced
});

// Apply rate limiter to all API routes
app.use("/api/", apiLimiter);

// CRITICAL: Conditional body parsing middleware
// This applies body parsing to ALL routes EXCEPT file upload routes
// This prevents body-parser from interfering with multer
app.use((req: any, res: any, next: any) => {
  // Skip body parsing for file upload endpoints and GET /api/files - multer will handle them
  // BUT allow body parsing for POST /api/files/bulk-delete which needs JSON body
  // Log intake reads its raw (possibly gzipped) body itself
  if (req.path === '/api/ingest/logs') return next();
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
    console.log("✅ Database tables initialized");
    await bootstrapAdmin().catch((e) => console.error("⚠️ [Admin] bootstrap failed:", (e as Error).message));

    // Register specific resource routers FIRST
    app.use("/api/auth", authRoutes);
    app.use("/api/ml", mlRoutes);
    app.use("/api/user-training", userTrainingRoutes);
    app.use("/api/database", databaseRouter);
    app.use("/api/jira", jiraRoutes);
    app.use("/api/confluence", confluenceRoutes);
    app.use("/api/slack", slackRoutes);
    app.use("/api/pagerduty", pagerdutyRoutes);
    app.use("/api/integrations", integrationSyncRoutes);
    app.use("/api/ingest", ingestRoutes);
    app.use("/api/heal", healRoutes);
    app.use("/api/incidents", incidentRoutes);
    app.use("/api/notify", notifyRoutes);
    app.use(enhancedMlRoutes);

    // Then register the main catch-all and feature routers
    const server = await registerRoutes(app);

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
      // Opt-in: each cycle sends recent errors to the AI provider and keeps only an internal score, which
      // used up free AI quota needed for real suggestions.
      if (process.env.AGENTIC_TRAINING_ENABLED === "true") {
        agenticTrainingLoop.start(600000); // Every 10 minutes
        console.log("✅ Agentic Training Loop initialized (Predictive RAG 2.0)");
      }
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

    // Log intake queue (BullMQ on Redis), when REDIS_URL is set; otherwise batches are processed in the request.
    try {
      const { startIngestQueue } = await import("./services/ingest/ingest-queue.js");
      startIngestQueue();
    } catch (err) {
      console.warn("⚠️ Ingest queue not started, processing logs in the request:", err);
    }

    // Deletes errors from log sources once they pass each source's retention limit (hourly).
    try {
      const { startRetentionJob } = await import("./services/ingest/retention.js");
      startRetentionJob();
    } catch (err) {
      console.warn("⚠️ Log source retention job not started:", err);
    }

    // Auto-heal: checks whether approved actions stopped their errors (every 15 s).
    try {
      const { startHealVerifier } = await import("./services/heal/heal-service.js");
      startHealVerifier();
      const { startIncidentJob } = await import("./services/incidents/incident-service.js");
      startIncidentJob();
    } catch (err) {
      console.warn("⚠️ Auto-heal verifier not started:", err);
    }
  } catch (error) {
    console.error("❌ Fatal server startup error:", error);
    console.error("Stack trace:", (error as Error).stack);
    // Don't exit, just log the error
    console.log("🔄 Server will continue running in limited mode...");
  }
})();
