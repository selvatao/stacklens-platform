import { Router, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { KnowledgeError, MANUAL_TYPES, fileType, importManual, listSources, searchKnowledge, setSourceActive, sourcePassages, type KnowledgeKind } from "../services/knowledge/knowledge.js";
import { importTicketCsv, importTicketJira } from "../services/knowledge/tickets.js";
import { ticketAiState } from "../services/knowledge/ticket-claude.js";

/**
 * Knowledge from equipment manuals and past service tickets (plan §6 phases 6a and 6b). Mounted at /api/knowledge; the API gate has
 * checked the login. Anyone signed in may search and read passages; importing manuals or tickets, or
 * switching a source on or off, needs an admin, because it changes what the brief and the investigator cite.
 */
const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (fileType(file.originalname)) cb(null, true);
    else cb(new KnowledgeError(400, `Unsupported file type. Use ${Object.keys(MANUAL_TYPES).join(", ")}.`));
  },
});

const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (/\.(csv|tsv|txt)$/i.test(file.originalname)) cb(null, true);
    else cb(new KnowledgeError(400, "Upload the tickets as a CSV file (.csv)."));
  },
});

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const role = req.user?.role;
  if (role !== "admin" && role !== "super_admin") {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

function fail(res: Response, err: unknown, what: string) {
  if (err instanceof KnowledgeError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof multer.MulterError) {
    res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 25 MB." : err.message });
    return;
  }
  console.error(`❌ [Knowledge] ${what} failed:`, err);
  res.status(500).json({ error: `${what} failed` });
}

const intId = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

router.get("/sources", async (_req, res) => {
  try {
    res.json({ sources: await listSources() });
  } catch (err) {
    fail(res, err, "Listing manuals");
  }
});

router.post("/sources", requireAdmin, (req, res, next) => {
  upload.single("file")(req, res, (err) => (err ? fail(res, err, "Upload") : next()));
}, async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: "Choose a manual to upload" });
      return;
    }
    const models = String(req.body?.device_models ?? "").split(/[,\s]+/).filter(Boolean);
    const out = await importManual({
      buffer: req.file.buffer,
      fileName: req.file.originalname,
      docRef: req.body?.doc_ref || null,
      title: req.body?.title || null,
      versionLabel: req.body?.version_label || null,
      deviceModels: models,
      userId: req.user?.id ?? null,
    });
    console.log(`📚 [Knowledge] Imported ${out.doc_ref} v${out.version} (${out.passages} passages) by ${req.user?.username ?? "unknown"}`);
    res.status(201).json(out);
  } catch (err) {
    fail(res, err, "Importing the manual");
  }
});

router.get("/tickets/status", async (_req, res) => {
  const { jiraService } = await import("../services/jira-integration.js");
  const ai = ticketAiState();
  res.json({ jira_configured: jiraService.isConfigured(), ai: { enabled: ai.enabled, configured: ai.configured, model: ai.model } });
});

router.post("/tickets/csv", requireAdmin, (req, res, next) => {
  csvUpload.single("file")(req, res, (err) => (err ? fail(res, err, "Upload") : next()));
}, async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: "Choose a CSV file of tickets to upload" });
      return;
    }
    const out = await importTicketCsv(req.file.buffer, req.file.originalname, {
      docRef: req.body?.doc_ref || null,
      title: req.body?.title || null,
      userId: req.user?.id ?? null,
    });
    console.log(`📚 [Knowledge] Imported tickets ${out.doc_ref} v${out.version} (${out.tickets} tickets, ${out.redactions} redactions) by ${req.user?.username ?? "unknown"}`);
    res.status(201).json(out);
  } catch (err) {
    fail(res, err, "Importing the tickets");
  }
});

router.post("/tickets/jira", requireAdmin, async (req, res) => {
  try {
    const max = Number(req.body?.max ?? 500);
    const out = await importTicketJira({
      userId: req.user?.id ?? null,
      jql: typeof req.body?.jql === "string" ? req.body.jql.slice(0, 1000) : null,
      docRef: req.body?.doc_ref || null,
      title: req.body?.title || null,
      max: Number.isFinite(max) ? max : 500,
    });
    console.log(`📚 [Knowledge] Imported Jira tickets ${out.doc_ref} v${out.version} (${out.tickets} tickets) by ${req.user?.username ?? "unknown"}`);
    res.status(201).json(out);
  } catch (err) {
    fail(res, err, "Importing from Jira");
  }
});

router.get("/sources/:id/passages", async (req, res) => {
  const id = intId(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    res.json(await sourcePassages(id));
  } catch (err) {
    fail(res, err, "Reading passages");
  }
});

router.put("/sources/:id", requireAdmin, async (req, res) => {
  const id = intId(req.params.id);
  if (!id || typeof req.body?.active !== "boolean") {
    res.status(400).json({ error: "Send { active: true | false }" });
    return;
  }
  try {
    await setSourceActive(id, req.body.active);
    console.log(`📚 [Knowledge] Source ${id} switched ${req.body.active ? "on" : "off"} by ${req.user?.username ?? "unknown"}`);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, "Changing the source");
  }
});

router.get("/search", async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (!q) {
    res.status(400).json({ error: "Enter something to search for" });
    return;
  }
  try {
    const hits = await searchKnowledge(q, {
      deviceModel: req.query.device_model ? String(req.query.device_model) : null,
      limit: req.query.limit ? Number(req.query.limit) : 5,
      kinds: String(req.query.kind ?? "manual").split(",").filter((k): k is KnowledgeKind => k === "manual" || k === "tickets"),
      confirmedOnly: req.query.confirmed === "1" || req.query.confirmed === "true",
    });
    res.json({ query: q, hits });
  } catch (err) {
    fail(res, err, "Search");
  }
});

export default router;
