// Lawful requests (A1.7): engine-drafted requests, officer edits, supervisor approval, tracker, replies.
import { q, J, nowIso, setting } from "../db/index.ts";
import type { RequestSuggestion } from "../engine-client/types.ts";
import { audit } from "./audit.ts";
import { requireCaseEdit, type User } from "./auth.ts";
import { currentAnalyzeRun, items } from "./state.ts";
import { bad, conflict, forbidden, notFound } from "./util.ts";

export type ReqStatus = "draft" | "submitted" | "returned" | "approved" | "sent" | "reply_in" | "attached";
export const FLOW: ReqStatus[] = ["draft", "submitted", "approved", "sent", "reply_in", "attached"];

/** Legal provisions are kept by the unit's legal cell (editable); the system never picks one. */
// Placeholder list for the hackathon; the legal cell must confirm and maintain it (settings key legal_provisions).
export const DEFAULT_PROVISIONS = [
  "BNSS 2023, s.94 — summons to produce document or other thing",
  "IT (Intermediary Guidelines and Digital Media Ethics Code) Rules 2021, r.3(1)(j) — information from intermediaries",
  "Other — as advised by the legal cell (record in note)",
];
export const provisions = (): string[] => J.p<string[]>(setting("legal_provisions"), DEFAULT_PROVISIONS);

export interface RequestRow {
  id: string; case_id: string; target_type: string; org: string; about: string; status: ReqStatus; provision: string | null;
  draft_template: string | null; draft_text: string; identifiers: string; suggestion: string | null; created_by: string;
  created_at: string; updated_at: string; supervisor_note: string | null; sent_at: string | null; reply_file_id: string | null; source_run_id: string | null;
}

function nextId(caseId: string) {
  const c = q.get<{ case_no: string }>("SELECT case_no FROM cases WHERE id = ?", caseId)!;
  const n = q.get<{ n: number }>("SELECT COUNT(*) AS n FROM lawful_requests WHERE case_id = ?", caseId)!.n + 1;
  return `R-${c.case_no.split("/").pop()}-${String(n).padStart(2, "0")}`;
}

export function createFromSuggestion(user: User, caseId: string, suggestionIndex: number) {
  requireCaseEdit(user, caseId);
  const run = currentAnalyzeRun(caseId);
  const s = items<RequestSuggestion>(run?.id, "request_suggestion")[suggestionIndex];
  if (!s) throw notFound("No such suggestion in the current analysis run");
  const existing = q.get<{ id: string }>("SELECT id FROM lawful_requests WHERE case_id = ? AND org = ? AND identifiers = ?", caseId, s.org, J.s(s.identifiers));
  if (existing) throw conflict(`A request to ${s.org} with these identifiers already exists (${existing.id})`, { id: existing.id });
  const id = nextId(caseId);
  const now = nowIso();
  q.run(`INSERT INTO lawful_requests (id, case_id, target_type, org, about, status, provision, draft_template, draft_text, identifiers, suggestion, created_by, created_at, updated_at, source_run_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, caseId, s.target_type, s.org, s.reason, "draft", null, s.draft.template, s.draft.text, J.s(s.identifiers), J.s(s), user.id, now, now, run?.id ?? null);
  event(id, null, "draft", user, "Created from engine draft");
  audit(user, "request.create", { caseId, target: id, detail: { org: s.org, template: s.draft.template } });
  return getRequest(id)!;
}

export const getRequest = (id: string) => q.get<RequestRow>("SELECT * FROM lawful_requests WHERE id = ?", id);
export const requestsOf = (caseId: string) => q.all<RequestRow>("SELECT * FROM lawful_requests WHERE case_id = ? ORDER BY created_at", caseId);

function event(rid: string, from: string | null, to: string, user: User, note?: string) {
  q.run("INSERT INTO request_events (id, request_id, from_status, to_status, user_id, note, at) VALUES (?,?,?,?,?,?,?)",
    `${rid}-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, rid, from, to, user.id, note ?? null, nowIso());
}

export function updateDraft(user: User, id: string, patch: { draft_text?: string; provision?: string }) {
  const r = getRequest(id);
  if (!r) throw notFound();
  requireCaseEdit(user, r.case_id);
  if (!["draft", "returned"].includes(r.status)) throw conflict(`Only drafts can be edited (status is ${r.status})`);
  if (patch.provision !== undefined && patch.provision !== "" && !provisions().includes(patch.provision)) throw bad("Provision must come from the legal cell's list");
  q.run("UPDATE lawful_requests SET draft_text = COALESCE(?, draft_text), provision = COALESCE(?, provision), updated_at = ? WHERE id = ?",
    patch.draft_text ?? null, patch.provision === undefined ? null : patch.provision || null, nowIso(), id);
  audit(user, "request.edit", { caseId: r.case_id, target: id, detail: { fields: Object.keys(patch) } });
  return getRequest(id)!;
}

const ALLOWED: Record<string, { to: ReqStatus; roles: Array<User["role"]>; needs?: (r: RequestRow) => string | null }[]> = {
  draft: [{ to: "submitted", roles: ["io", "supervisor"], needs: (r) => (r.provision ? null : "Choose the legal provision first") }],
  returned: [{ to: "submitted", roles: ["io", "supervisor"], needs: (r) => (r.provision ? null : "Choose the legal provision first") }],
  submitted: [{ to: "approved", roles: ["supervisor"] }, { to: "returned", roles: ["supervisor"] }],
  approved: [{ to: "sent", roles: ["io", "supervisor"] }],
  sent: [],
  reply_in: [{ to: "attached", roles: ["io", "supervisor"] }],
};

export function transition(user: User, id: string, to: ReqStatus, note?: string) {
  const r = getRequest(id);
  if (!r) throw notFound();
  requireCaseEdit(user, r.case_id);
  const rule = (ALLOWED[r.status] ?? []).find((a) => a.to === to);
  if (!rule) throw conflict(`Cannot move a request from ${r.status} to ${to}`);
  if (!rule.roles.includes(user.role)) throw forbidden(to === "approved" || to === "returned" ? "Only a supervisor can approve or return a request" : "Not permitted for your role");
  const why = rule.needs?.(r);
  if (why) throw bad(why);
  if (to === "returned" && !note?.trim()) throw bad("A returned draft needs the supervisor's note");
  q.run("UPDATE lawful_requests SET status = ?, updated_at = ?, supervisor_note = CASE WHEN ? = 'returned' THEN ? ELSE supervisor_note END, sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END WHERE id = ?",
    to, nowIso(), to, note ?? null, to, nowIso(), id);
  event(id, r.status, to, user, note);
  audit(user, `request.${to}`, { caseId: r.case_id, target: id, detail: { from: r.status, note: note ?? null } });
  return getRequest(id)!;
}

export function markReplyIn(user: User, id: string, fileId: string) {
  const r = getRequest(id);
  if (!r) throw notFound();
  if (!["sent", "reply_in"].includes(r.status)) throw conflict("A reply can only be added to a sent request");
  q.run("UPDATE lawful_requests SET status = 'reply_in', reply_file_id = ?, updated_at = ? WHERE id = ?", fileId, nowIso(), id);
  event(id, r.status, "reply_in", user, `Reply file ${fileId}`);
  audit(user, "request.reply_in", { caseId: r.case_id, target: id, detail: { file_id: fileId } });
}

export function requestView(r: RequestRow) {
  const age = Math.floor((Date.now() - Date.parse(r.sent_at ?? r.created_at)) / 86400000);
  const reminder = r.status === "sent" ? (age >= 14 ? "overdue (14 days)" : age >= 7 ? "reminder due (7 days)" : null) : null;
  const events = q.all<any>("SELECT e.*, u.name AS user_name FROM request_events e LEFT JOIN users u ON u.id = e.user_id WHERE request_id = ? ORDER BY at", r.id);
  return { ...r, identifiers: J.p(r.identifiers, {}), suggestion: J.p(r.suggestion, null), age_days: age, reminder, events, flow: FLOW };
}
