import { Router, type Request, type Response } from "express";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { verifyToken, requireAdmin } from "../middleware/auth.js";
import {
  ACTIONS,
  ACTION_LABELS,
  CLEARABLE_ROOTS,
  claimActions,
  createRunner,
  decide,
  deleteRunbook,
  deleteRunner,
  findRunnerByToken,
  HealError,
  healSettings,
  setHealEnabled,
  listActions,
  listRunbooks,
  listRunners,
  reportResult,
  rotateRunnerToken,
  saveRunbook,
} from "../services/heal/heal-service.js";

/**
 * Auto-heal.
 *   Runners (runner token as Authorization: Bearer slr_…):
 *     POST /api/heal/runner/poll                 → approved actions for this runner, now marked running
 *     POST /api/heal/runner/actions/:id/result   { ok, output }
 *   Signed-in users: GET /api/heal/actions (?errorId=, ?status=)
 *   Signed-in users: GET /api/heal/settings   { enabled } — the master switch
 *   Admins: approve or reject actions; manage runbooks and runners; PUT /api/heal/settings { enabled }.
 */
const router = Router();
const admin = [verifyToken, requireAdmin];

function fail(res: Response, err: any) {
  if (err instanceof HealError) return res.status(err.status).json({ error: err.message });
  if (err instanceof z.ZodError) return res.status(400).json({ error: err.errors[0]?.message ?? "Invalid request" });
  console.error("[heal] error:", err);
  return res.status(500).json({ error: "Something went wrong" });
}

function idParam(req: Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new HealError(400, "Invalid id");
  return id;
}

// ---------- runners ----------

/** The runner script, so a runner can be started with only Docker. It holds no secrets. */
const here = dirname(fileURLToPath(import.meta.url));
const RUNNER_SCRIPT_PATHS = [
  resolve(process.cwd(), "services/heal-runner/heal-runner.mjs"),
  resolve(process.cwd(), "../../services/heal-runner/heal-runner.mjs"),
  resolve(here, "../../../../services/heal-runner/heal-runner.mjs"),
];

router.get("/runner.mjs", async (_req, res) => {
  for (const p of RUNNER_SCRIPT_PATHS) {
    try {
      const script = await readFile(p, "utf8");
      return res.type("text/javascript").send(script);
    } catch {
      // try the next location
    }
  }
  res.status(404).json({ error: "Runner script not found on this server" });
});

async function runnerFrom(req: Request) {
  const auth = req.get("authorization") || "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const runner = token ? await findRunnerByToken(token) : null;
  if (!runner) throw new HealError(401, "Missing or unknown runner token");
  if (!runner.isActive) throw new HealError(403, "This runner is paused");
  return runner;
}

router.post("/runner/poll", async (req, res) => {
  try {
    const runner = await runnerFrom(req);
    res.json({ runner: runner.name, actions: await claimActions(runner.id) });
  } catch (err) {
    fail(res, err);
  }
});

const resultBody = z.object({ ok: z.boolean(), output: z.string().max(10_000).default(""), durationMs: z.number().min(0).optional() });

router.post("/runner/actions/:id/result", async (req, res) => {
  try {
    const runner = await runnerFrom(req);
    const body = resultBody.parse(req.body ?? {});
    await reportResult(runner.id, idParam(req), body.ok, body.output, body.durationMs);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

const runnerName = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/, "Use 2-63 letters, digits, dots, dashes or underscores");

router.get("/runners", ...admin, async (_req, res) => {
  try {
    res.json({ runners: await listRunners() });
  } catch (err) {
    fail(res, err);
  }
});

// The token is returned once, here and on rotate.
router.post("/runners", ...admin, async (req: any, res) => {
  try {
    const { name } = z.object({ name: runnerName }).parse(req.body ?? {});
    res.status(201).json(await createRunner(name, req.user?.id));
  } catch (err) {
    fail(res, err);
  }
});

router.post("/runners/:id/rotate", ...admin, async (req, res) => {
  try {
    res.json(await rotateRunnerToken(idParam(req)));
  } catch (err) {
    fail(res, err);
  }
});

router.delete("/runners/:id", ...admin, async (req, res) => {
  try {
    await deleteRunner(idParam(req));
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------- master switch ----------

router.get("/settings", verifyToken, async (_req, res) => {
  try {
    res.json(await healSettings());
  } catch (err) {
    fail(res, err);
  }
});

router.put("/settings", ...admin, async (req: any, res) => {
  try {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body ?? {});
    res.json(await setHealEnabled(enabled, req.user?.id));
  } catch (err) {
    fail(res, err);
  }
});

// ---------- runbooks ----------

const runbookBody = z.object({
  name: z.string().trim().min(2).max(80),
  enabled: z.boolean().default(true),
  matchText: z.string().max(300),
  matchService: z.string().max(128).nullable().optional(),
  action: z.enum(ACTIONS),
  target: z.string().max(128),
  path: z.string().max(512).nullable().optional(),
  runnerId: z.number().int().positive().nullable(),
  maxPerHour: z.number().int().min(1).max(20).default(3),
  cooldownMinutes: z.number().int().min(1).max(1440).default(10),
  verifyMinutes: z.number().int().min(1).max(60).default(2),
});

router.get("/runbooks", ...admin, async (_req, res) => {
  try {
    res.json({
      runbooks: await listRunbooks(),
      actions: ACTIONS.map((a) => ({ value: a, label: ACTION_LABELS[a] })),
      clearableRoots: CLEARABLE_ROOTS,
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/runbooks", ...admin, async (req: any, res) => {
  try {
    res.status(201).json({ runbook: await saveRunbook(runbookBody.parse(req.body ?? {}) as any, undefined, req.user?.id) });
  } catch (err) {
    fail(res, err);
  }
});

router.put("/runbooks/:id", ...admin, async (req, res) => {
  try {
    res.json({ runbook: await saveRunbook(runbookBody.parse(req.body ?? {}) as any, idParam(req)) });
  } catch (err) {
    fail(res, err);
  }
});

router.delete("/runbooks/:id", ...admin, async (req, res) => {
  try {
    await deleteRunbook(idParam(req));
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------- actions ----------

router.get("/actions", verifyToken, async (req, res) => {
  try {
    const errorId = Number(req.query.errorId);
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    res.json({
      actions: await listActions({
        errorId: Number.isInteger(errorId) && errorId > 0 ? errorId : undefined,
        status,
        limit: Number(req.query.limit) || undefined,
      }),
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/actions/:id/approve", ...admin, async (req: any, res) => {
  try {
    res.json({ action: await decide(idParam(req), true, req.user.id) });
  } catch (err) {
    fail(res, err);
  }
});

router.post("/actions/:id/reject", ...admin, async (req: any, res) => {
  try {
    res.json({ action: await decide(idParam(req), false, req.user.id) });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
