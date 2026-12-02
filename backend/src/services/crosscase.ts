// Cross-case alerts (A1.6). The entity index, recurrence and alert rule are the engine's (M10 case memory);
// the app stores the alerts, decides who may see them (need-to-know) and handles access grants.
import { q, J, nowIso } from "../db/index.ts";
import type { CrossCaseAlert } from "../engine-client/types.ts";
import { caseAccess, type User } from "./auth.ts";
import { newId } from "./util.ts";

export function storeAlerts(alerts: CrossCaseAlert[], raisedInCase: string, runId: string): string[] {
  const fresh: string[] = [];
  for (const a of alerts) {
    const exists = q.get("SELECT 1 FROM crosscase_alerts WHERE alert_id = ?", a.alert_id);
    if (exists) {
      q.run("UPDATE crosscase_alerts SET json = ? WHERE alert_id = ?", J.s(a), a.alert_id);
    } else {
      q.run("INSERT INTO crosscase_alerts (alert_id, entity_id, entity_type, json, status, raised_in_case, raised_by_run, created_at) VALUES (?,?,?,?,?,?,?,?)",
        a.alert_id, a.entity_id, a.entity_type, J.s(a), "new", raisedInCase, runId, nowIso());
      fresh.push(a.alert_id);
    }
    q.run("DELETE FROM alert_cases WHERE alert_id = ?", a.alert_id);
    for (const c of a.cases) {
      q.run("INSERT OR REPLACE INTO alert_cases (alert_id, case_id, role, role_weight) VALUES (?,?,?,?)", a.alert_id, c.case, c.role, c.role_weight);
    }
  }
  return fresh;
}

interface AlertRow { alert_id: string; entity_id: string; entity_type: string; json: string; status: string; raised_in_case: string | null; created_at: string; dismissed_reason: string | null }

/** An alert as a given user may see it: other cases are redacted unless the user has access. */
export function alertView(user: User, row: AlertRow) {
  const a = J.p<CrossCaseAlert>(row.json);
  const cases = a.cases.map((c) => {
    const acc = caseAccess(user, c.case);
    const meta = q.get<{ case_no: string; title: string; fraud_type: string; owner_id: string }>("SELECT case_no, title, fraud_type, owner_id FROM cases WHERE id = ?", c.case);
    const owner = meta ? q.get<{ name: string }>("SELECT name FROM users WHERE id = ?", meta.owner_id)?.name : undefined;
    const canSee = !!acc || user.role === "r4c_analyst";
    return canSee
      ? { case_id: c.case, visible: true, access: acc ?? "r4c_triage", case_no: meta?.case_no, title: meta?.title, fraud_type: meta?.fraud_type, owner, role: c.role, role_weight: c.role_weight }
      : { case_id: null, visible: false, access: null, case_no: null, title: "Appears in another unit case", fraud_type: null, owner: null, role: null, role_weight: c.role_weight };
  });
  return {
    alert_id: a.alert_id, entity_id: a.entity_id, entity_type: a.entity_type, entity_display: a.entity_display ?? a.entity_id,
    recurrence: a.recurrence, created_utc: a.created_utc, status: row.status, dismissed_reason: row.dismissed_reason,
    raised_in_case: row.raised_in_case, cases,
  };
}

/** Alerts a user is entitled to see at all: R4C analysts and supervisors see the unit's; IOs see alerts touching their cases. */
export function alertsFor(user: User) {
  const rows = q.all<AlertRow>("SELECT * FROM crosscase_alerts ORDER BY created_at DESC");
  return rows
    .filter((r) => {
      if (user.role === "r4c_analyst" || user.role === "supervisor") return true;
      if (user.role !== "io") return false;
      const cs = q.all<{ case_id: string }>("SELECT case_id FROM alert_cases WHERE alert_id = ?", r.alert_id);
      return cs.some((c) => caseAccess(user, c.case_id));
    })
    .map((r) => alertView(user, r));
}

export function getAlertRow(id: string) {
  return q.get<AlertRow>("SELECT * FROM crosscase_alerts WHERE alert_id = ?", id);
}

export function grantAccess(caseId: string, userId: string, by: User, reason: string, days: number, alertId?: string) {
  const id = "G" + Math.floor(100 + Math.random() * 900) + "-" + newId("g").slice(2, 6);
  const expires = new Date(Date.now() + days * 86400000).toISOString();
  q.run("INSERT INTO access_grants (id, case_id, user_id, granted_by, reason, alert_id, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?)",
    id, caseId, userId, by.id, reason, alertId ?? null, expires, nowIso());
  q.run("UPDATE access_requests SET status = 'granted', decided_by = ?, decided_at = ? WHERE case_id = ? AND user_id = ? AND status = 'pending'", by.id, nowIso(), caseId, userId);
  return { grant_id: id, expires_at: expires };
}

export function requestAccess(user: User, alertId: string, reason: string) {
  const cs = q.all<{ case_id: string }>("SELECT case_id FROM alert_cases WHERE alert_id = ?", alertId);
  const hidden = cs.filter((c) => !caseAccess(user, c.case_id));
  const ids: string[] = [];
  for (const c of hidden) {
    const id = newId("areq");
    q.run("INSERT INTO access_requests (id, case_id, user_id, alert_id, reason, status, created_at) VALUES (?,?,?,?,?,?,?)", id, c.case_id, user.id, alertId, reason, "pending", nowIso());
    ids.push(id);
  }
  return ids;
}

export const pendingAccessRequests = () =>
  q.all<any>(`SELECT r.*, u.name AS user_name, c.case_no FROM access_requests r JOIN users u ON u.id = r.user_id JOIN cases c ON c.id = r.case_id WHERE r.status = 'pending' ORDER BY r.created_at`);
