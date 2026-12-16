import { Router } from "express";
import { verifyToken, requireAdmin } from "../middleware/auth.js";
import { emailStatus, sendTestEmail } from "../services/notify/email.js";

/**
 * Notification settings (admins):
 *   GET  /api/notify/email        whether email alerts are set up; recipients masked, key never returned
 *   POST /api/notify/email/test   sends one sample alert; answers 200 with { ok, reason }
 */
const router = Router();
router.use(verifyToken, requireAdmin);

router.get("/email", (_req, res) => {
  res.json(emailStatus());
});

router.post("/email/test", async (req: any, res) => {
  const result = await sendTestEmail(req.user?.username);
  // Always 200: whether the email went out is in { ok, reason }, so the reason reaches the page.
  res.json(result);
});

export default router;
