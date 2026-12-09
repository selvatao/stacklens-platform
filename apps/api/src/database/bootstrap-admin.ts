import { pool } from "./db.js";
import { AuthService } from "../services/auth-service.js";

/**
 * Creates the first admin on a new database (for example a fresh Render deploy), from
 * STACKLENS_ADMIN_USERNAME, STACKLENS_ADMIN_EMAIL and STACKLENS_ADMIN_PASSWORD. It does nothing once
 * any admin exists, so changing the variables later never changes or adds an account.
 */
export async function bootstrapAdmin(): Promise<void> {
  const username = process.env.STACKLENS_ADMIN_USERNAME?.trim();
  const email = process.env.STACKLENS_ADMIN_EMAIL?.trim();
  const password = process.env.STACKLENS_ADMIN_PASSWORD;
  if (!username || !email || !password) return;
  const existing = await pool.query(`SELECT 1 FROM users WHERE role IN ('admin', 'super_admin') LIMIT 1`);
  if (existing.rowCount) return;
  if (password.length < 12) {
    console.warn("⚠️ [Admin] STACKLENS_ADMIN_PASSWORD is shorter than 12 characters: no admin created");
    return;
  }
  const user = await new AuthService().register({ username, email, password, role: "admin" });
  console.log(user ? `👤 [Admin] Created the first admin, ${username}` : "⚠️ [Admin] Couldn't create the first admin (username or email taken)");
}
