// Cases and dashboard aggregates.
import { q, nowIso } from "../db/index.ts";
import { audit } from "./audit.ts";
import { UNIT, visibleCaseIds, type User } from "./auth.ts";
import { filesOf } from "./evidence.ts";
import { analysisOf, complaintsOf, currentAnalyzeRun } from "./state.ts";
import { conflict, newId } from "./util.ts";

export interface CaseRow { id: string; case_no: string; title: string; fraud_type: string; status: string; owner_id: string; unit: string; summary: string | null; created_at: string }

export function createCase(user: User, input: { case_no?: string; title: string; fraud_type: string; summary?: string; owner_id?: string }) {
  const id = newId("case");
  const n = q.get<{ n: number }>("SELECT COUNT(*) AS n FROM cases")!.n;
  const caseNo = input.case_no?.trim() || `DS/CYB/2026/${String(500 + n).padStart(4, "0")}`;
  if (q.get("SELECT 1 FROM cases WHERE case_no = ?", caseNo)) throw conflict(`Case number ${caseNo} already exists`);
  const owner = input.owner_id ?? user.id;
  q.run("INSERT INTO cases (id, case_no, title, fraud_type, status, owner_id, unit, summary, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    id, caseNo, input.title, input.fraud_type, "open", owner, UNIT, input.summary ?? null, nowIso());
  q.run("INSERT INTO case_members (case_id, user_id, member_role) VALUES (?,?,?)", id, owner, "owner");
  audit(user, "case.create", { caseId: id, target: caseNo, detail: { title: input.title, owner } });
  return getCase(id)!;
}

export const getCase = (id: string) => q.get<CaseRow>("SELECT * FROM cases WHERE id = ?", id);

export function caseSummary(c: CaseRow) {
  const a = analysisOf(currentAnalyzeRun(c.id)?.id);
  const files = filesOf(c.id);
  const complaints = complaintsOf(c.id);
  const loss = complaints.flatMap((x) => x.victims).reduce((s, v) => s + v.loss_amount, 0);
  const located = a.trails.reduce((s, t) => s + (t.amount * t.traced_pct) / 100, 0);
  const hops = a.edges.length ? Math.max(...a.edges.map((e) => e.hop_level)) : 0;
  const candidates = a.edges.filter((e) => e.status === "candidate").length;
  const bands = a.risk.filter((r) => !r.is_victim).map((r) => r.final_band);
  const top = bands.includes("high") ? "high" : bands.includes("medium") ? "medium" : bands.includes("watch") ? "watch" : bands.length ? "low" : null;
  const reqs = q.all<{ status: string; updated_at: string }>("SELECT status, updated_at FROM lawful_requests WHERE case_id = ?", c.id);
  const mapping = files.filter((f) => f.stage === "needs_mapping");
  const replyIn = reqs.filter((r) => r.status === "reply_in").length;
  const awaitingApproval = reqs.filter((r) => r.status === "submitted").length;
  const alerts = q.all<{ alert_id: string }>("SELECT a.alert_id FROM alert_cases a JOIN crosscase_alerts x ON x.alert_id = a.alert_id WHERE a.case_id = ? AND x.status != 'dismissed'", c.id).length;
  let next = "Upload evidence", nextRank = 9, nextLink = `/cases/${c.id}/evidence`;
  if (mapping.length) { next = `Fix mapping, file ${mapping[0].label}`; nextRank = 1; nextLink = `/cases/${c.id}/evidence/fix/${mapping[0].id}`; }
  else if (replyIn) { next = "Reply in · review and attach"; nextRank = 2; nextLink = `/cases/${c.id}/requests`; }
  else if (alerts) { next = "Cross-case alert"; nextRank = 3; nextLink = `/crosscase`; }
  else if (candidates) { next = `${candidates} link${candidates > 1 ? "s" : ""} to confirm`; nextRank = 4; nextLink = `/cases/${c.id}/trail`; }
  else if (awaitingApproval) { next = "Awaiting supervisor approval"; nextRank = 5; nextLink = `/cases/${c.id}/requests`; }
  else if (a.requests.length && !reqs.length) { next = "Draft requests suggested"; nextRank = 6; nextLink = `/cases/${c.id}/requests`; }
  else if (files.length) { next = "Review the trail"; nextRank = 7; nextLink = `/cases/${c.id}/trail`; }
  const owner = q.get<{ name: string }>("SELECT name FROM users WHERE id = ?", c.owner_id)?.name ?? c.owner_id;
  return {
    ...c, owner_name: owner, files: files.length, loss, located: Math.round(located), hops, candidates, top_band: top,
    open_hops: a.trails.filter((t) => t.traced_pct < 100).length, files_needing_mapping: mapping.length,
    failed_rows: mapping.reduce((s, f) => s + (Number((f.stage_detail ?? "").match(/^(\d+)/)?.[1]) || 0), 0),
    requests_open: reqs.filter((r) => !["attached", "draft"].includes(r.status)).length, alerts,
    next_action: next, next_rank: nextRank, next_link: nextLink, analyzed: !!a.run,
  };
}

export function listCases(user: User) {
  const ids = visibleCaseIds(user);
  return ids.map((id) => getCase(id)!).filter(Boolean).map(caseSummary).sort((a, b) => a.next_rank - b.next_rank || b.created_at.localeCompare(a.created_at));
}

export function dashboard(user: User) {
  const cases = listCases(user);
  const mine = cases.filter((c) => c.owner_id === user.id || user.role === "supervisor");
  const reqs = q.all<{ case_id: string; status: string; sent_at: string | null }>(`SELECT case_id, status, sent_at FROM lawful_requests WHERE status IN ('sent')`).filter((r) => cases.some((c) => c.id === r.case_id));
  const overdue = reqs.filter((r) => r.sent_at && Date.now() - Date.parse(r.sent_at) > 14 * 86400000).length;
  const queue = q.all<any>(`SELECT f.id, f.label, f.original_name, f.source, f.stage, f.stage_detail, f.case_id FROM evidence_files f WHERE f.stage IN ('queued','processing','sealed','waiting_engine') ORDER BY f.received_at DESC LIMIT 20`).filter((f) => cases.some((c) => c.id === f.case_id));
  const g = q.get<{ n: number; c: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(from_cache),0) AS c FROM gateway_log WHERE at >= ?", new Date(Date.now() - 86400000).toISOString())!;
  return {
    user, cases,
    tiles: {
      open_cases: mine.length, untraced: mine.filter((c) => c.open_hops > 0).length,
      files_needing_mapping: mine.reduce((s, c) => s + c.files_needing_mapping, 0), failed_rows: mine.reduce((s, c) => s + c.failed_rows, 0),
      requests_awaiting: reqs.length, requests_overdue: overdue,
    },
    queue, gateway: { lookups_today: g.n, from_cache: g.c },
  };
}

export const caseMembers = (caseId: string) => q.all<any>("SELECT m.user_id, m.member_role, u.name, u.role FROM case_members m JOIN users u ON u.id = m.user_id WHERE m.case_id = ?", caseId);
