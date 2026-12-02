// AI Council debate orchestrator (A2.3): opening → probes → rebuttal rounds (early stop on consensus) →
// Chair verdict. Structured outputs, one retry on invalid JSON, grounding check on every cited ID.
import { config } from "../config.ts";
import { q, J, nowIso } from "../db/index.ts";
import { audit } from "../services/audit.ts";
import type { User } from "../services/auth.ts";
import { bus } from "../services/events.ts";
import { runProbe, type ProbeSpec } from "../services/probes.ts";
import { canonical, newId, sha256Hex } from "../services/util.ts";
import { storeProposal, type ProposedAction } from "./actions.ts";
import { buildBrief, type Scope } from "./brief.ts";
import { councilAvailability, ollamaChat, type ChatMessage } from "./ollama.ts";
import { ROLE_PROMPTS, SCHEMAS, briefMessage, type Role } from "./prompts.ts";

const DEBATERS: Role[] = ["prosecutor", "defence", "auditor"];

interface Msg { agent: Role; round: number; phase: string; content: any; grounded: boolean; ungrounded: string[] }

export async function startDebate(user: User, caseId: string, scope: Scope) {
  const avail = await councilAvailability();
  if (!avail.ollama) throw Object.assign(new Error(`AI Council unavailable: Ollama not reachable at ${config.ollama.url} (${avail.error})`), { status: 503 });
  const missing = avail.roles.filter((r) => !r.available);
  if (missing.length) throw Object.assign(new Error(`AI Council unavailable: model(s) not pulled: ${missing.map((m) => `${m.role}=${m.model}`).join(", ")}. Run: ${missing.map((m) => `ollama pull ${m.model}`).join(" && ")}`), { status: 503 });
  const { brief, data, ids, hash, run_id } = buildBrief(caseId, scope);
  if (!run_id) throw Object.assign(new Error("Run the analysis before convening the council"), { status: 400 });
  const id = newId("deb");
  const settings = { rounds: config.ollama.rounds, temperature: config.ollama.temperature, max_tokens: config.ollama.maxTokens, sequential: config.ollama.sequential, timeout_s: config.ollama.timeoutS };
  q.run("INSERT INTO council_debates (id, case_id, scope, status, brief_hash, brief, models, settings, analyze_run_id, started_by, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    id, caseId, J.s(scope), "running", hash, J.s({ brief, data }), J.s(config.ollama.models), J.s(settings), run_id, user.id, nowIso());
  audit(user, "council.start", { caseId, target: id, detail: { scope, brief_hash: hash, models: config.ollama.models } });
  void runDebate(id, caseId, brief, data, ids, user).catch((e) => {
    q.run("UPDATE council_debates SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", (e as Error).message, nowIso(), id);
    bus.emitEvent({ type: "council", case_id: caseId, data: { debate_id: id, event: "failed", error: (e as Error).message } });
  });
  return id;
}

function emit(caseId: string, debateId: string, event: string, data: unknown = {}) {
  bus.emitEvent({ type: "council", case_id: caseId, data: { debate_id: debateId, event, ...(data as object) } });
}

let seqCounter = 0;
function saveMessage(debateId: string, m: Omit<Msg, "grounded" | "ungrounded"> & { model: string; raw: string | null; grounded: boolean | null; ungrounded: string[]; prompt_hash: string; note?: string; ms?: number }) {
  const id = newId("msg");
  q.run(`INSERT INTO council_messages (id, debate_id, seq, round, phase, agent, model, content, raw, grounded, ungrounded_ids, prompt_hash, note, duration_ms, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, debateId, ++seqCounter, m.round, m.phase, m.agent, m.model, J.s(m.content), m.raw, m.grounded === null ? null : m.grounded ? 1 : 0, J.s(m.ungrounded), m.prompt_hash, m.note ?? null, m.ms ?? null, nowIso());
  return id;
}

/** Marks each claim grounded only if it cites at least one ID and every cited ID exists. */
function ground(obj: any, ids: Set<string>) {
  const bad = new Set<string>();
  const check = (c: any) => {
    const cs: string[] = Array.isArray(c?.cites) ? c.cites.map(String) : [];
    const unknown = cs.filter((x) => !ids.has(x));
    unknown.forEach((u) => bad.add(u));
    c.grounded = cs.length > 0 && unknown.length === 0;
    c.unknown_ids = unknown;
    return c.grounded;
  };
  for (const k of ["claims", "new_claims", "responses", "verdicts", "suggestions", "proposed_actions", "actions"]) (obj?.[k] ?? []).forEach(check);
  const all = ["claims", "new_claims", "responses", "verdicts", "suggestions"].flatMap((k) => obj?.[k] ?? []);
  return { grounded: all.length > 0 && all.some((c: any) => c.grounded), ungrounded: [...bad] };
}

async function ask(role: Role, messages: ChatMessage[], schema: object) {
  const model = config.ollama.models[role];
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const msgs = attempt === 0 ? messages : [...messages, { role: "assistant" as const, content: last.slice(0, 2000) }, { role: "user" as const, content: "That was not valid JSON for the schema. Reply again with valid JSON only." }];
    const r = await ollamaChat(model, msgs, schema);
    last = r.content;
    try { return { model, raw: r.content, json: JSON.parse(r.content), ms: r.ms, retried: attempt > 0 }; } catch { /* retry once */ }
  }
  return { model, raw: last, json: null, ms: 0, retried: true };
}

async function runDebate(debateId: string, caseId: string, brief: any, data: Record<string, string>, ids: Set<string>, user: User) {
  const base = briefMessage(brief, data);
  const transcript: Msg[] = [];
  const proposals: ProposedAction[] = [];
  const rounds = Math.max(0, config.ollama.rounds);
  const each = async <T>(fn: (r: Role) => Promise<T>): Promise<T[]> =>
    config.ollama.sequential ? DEBATERS.reduce(async (acc, r) => [...(await acc), await fn(r)], Promise.resolve([] as T[])) : Promise.all(DEBATERS.map(fn));

  const turn = async (role: Role, round: number, phase: string, userMsg: string, schema: object) => {
    emit(caseId, debateId, "thinking", { agent: role, round, phase });
    const messages: ChatMessage[] = [{ role: "system", content: ROLE_PROMPTS[role] }, { role: "user", content: userMsg }];
    const prompt_hash = sha256Hex(canonical(messages));
    let res: Awaited<ReturnType<typeof ask>>;
    try { res = await ask(role, messages, schema); }
    catch (e) {
      const note = `model call failed: ${(e as Error).message}`;
      saveMessage(debateId, { agent: role, round, phase, content: null, model: config.ollama.models[role], raw: null, grounded: null, ungrounded: [], prompt_hash, note });
      emit(caseId, debateId, "message", { agent: role, round, phase, content: null, note });
      return null;
    }
    if (!res.json) {
      const note = "invalid JSON after one retry — dropped";
      saveMessage(debateId, { agent: role, round, phase, content: null, model: res.model, raw: res.raw.slice(0, 4000), grounded: null, ungrounded: [], prompt_hash, note, ms: res.ms });
      emit(caseId, debateId, "message", { agent: role, round, phase, content: null, note });
      return null;
    }
    const g = ground(res.json, ids);
    const m: Msg = { agent: role, round, phase, content: res.json, grounded: g.grounded, ungrounded: g.ungrounded };
    const mid = saveMessage(debateId, { ...m, model: res.model, raw: res.raw.slice(0, 8000), prompt_hash, ms: res.ms, note: res.retried ? "retried once" : undefined });
    transcript.push(m);
    emit(caseId, debateId, "message", { message_id: mid, agent: role, round, phase, content: res.json, grounded: g.grounded, ungrounded: g.ungrounded });
    for (const a of [...(res.json.proposed_actions ?? []), ...(res.json.actions ?? [])]) if (a?.grounded) proposals.push({ ...a, proposed_by: a.proposed_by ?? role });
    return res.json;
  };

  // 1. opening
  const openings = await each((r) => turn(r, 0, "opening", `${base}\n\nGive your opening review: claims (each citing IDs), up to two PATTERN probes worth running, and any proposed actions.`, SCHEMAS.opening));
  // 2. probes (read-only)
  const probeResults: any[] = [];
  openings.forEach((o, i) => (o?.probes ?? []).slice(0, 2).forEach((p: ProbeSpec & { why?: string }) => {
    const { why, ...spec } = p as any;
    const r = runProbe(caseId, spec, { debateId, agent: DEBATERS[i], by: user.id });
    probeResults.push({ agent: DEBATERS[i], why: why ?? null, spec, ok: r.ok, error: r.ok ? null : (r as any).error, row_count: r.row_count, rows: r.rows.slice(0, 15), probe_id: r.probe_id });
  }));
  if (probeResults.length) {
    saveMessage(debateId, { agent: "chair", round: 0, phase: "probes", content: probeResults, model: "backend", raw: null, grounded: null, ungrounded: [], prompt_hash: "-" });
    emit(caseId, debateId, "probes", { results: probeResults });
  }
  // 3. rebuttals
  for (let round = 1; round <= rounds; round++) {
    const others = transcript.filter((m) => m.content).map((m) => ({ agent: m.agent, round: m.round, phase: m.phase, claims: (m.content.claims ?? m.content.new_claims ?? []).map((c: any) => ({ ref: `${m.agent}:${c.id}`, text: c.text, stance: c.stance, cites: c.cites, grounded: c.grounded })), responses: m.content.responses ?? [] }));
    const res = await each((r) => turn(r, round, "rebuttal", `${base}\n\nDEBATE SO FAR:\n${JSON.stringify(others)}\n\nPROBE RESULTS (candidate patterns, inferences):\n${JSON.stringify(probeResults)}\n\nRespond to the other agents' claims by ref (agree / dispute / refine, citing IDs). Add new claims only if needed.`, SCHEMAS.rebuttal));
    const consensus = res.every((x) => x && (x.new_claims ?? []).length === 0 && (x.responses ?? []).every((y: any) => y.position === "agree"));
    if (consensus) { emit(caseId, debateId, "consensus", { round }); break; }
  }
  // 4. chair verdict
  const digest = transcript.filter((m) => m.content).map((m) => ({ agent: m.agent, round: m.round, phase: m.phase, grounded: m.grounded, content: m.content }));
  const verdict = await turn("chair", rounds + 1, "verdict", `${base}\n\nFULL DEBATE:\n${JSON.stringify(digest).slice(0, 24000)}\n\nPROBE RESULTS:\n${JSON.stringify(probeResults).slice(0, 4000)}\n\nPROPOSALS SO FAR:\n${JSON.stringify(proposals)}\n\nGive verdicts, ranked suggestions and the final action list.`, SCHEMAS.verdict);
  // Final actions: the Chair's grounded list (falls back to the agents' grounded proposals if the Chair failed)
  const finals: ProposedAction[] = verdict ? (verdict.actions ?? []).filter((a: any) => a.grounded) : proposals;
  const seen = new Set<string>();
  const stored: string[] = [];
  for (const a of finals) {
    const key = `${a.type}:${canonical(a.payload)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const excerpt = transcript.find((m) => m.agent === a.proposed_by)?.content?.claims?.find((c: any) => (c.cites ?? []).some((x: string) => (a.cites ?? []).includes(x)))?.text;
    const aid = storeProposal(debateId, caseId, { ...a, excerpt });
    if (aid) stored.push(aid);
  }
  q.run("UPDATE council_debates SET status = 'done', verdict = ?, finished_at = ? WHERE id = ?", J.s(verdict ?? { verdicts: [], suggestions: [], actions: [], note: "Chair produced no valid verdict" }), nowIso(), debateId);
  audit(user, "council.done", { caseId, target: debateId, detail: { messages: transcript.length, actions: stored.length, probes: probeResults.length } });
  emit(caseId, debateId, "done", { actions: stored });
}

export function debateView(id: string) {
  const d = q.get<any>("SELECT * FROM council_debates WHERE id = ?", id);
  if (!d) return null;
  const messages = q.all<any>("SELECT * FROM council_messages WHERE debate_id = ? ORDER BY seq, created_at", id).map((m) => ({ ...m, content: J.p(m.content, null), ungrounded_ids: J.p(m.ungrounded_ids, []), grounded: m.grounded === null ? null : !!m.grounded, raw: undefined }));
  const actions = q.all<any>("SELECT * FROM council_actions WHERE debate_id = ? ORDER BY created_at", id).map((r) => ({ ...r, payload: J.p(r.payload, {}), cites: J.p(r.cites, []), preview: J.p(r.preview, null), result: J.p(r.result, null), grounded: !!r.grounded }));
  return { ...d, scope: J.p(d.scope, {}), models: J.p(d.models, {}), settings: J.p(d.settings, {}), verdict: J.p(d.verdict, null), brief: undefined, messages, actions, label: "AI inference, not evidence" };
}
