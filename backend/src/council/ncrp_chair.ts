// The Council Chair's verdict on an NCRP account: is it a likely mule? The backend builds a numbered fact brief
// from the imported NCRP rows (deterministic), the Chair (local LLM, structured JSON output) gives a verdict with
// reasons that must cite those fact ids, and the backend checks every citation and the hard facts the verdict must
// not contradict. The result is an AI inference shown next to the evidence, never evidence itself.
import { config } from "../config.ts";
import { q, J, nowIso } from "../db/index.ts";
import { audit, type Actor } from "../services/audit.ts";
import { ncrpAccount } from "../services/ncrp.ts";
import { newId, sha256Hex, canonical } from "../services/util.ts";
import { ollamaChat, type ChatMessage } from "./ollama.ts";

export const VERDICTS = ["likely_mule", "watch", "victim", "intermediary", "insufficient_data"] as const;
export const VERDICT_LABEL: Record<string, string> = {
  likely_mule: "Likely mule", watch: "Watch: suspicious, not yet clear", victim: "Victim / complainant account",
  intermediary: "Intermediary (nodal / merchant pool)", insufficient_data: "Not enough data",
};

type Fact = { id: string; text: string };
const r = (n: number | null | undefined) => "₹" + Math.round(n ?? 0).toLocaleString("en-IN");
const ts = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s.replace(" ", "T") + (s.length === 10 ? "T00:00:00" : "")) : NaN);

/** Median hours between money arriving and the next money leaving (transfer on or cash out), per complaint. */
function turnaround(a: any) {
  const gaps: number[] = [];
  const outs = new Map<string, number[]>();
  for (const o of [...a.outflows, ...a.actions.filter((x: any) => ["atm", "cheque", "aeps", "pos", "csp", "vasp"].includes(x.kind))]) {
    const t = ts(o.txn_date); if (Number.isNaN(t)) continue;
    (outs.get(o.ack) ?? outs.set(o.ack, []).get(o.ack)!).push(t);
  }
  for (const l of outs.values()) l.sort((x, y) => x - y);
  for (const i of a.inflows) {
    const t = ts(i.txn_date); const l = outs.get(i.ack);
    if (Number.isNaN(t) || !l) continue;
    const next = l.find((x) => x >= t);
    if (next !== undefined) gaps.push((next - t) / 3600000);
  }
  if (!gaps.length) return null;
  gaps.sort((x, y) => x - y);
  return { median_h: gaps[Math.floor(gaps.length / 2)], within_24h: gaps.filter((g) => g <= 24).length, n: gaps.length };
}

/** Deterministic, numbered facts about the account. Every number is recomputable from the rows on the page. */
export function buildBrief(acct: string) {
  const a: any = ncrpAccount(acct);
  if (!a.found) return null;
  const s = a.summary ?? { acks: a.complaints.length, received: 0, sent: 0, cash_out: 0, held: 0, senders: 0, receivers: 0, min_layer: null, max_layer: null, is_nodal: 0, nodal_in: 0, recv_rows: 0 };
  const facts: Fact[] = [];
  const add = (text: string) => { const id = `F${facts.length + 1}`; facts.push({ id, text }); return id; };
  const hard: Record<string, string> = {};
  add(`Account ${a.acct}${a.banks[0]?.bank ? ` at ${a.banks[0].bank}` : ""} appears in ${s.acks} separate NCRP complaint(s), at trail layers ${s.min_layer ?? "?"} to ${s.max_layer ?? "?"} (layer 1 = paid directly by the complainant).`);
  add(`It received ${r(s.received)} of disputed complaint money in ${s.recv_rows ?? a.inflows.length} transfer(s) from ${s.senders} different account(s).`);
  add(`It sent ${r(s.sent)} on to ${s.receivers} other account(s).`);
  add(`Cash or crypto withdrawals (ATM, cheque, AEPS, POS, CSP, VASP) reported by banks: ${r(s.cash_out)}.`);
  add(`Amount banks report as put on hold on this account: ${r(s.held)}.`);
  const out = (s.sent ?? 0) + (s.cash_out ?? 0);
  add(s.received > 0 ? `Money moved on (sent + withdrawn) is ${Math.round((out / s.received) * 100)}% of the money received.` : "It received no complaint money in any trail.");
  if (s.is_nodal) hard.nodal = add(`NODAL: the NCRP portal flags ${s.nodal_in} of ${s.recv_rows} transfers into this account as nodal, i.e. a payment-aggregator or merchant settlement pool account that serves many merchants.`);
  else add(`The NCRP portal does not flag transfers into this account as nodal (${s.nodal_in ?? 0} of ${s.recv_rows ?? 0}).`);
  if (s.min_layer === 0 && !s.received) hard.victim = add("VICTIM PATTERN: it only sends money at the first step of trails and receives nothing, which is how a complainant's own account appears.");
  const first = a.complaints.filter((c: any) => c.min_layer === 1 && c.received > 0).length;
  if (first) add(`It received money directly from a complainant (layer 1) in ${first} complaint(s).`);
  const tt = turnaround(a);
  if (tt) add(`Turnaround: the median time from money arriving to the next money leaving is ${tt.median_h < 1 ? `${Math.round(tt.median_h * 60)} minutes` : `${tt.median_h.toFixed(1)} hours`}; ${tt.within_24h} of ${tt.n} credits were followed by a debit within 24 hours.`);
  else add("Turnaround could not be measured (no dated credit followed by a dated debit in the same complaint).");
  if (a.register.length) add(`The account is named in ${a.register.length} complaint-register row(s) (the register's 'Account ID' column).`);
  const kinds = new Map<string, { n: number; amt: number }>();
  for (const x of a.actions) { const k = kinds.get(x.kind_label) ?? { n: 0, amt: 0 }; k.n++; k.amt += x.disputed ?? x.amount ?? 0; kinds.set(x.kind_label, k); }
  if (kinds.size) add(`Bank actions reported: ${[...kinds].map(([k, v]) => `${k} ×${v.n} (${r(v.amt)})`).join("; ")}.`);
  for (const c of [...a.complaints].sort((x: any, y: any) => (y.received + y.sent) - (x.received + x.sent)).slice(0, 5))
    add(`Complaint ${c.ack}: layer ${c.min_layer}${c.max_layer !== c.min_layer ? `–${c.max_layer}` : ""}, received ${r(c.received)}, sent on ${r(c.sent)}, withdrawn ${r(c.cash_out)}, held ${r(c.held)}${c.register?.status ? `, status "${c.register.status}"` : ""}.`);
  for (const t of [...a.inflows].sort((x: any, y: any) => (y.disputed ?? y.amount ?? 0) - (x.disputed ?? x.amount ?? 0)).slice(0, 4))
    add(`Largest credits: ${r(t.disputed ?? t.amount)} from ${t.from_acct ?? "?"} on ${t.txn_date ?? "?"} (complaint ${t.ack}, layer ${t.layer}, UTR ${t.to_utr ?? t.from_utr ?? "?"}).`);
  for (const t of [...a.outflows].sort((x: any, y: any) => (y.disputed ?? y.amount ?? 0) - (x.disputed ?? x.amount ?? 0)).slice(0, 3))
    add(`Largest debits: ${r(t.disputed ?? t.amount)} to ${t.to_acct ?? "?"} (${t.to_bank ?? "?"}) on ${t.txn_date ?? "?"} (complaint ${t.ack}).`);
  if (a.cases?.length) add(`The same account number is also in app case(s) ${a.cases.map((c: any) => c.case_no).join(", ")}.`);
  return { acct: a.acct, facts, hard, summary: s, turnaround_h: tt?.median_h ?? null };
}

const POINT = { type: "object", properties: { explanation: { type: "string" }, fact_ids: { type: "array", items: { type: "string" } } }, required: ["explanation", "fact_ids"] };
const SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: [...VERDICTS] },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    agrees_with_rule_check: { type: "boolean" },
    summary: { type: "string" },
    reasons: { type: "array", items: POINT },
    against: { type: "array", items: POINT },
    next_steps: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "confidence", "agrees_with_rule_check", "summary", "reasons", "against", "next_steps"],
};

const SYSTEM = `You are the Chair of an Indian cyber-crime investigation council. You review whether one bank account in NCRP (National Cybercrime Reporting Portal) money trails is a money mule.
You get numbered facts. The last fact, "RULE CHECK", is the backend's fixed checklist applied to these facts. Your job:
1. Check the rule check against the facts. Keep its verdict unless the facts clearly show it is wrong; if you change it, set agrees_with_rule_check to false and say exactly why in the summary.
2. Explain the verdict to an investigating officer in plain words: what the numbers mean, not a copy of the fact text.
3. Give the strongest points against the verdict.
4. Give 2-4 next steps that follow from these facts.

Verdicts: likely_mule (receives complaint money and quickly passes it on or withdraws it), watch (suspicious, not yet clear), victim (the complainant's own account: it only sends at the first step), intermediary (nodal / payment-aggregator / merchant pool account; it is in many complaints because it serves many merchants), insufficient_data (too little to judge; money that only arrived and was frozen by the bank is not evidence of a mule).
Rules: use ONLY the facts; never invent numbers. Every point cites its fact ids. Never suggest contacting or warning the account holder (that would alert a suspect). Suggest the payment aggregator only for an intermediary. "high" confidence only when several independent facts agree.

Example of the shape of an answer (different account):
{"verdict":"likely_mule","confidence":"high","agrees_with_rule_check":true,
 "summary":"Money from 6 complaints lands here and almost all of it leaves within a few hours, mostly as ATM cash. That is the typical behaviour of a mule account.",
 "reasons":[{"explanation":"It is not a one-off: the account shows up in six different victims' trails.","fact_ids":["F1"]},
            {"explanation":"Nine-tenths of what arrives is moved on or withdrawn, so the account is not keeping the money for itself.","fact_ids":["F2","F6"]},
            {"explanation":"Credits are usually followed by a debit within hours, the rapid in-out pattern.","fact_ids":["F9"]}],
 "against":[{"explanation":"Only one credit came straight from a complainant; at deeper layers the account could be a second-hand recipient.","fact_ids":["F8"]}],
 "next_steps":["Obtain the bank statement for the period of the complaints to confirm the in-and-out pattern.","Obtain KYC and the login IPs and devices used for the withdrawals.","Link the other complaints in which the account appears into one investigation."]}`;

/** The same checklist in code: shown beside the Chair's verdict so a departure is visible at a glance. */
export function ruleVerdict(brief: NonNullable<ReturnType<typeof buildBrief>>) {
  const s = brief.summary, moved = s.received > 0 ? ((s.sent ?? 0) + (s.cash_out ?? 0)) / s.received : 0;
  if (brief.hard.nodal) return { verdict: "intermediary", step: 1, why: `portal nodal flag (${brief.hard.nodal})` };
  if (brief.hard.victim) return { verdict: "victim", step: 2, why: `complainant-account pattern (${brief.hard.victim})` };
  if (moved >= 0.7 && (s.acks >= 2 || (brief.turnaround_h ?? Infinity) <= 24)) return { verdict: "likely_mule", step: 3, why: `${Math.round(moved * 100)}% moved on and ${s.acks >= 2 ? `${s.acks} complaints` : `median turnaround ${brief.turnaround_h?.toFixed(1)} h`}` };
  if (s.acks >= 2 || moved >= 0.5 || s.senders >= 5) return { verdict: "watch", step: 4, why: [s.acks >= 2 && `${s.acks} complaints`, moved >= 0.5 && `${Math.round(moved * 100)}% moved on`, s.senders >= 5 && `${s.senders} senders`].filter(Boolean).join(", ") };
  return { verdict: "insufficient_data", step: 5, why: s.held > 0 && moved < 0.5 ? "money arrived and was held; nothing shows it was passed on" : "too little activity" };
}

export async function chairVerdict(acct: string, actor: Actor, opts: { fresh?: boolean } = {}) {
  const brief = buildBrief(acct);
  if (!brief) return null;
  const model = config.ollama.models.chair;
  const rule = ruleVerdict(brief);
  brief.facts.push({ id: `F${brief.facts.length + 1}`, text: `RULE CHECK: the backend's checklist gives "${rule.verdict}" (step ${rule.step}: ${rule.why}).` });
  const hash = sha256Hex(canonical({ model, facts: brief.facts, v: 3 }));
  if (!opts.fresh) {
    const hit = q.get<any>("SELECT * FROM ncrp_verdicts WHERE acct = ? AND brief_hash = ? AND verdict IS NOT NULL ORDER BY created_at DESC LIMIT 1", brief.acct, hash);
    if (hit) return view(hit, true);
  }
  const user = `FACTS about account ${brief.acct}:\n${brief.facts.map((f) => `${f.id}: ${f.text}`).join("\n")}\n\nReview the RULE CHECK against the facts and answer as JSON.`;
  const messages: ChatMessage[] = [{ role: "system", content: SYSTEM }, { role: "user", content: user }];
  let verdict: any = null, raw = "", error: string | null = null, ms = 0, repaired: string[] | null = null;
  const ask = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await ollamaChat(model, messages, SCHEMA, { maxTokens: 1200 });
        raw = res.content; ms += res.ms;
        const v = JSON.parse(raw);
        if (VERDICTS.includes(v.verdict)) return v;
        error = `invalid verdict "${v.verdict}"`;
      } catch (e) { error = (e as Error).message; }
    }
    return null;
  };
  verdict = await ask();
  // one repair round when the verdict breaks a hard fact: the Chair sees the failed check and reconsiders
  const hardFail = (v: any) => check(v, brief).contradictions.filter((c) => !c.startsWith("The verdict is \"intermediary\", but the portal does not"));
  if (verdict && hardFail(verdict).length) {
    repaired = hardFail(verdict);
    messages.push({ role: "assistant", content: raw }, { role: "user", content: `Your verdict failed these checks:\n- ${repaired.join("\n- ")}\nReconsider with the checklist and answer again as JSON.` });
    const second = await ask();
    if (second) verdict = { ...second, first_verdict: verdict.verdict };
  }
  // never advise alerting a possible suspect: such steps are removed in code and the removal is shown
  let removed_steps: string[] = [];
  if (verdict) {
    const tipOff = /\b(contact|call|inform|notify|warn|ask|approach|reach out to|request)\b[^.]{0,40}\b(account[ -]?holder|customer|owner|suspect)\b/i;
    removed_steps = (verdict.next_steps ?? []).filter((x: string) => tipOff.test(x) && !/\b(KYC|bank|statement)\b/i.test(x.split(/\b(?:account[ -]?holder|customer|owner|suspect)\b/i)[0]));
    verdict.next_steps = (verdict.next_steps ?? []).filter((x: string) => !removed_steps.includes(x));
  }
  const checks = verdict ? { ...check(verdict, brief), rule, repaired, removed_steps } : null;
  const row = { id: newId("ncv"), acct: brief.acct, model, brief_hash: hash, brief: J.s(brief.facts), verdict: verdict ? J.s(verdict) : null, raw, checks: J.s(checks), error: verdict ? null : error, duration_ms: ms, created_by: actor.id, created_at: nowIso() };
  q.run("INSERT INTO ncrp_verdicts (id, acct, model, brief_hash, brief, verdict, raw, checks, error, duration_ms, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    row.id, row.acct, row.model, row.brief_hash, row.brief, row.verdict, row.raw, row.checks, row.error, row.duration_ms, row.created_by, row.created_at);
  audit(actor, "ncrp.chair", { target: brief.acct, detail: { verdict_id: row.id, model, verdict: verdict?.verdict ?? null, confidence: verdict?.confidence ?? null, ungrounded: checks?.ungrounded ?? null, contradictions: checks?.contradictions.length ?? null, error: row.error } });
  return view(row, false);
}

/** Grounding: cited ids must exist; a reason with no valid citation is ungrounded. Hard facts the verdict must respect. */
function check(v: any, brief: NonNullable<ReturnType<typeof buildBrief>>) {
  const ids = new Set(brief.facts.map((f) => f.id));
  const mark = (list: any[]) => (list ?? []).map((x: any) => {
    const text = String(x.explanation ?? x.text ?? "").trim();
    const cites = (x.fact_ids ?? x.cites ?? []).map((c: string) => String(c).trim().toUpperCase());
    const valid = cites.filter((c: string) => ids.has(c)), invalid = cites.filter((c: string) => !ids.has(c));
    // a point that only repeats fact ids ("F2") explains nothing: shown greyed like an ungrounded one
    const explained = text.length > 0 && !/^[\sF\d,.:;\-[\]]*$/i.test(text) && !brief.facts.some((f) => text === f.text || text === `${f.id}: ${f.text}`);
    return { text: explained ? text : text || "(no explanation)", cites: valid, invalid_cites: invalid, grounded: valid.length > 0 && explained };
  });
  const reasons = mark(v.reasons), against = mark(v.against);
  const contradictions: string[] = [];
  if (brief.hard.nodal && v.verdict !== "intermediary") contradictions.push(`The verdict is "${VERDICT_LABEL[v.verdict]}", but ${brief.hard.nodal} says the portal flags this as a nodal / merchant pool account.`);
  if (brief.hard.victim && v.verdict !== "victim") contradictions.push(`The verdict is "${VERDICT_LABEL[v.verdict]}", but ${brief.hard.victim} shows the complainant-account pattern.`);
  if (v.verdict === "victim" && !brief.hard.victim && brief.summary.received > 0) contradictions.push(`The verdict is "victim", but F2 shows the account received ${r(brief.summary.received)} of complaint money.`);
  if (v.verdict === "intermediary" && !brief.hard.nodal) contradictions.push("The verdict is \"intermediary\", but the portal does not flag this account as nodal; treat that as the Chair's opinion only.");
  return { reasons, against, ungrounded: [...reasons, ...against].filter((x) => !x.grounded).length, contradictions };
}

function view(row: any, cached: boolean) {
  const v = typeof row.verdict === "string" ? J.p(row.verdict, null) : row.verdict;
  const checks = typeof row.checks === "string" ? J.p(row.checks, null) : row.checks;
  return {
    id: row.id, acct: row.acct, model: row.model, created_at: row.created_at, duration_ms: row.duration_ms, cached,
    facts: typeof row.brief === "string" ? J.p(row.brief, []) : row.brief,
    verdict: v ? { ...v, label: VERDICT_LABEL[v.verdict], reasons: checks?.reasons ?? v.reasons, against: checks?.against ?? v.against } : null,
    contradictions: checks?.contradictions ?? [], ungrounded: checks?.ungrounded ?? 0, error: row.error,
    rule: checks?.rule ? { ...checks.rule, label: VERDICT_LABEL[checks.rule.verdict], agrees: v ? checks.rule.verdict === v.verdict : null } : null,
    repaired: checks?.repaired ?? null, removed_steps: checks?.removed_steps ?? [], first_verdict: v?.first_verdict ? VERDICT_LABEL[v.first_verdict] : null,
    note: "AI inference by a local 3B model from the facts listed. It is a second opinion for the officer, not evidence.",
  };
}

export function lastVerdict(acct: string) {
  const row = q.get<any>("SELECT * FROM ncrp_verdicts WHERE acct = ? ORDER BY created_at DESC LIMIT 1", acct);
  return row ? view(row, true) : null;
}
