import { Router, type Response } from "express";
import { verifyToken } from "../middleware/auth.js";
import {
  explainIncident,
  getIncident,
  incidentForError,
  IncidentError,
  listIncidents,
  resolveIncident,
} from "../services/incidents/incident-service.js";

/**
 * Incidents (signed-in users):
 *   GET  /api/incidents?status=ongoing|ended|resolved
 *   GET  /api/incidents/by-error/:errorId     the incident an error belongs to, or null
 *   GET  /api/incidents/:id                   with members in the order they first appeared
 *   POST /api/incidents/:id/explain           AI explanation, on request only (one paid AI call), saved
 *   POST /api/incidents/:id/resolve  { note } also resolves its open errors with the note
 */
const router = Router();
router.use(verifyToken);

function fail(res: Response, err: any) {
  if (err instanceof IncidentError) return res.status(err.status).json({ message: err.message });
  console.error("[incidents] error:", err);
  return res.status(500).json({ message: "Something went wrong with incidents" });
}

function idParam(value: string): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

router.get("/", async (req, res) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    res.json({ incidents: await listIncidents({ status, limit }) });
  } catch (err) {
    fail(res, err);
  }
});

router.get("/by-error/:errorId", async (req, res) => {
  const errorId = idParam(req.params.errorId);
  if (!errorId) return res.status(400).json({ message: "Invalid error id" });
  try {
    res.json({ incident: await incidentForError(errorId) });
  } catch (err) {
    fail(res, err);
  }
});

router.get("/:id", async (req, res) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid incident id" });
  try {
    res.json({ incident: await getIncident(id) });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/:id/explain", async (req, res) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid incident id" });
  try {
    res.json({ incident: await explainIncident(id) });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/:id/resolve", async (req: any, res) => {
  const id = idParam(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid incident id" });
  try {
    const note = typeof req.body?.note === "string" ? req.body.note : "";
    res.json({ incident: await resolveIncident(id, req.user?.id, note) });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
