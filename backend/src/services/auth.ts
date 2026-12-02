// Hackathon auth: pick a seeded user (role switcher). MFA is future work (A1.9).
import crypto from "node:crypto";
import { q, nowIso } from "../db/index.ts";
import { forbidden, HttpError } from "./util.ts";

export type Role = "io" | "supervisor" | "r4c_analyst" | "administrator" | "auditor";
export interface User { id: string; name: string; role: Role; unit: string }

export const UNIT = "Cyber cell · District unit";
const SEED: User[] = [
  { id: "io_a", name: "Officer A", role: "io", unit: UNIT },
  { id: "io_b", name: "Officer B", role: "io", unit: UNIT },
  { id: "sup_1", name: "Supervisor S", role: "supervisor", unit: UNIT },
  { id: "r4c_1", name: "Analyst R (R4C)", role: "r4c_analyst", unit: UNIT },
  { id: "admin_1", name: "Administrator", role: "administrator", unit: UNIT },
  { id: "aud_1", name: "Auditor", role: "auditor", unit: UNIT },
];

export function seedUsers() {
  for (const u of SEED) {
    q.run("INSERT OR IGNORE INTO users (id, name, role, unit, created_at) VALUES (?,?,?,?,?)", u.id, u.name, u.role, u.unit, nowIso());
  }
}

export const listUsers = () => q.all<User>("SELECT id, name, role, unit FROM users ORDER BY rowid");
export const getUser = (id: string) => q.get<User>("SELECT id, name, role, unit FROM users WHERE id = ?", id);

export function login(userId: string) {
  const u = getUser(userId);
  if (!u) throw new HttpError(401, "Unknown user");
  const token = crypto.randomBytes(24).toString("hex");
  q.run("INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)", token, u.id, nowIso());
  return { token, user: u };
}

export function userForToken(token: string | undefined): User | null {
  if (!token) return null;
  const r = q.get<User>("SELECT u.id, u.name, u.role, u.unit FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?", token);
  return r ?? null;
}

export function logout(token: string) {
  q.run("DELETE FROM sessions WHERE token = ?", token);
}

// ---- need-to-know access -------------------------------------------------------------

export function activeGrant(caseId: string, userId: string) {
  return q.get<{ id: string; expires_at: string; reason: string; alert_id: string | null }>(
    "SELECT id, expires_at, reason, alert_id FROM access_grants WHERE case_id = ? AND user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
    caseId, userId, nowIso(),
  );
}

export function isMember(caseId: string, userId: string) {
  return !!q.get("SELECT 1 FROM case_members WHERE case_id = ? AND user_id = ?", caseId, userId);
}

/** How a user may see a case: "own" (member), "unit" (supervisor), "grant" (time-limited), or null. */
export function caseAccess(user: User, caseId: string): "own" | "unit" | "grant" | null {
  const c = q.get<{ unit: string }>("SELECT unit FROM cases WHERE id = ?", caseId);
  if (!c) return null;
  if (user.role === "administrator" || user.role === "auditor") return null;
  if (isMember(caseId, user.id)) return "own";
  if (user.role === "supervisor" && c.unit === user.unit) return "unit";
  if (activeGrant(caseId, user.id)) return "grant";
  return null;
}

export function requireCaseView(user: User, caseId: string) {
  const a = caseAccess(user, caseId);
  if (!a) throw forbidden("You do not have access to this case (need-to-know)");
  return a;
}

export function requireCaseEdit(user: User, caseId: string) {
  const a = caseAccess(user, caseId);
  if (a === "own" || a === "unit") return a;
  throw forbidden("Only the case's officers or the unit supervisor can change this case");
}

export function requireRole(user: User, ...roles: Role[]) {
  if (!roles.includes(user.role)) throw forbidden(`Requires role: ${roles.join(" or ")}`);
}

export function visibleCaseIds(user: User): string[] {
  if (user.role === "administrator" || user.role === "auditor") return [];
  const rows = q.all<{ id: string }>(
    `SELECT c.id FROM cases c WHERE
       EXISTS (SELECT 1 FROM case_members m WHERE m.case_id = c.id AND m.user_id = ?)
       OR (? = 'supervisor' AND c.unit = ?)
       OR EXISTS (SELECT 1 FROM access_grants g WHERE g.case_id = c.id AND g.user_id = ? AND g.expires_at > ?)`,
    user.id, user.role, user.unit, user.id, nowIso(),
  );
  return rows.map((r) => r.id);
}
