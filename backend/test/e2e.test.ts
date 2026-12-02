// End to end on the real analysis engine (spawn mode) with the engine's sample case uploaded as an officer would:
// upload → hash/seal → ingest (incl. OCR of the scanned statement) → analyze → bands and trails → need-to-know →
// row fix (re-ingest with an override, original untouched) → requests workflow → reply preview/attach →
// cross-case alert, R4C grant, masking → probes → council actions (dry-run preview, apply, roll back) → reports → audit.
// Slow: the first run parses every sample statement (and OCRs the scanned one unless `npm run setup:engine -- --warm` ran).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { CASE_A_FILES, CASE_B_FILES, LAW, setupEnv, startHarness, type Harness } from "./helpers.ts";

setupEnv("e2e");
let h: Harness;
let A = "", B = "";

before(async () => {
  h = await startHarness();
  A = (await h.api("io_a", "POST", "/cases", { title: "Online investment fraud (trading app)", fraud_type: "Investment fraud", case_no: "DS/CYB/2026/0601" })).json.id;
  B = (await h.api("io_b", "POST", "/cases", { title: "Task scam", fraud_type: "Job task scam", case_no: "DS/CYB/2026/0602" })).json.id;
  const up = await h.upload("io_a", A, CASE_A_FILES);
  assert.ok(up.every((r: any) => !r.errors.length), JSON.stringify(up.flatMap((r: any) => r.errors)));
  await h.idle(A);
  await h.upload("io_b", B, CASE_B_FILES);
  await h.idle(B);
}, { timeout: 60 * 60 * 1000 });
after(async () => { await h?.close(); });

const acct = async (caseId: string, user: string, id: string) =>
  (await h.api(user, "GET", `/cases/${caseId}/accounts`)).json.accounts.find((a: any) => a.account_id === id);

test("ingest: every statement parsed and balance-checked by the engine; the scan was OCR'd", async () => {
  const r = await h.api("io_a", "GET", `/cases/${A}/evidence`);
  assert.equal(r.status, 200);
  const st = r.json.files.filter((f: any) => f.kind === "statement");
  assert.equal(st.length, 11);
  assert.ok(st.every((f: any) => f.stage === "done"), JSON.stringify(st.map((f: any) => [f.original_name, f.stage, f.stage_detail])));
  const scan = st.find((f: any) => /scanned/.test(f.original_name));
  assert.equal(scan.statement.method, "pdf_ocr");
  assert.ok(r.json.balance.rate >= 0.95, `overall balance pass rate ${r.json.balance.rate}`);
  const comp = r.json.files.filter((f: any) => f.kind === "complaint");
  assert.deepEqual(comp.map((f: any) => f.stage_detail), ["1 victim", "1 victim"]);
  assert.ok(r.json.files.filter((f: any) => f.kind === "ncrp_workbook").every((f: any) => f.stage === "done"));
});

test("duplicate upload is rejected by hash", async () => {
  const r = await h.upload("io_a", A, [CASE_A_FILES[0]]);
  assert.equal(r[0].files.length, 0);
  assert.match(r[0].errors[0].error, /Duplicate/);
});

test("engine results: trails, bands with reasons, victims, model versions; need-to-know", async () => {
  const t = await h.api("io_a", "GET", `/cases/${A}/trails`);
  assert.deepEqual(t.json.trails.map((x: any) => x.victim_id).sort(), ["V1", "V2"]);
  assert.ok(t.json.trails.every((x: any) => x.traced_pct > 0));
  assert.ok(t.json.edges.length > 50);
  assert.ok(t.json.edges.every((e: any) => ["fact", "candidate"].includes(e.status)));
  // the victim's own debit is joined to the root edge when the victim's statement is on file
  assert.ok(t.json.edges.some((e: any) => e.edge_id.startsWith("root_") && e.from.account_id === "SBI:32784519066"));
  const hdfc = await acct(A, "io_a", "HDFC:50200087431926");
  assert.equal(hdfc.final_band, "high");
  assert.ok(hdfc.band_reason.length > 10 && hdfc.indicators.length === 11);
  assert.equal((await acct(A, "io_a", "SBI:32784519066")).is_victim, true);
  const run = (await h.api("io_a", "GET", `/cases/${A}`)).json.run;
  assert.equal(run.contract_version, "1.1");
  assert.ok(Object.values(run.model_versions).every((v: any) => v !== "missing"), JSON.stringify(run.model_versions));
  assert.equal((await h.api("io_b", "GET", `/cases/${A}`)).status, 403, "Officer B cannot open case A");
  assert.equal((await h.api("aud_1", "GET", `/cases/${A}`)).status, 403);
  assert.equal((await h.api("admin_1", "GET", `/cases/${A}/trails`)).status, 403);
});

test("graph: money edges carry the engine status; facts solid", async () => {
  const g = await h.api("io_a", "GET", `/cases/${A}/graph?layers=money,infrastructure,phones,inferences`);
  const money = g.json.edges.filter((x: any) => x.data.kind === "money");
  // parallel fact transfers between one pair are drawn as one edge; together they still cover every transfer
  const t = await h.api("io_a", "GET", `/cases/${A}/trails`);
  const facts = t.json.edges.filter((e: any) => e.status === "fact").length;
  assert.equal(money.filter((x: any) => x.data.status === "fact").reduce((s: number, x: any) => s + (x.data.edge_ids?.length ?? 1), 0), facts);
  assert.ok(money.length < facts, "grouped for display");
  assert.ok(money.filter((x: any) => x.data.status === "fact").every((x: any) => !x.data.dashed));
  assert.ok(g.json.nodes.some((n: any) => n.data.band === "victim"));
  assert.ok(g.json.nodes.some((n: any) => n.data.kind === "domain"), "infrastructure layer from the engine's snapshots");
});

test("row fix: excluding a row re-ingests that statement with the override; the original is untouched", async () => {
  const ev = await h.api("io_a", "GET", `/cases/${A}/evidence`);
  const f = ev.json.files.find((x: any) => x.original_name === "KOTAK_4911276654_Gupta.pdf");
  const m = await h.api("io_a", "GET", `/statements/${f.statement_id}/mapping?case_id=${A}`);
  const rows = m.json.rows;
  assert.ok(Array.isArray(rows) && rows.length > 5, JSON.stringify(m.json).slice(0, 300));
  const target = rows[Math.floor(rows.length / 2)];
  const r = await h.api("io_a", "POST", `/transactions/${encodeURIComponent(target.txn_id)}/fix`, { case_id: A, action: "exclude", reason: "test: duplicate row on the bank's printout" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await h.idle(A);
  // the exclusion changes the posting order, so fetch the row by id rather than by position
  const t2 = await h.api("io_a", "GET", `/cases/${A}/transactions?ids=${encodeURIComponent(target.txn_id)}`);
  assert.equal(t2.json.length, 1);
  assert.equal(t2.json[0].excluded, true);
  const { sha256File } = await import("../src/services/util.ts");
  const { fileById } = await import("../src/services/evidence.ts");
  assert.equal(await sha256File(fileById(f.id)!.stored_path), f.sha256, "original file unchanged");
});

async function fileRequest(caseId: string, user: string, ...prefs: Array<(s: any) => boolean>) {
  const list = await h.api(user, "GET", `/cases/${caseId}/requests`);
  let i = -1;
  for (const pick of prefs) if ((i = list.json.suggestions.findIndex((s: any) => !s.filed && pick(s))) >= 0) break;
  assert.ok(i >= 0, "engine suggested a matching request");
  const rid = (await h.api(user, "POST", `/cases/${caseId}/requests`, { suggestion_index: i })).json.id;
  assert.equal((await h.api(user, "POST", `/requests/${rid}/transition`, { to: "submitted" })).status, 400, "provision required");
  await h.api(user, "PUT", `/requests/${rid}`, { provision: list.json.provisions[0] });
  assert.equal((await h.api(user, "POST", `/requests/${rid}/transition`, { to: "submitted" })).status, 200);
  assert.equal((await h.api(user, "POST", `/requests/${rid}/transition`, { to: "approved" })).status, 403, "IO cannot approve");
  assert.equal((await h.api("sup_1", "POST", `/requests/${rid}/transition`, { to: "approved" })).status, 200);
  assert.equal((await h.api(user, "POST", `/requests/${rid}/transition`, { to: "sent" })).status, 200);
  return rid;
}

test("requests: engine draft → supervisor approval → sent → replies previewed as a diff → attached", async () => {
  const r1 = await fileRequest(A, "io_a", (s) => s.target_type === "bank");
  const rep = await h.uploadReply("io_a", r1, path.join(LAW, "bank_login_logs_demo_response.csv"), "bank_login");
  assert.ok(rep.file?.id, JSON.stringify(rep));
  await h.idle(A);
  assert.equal((await h.api("io_a", "POST", `/requests/${r1}/attach`)).status, 200);
  // once the bank's login IPs are in, the engine drafts the ISP request (CGNAT IP + port + exact UTC time)
  const r2 = await fileRequest(A, "io_a", (s) => s.target_type === "isp", (s) => s.target_type === "bank");
  await h.uploadReply("io_a", r2, path.join(LAW, "isp_cgnat_demo_response.csv"), "isp_cgnat");
  await h.idle(A);
  const before = (await h.api("io_a", "GET", `/cases/${A}/infra`)).json.correlations.length;
  const pv = await h.api("io_a", "POST", `/requests/${r2}/preview`);
  assert.equal(pv.status, 200, JSON.stringify(pv.json));
  assert.ok(pv.json.diff.counts.after.correlations > pv.json.diff.counts.before.correlations, "the ISP reply adds IP-time correlations");
  assert.equal((await h.api("io_a", "GET", `/cases/${A}/infra`)).json.correlations.length, before, "preview changed nothing");
  assert.equal((await h.api("io_a", "POST", `/requests/${r2}/attach`)).status, 200);
  const infra = await h.api("io_a", "GET", `/cases/${A}/infra`);
  assert.ok(infra.json.correlations.length > before);
  for (const c of infra.json.correlations) {
    assert.ok(["strong", "supporting", "not_attributable", "rejected"].includes(c.strength));
    assert.ok(c.events.every((e: any) => e.ts_original && e.tz), "both the original timestamp and its zone are kept");
  }
});

test("cross-case: case B shares accounts with A; IO sees a redacted alert; R4C grant reveals it", async () => {
  const al = await h.api("io_b", "GET", `/crosscase/alerts`);
  const a = al.json.alerts.find((x: any) => x.entity_type === "account");
  assert.ok(a, JSON.stringify(al.json.alerts.map((x: any) => [x.entity_type, x.entity_display])));
  assert.ok(a.entity_display, "the engine sends a display string, the app never un-hashes");
  assert.ok(a.cases.some((c: any) => !c.visible && c.title === "Appears in another unit case"));
  await h.api("io_b", "POST", `/crosscase/alerts/${a.alert_id}/request-access`, { reason: "Shared mule account" });
  assert.equal((await h.api("r4c_1", "GET", `/crosscase/alerts`)).json.access_requests.length, 1);
  assert.equal((await h.api("io_b", "POST", `/crosscase/grants`, { case_id: A, user_id: "io_b", reason: "x" })).status, 403);
  assert.equal((await h.api("r4c_1", "POST", `/crosscase/grants`, { case_id: A, user_id: "io_b", days: 7, reason: "Shared mule account", alert_id: a.alert_id })).status, 200);
  const view = await h.api("io_b", "GET", `/crosscase/alerts/${a.alert_id}`);
  assert.ok(view.json.alert.cases.every((c: any) => c.visible));
  const caseA = await h.api("io_b", "GET", `/cases/${A}`);
  assert.equal(caseA.json.access, "grant");
  for (const url of [`/cases/${A}`, `/cases/${A}/accounts`, `/cases/${A}/trails`, `/cases/${A}/graph?layers=money,inferences`, `/cases/${A}/timeline`]) {
    const raw = JSON.stringify((await h.api("io_b", "GET", url)).json);
    assert.ok(!raw.includes("50200087431926"), `no full account number anywhere under a grant, ids included (${url})`);
  }
  // account ids are aliases in a grant view, and an alias opens the account
  const alias = (await h.api("io_b", "GET", `/cases/${A}/accounts`)).json.accounts.find((x: any) => /^HDFC:X+1926~/.test(x.account_id))?.account_id;
  assert.match(alias, /^HDFC:X+1926~[a-z]{12}$/);
  const prof = await h.api("io_b", "GET", `/accounts/${encodeURIComponent(alias)}?case=${A}`);
  assert.equal(prof.status, 200, JSON.stringify(prof.json).slice(0, 200));
  assert.equal(prof.json.risk.final_band, "high");
  // shared infrastructure links the cases too: the unreported pivot domain and its dedicated IPs
  const all = (await h.api("r4c_1", "GET", `/crosscase/alerts`)).json.alerts;
  assert.ok(all.some((x: any) => x.entity_type === "domain" && x.entity_display === "fintrade-max.com"), JSON.stringify(all.map((x: any) => [x.entity_type, x.entity_display])));
  assert.ok(all.some((x: any) => x.entity_type === "ip" && x.entity_display === "198.51.100.24"));
});

test("domain and IP intelligence: RDAP, every DNS record type, passive DNS, CT, subdomains, IP/ASN/anonymisers", async () => {
  const r = await h.api("io_a", "GET", `/cases/${A}/intel`);
  assert.equal(r.status, 200);
  const d = r.json.domains.find((x: any) => x.domain === "trademaxpro-global.com");
  assert.ok(d.in_complaint && d.registrar && d.created && d.expires);
  const types = new Set(d.dns.map((x: any) => x.type));
  for (const t of ["A", "AAAA", "NS", "MX", "TXT (SPF)"]) assert.ok(types.has(t), `${t} record shown (${[...types]})`);
  assert.ok(r.json.domains.some((x: any) => x.dns.some((y: any) => y.type === "CNAME")), "a CNAME somewhere in the snapshot");
  assert.ok(d.dns.some((x: any) => x.kind === "historical"), "passive DNS history");
  assert.ok(d.certificates.length >= 2 && d.subdomains.some((s: any) => s.name.startsWith("admin.")));
  const ips = r.json.ips;
  assert.ok(ips.some((i: any) => i.version === "IPv6"));
  assert.ok(ips.some((i: any) => /Tor/i.test(i.type)) && ips.some((i: any) => /VPN/i.test(i.type)));
  assert.ok(ips.every((i: any) => i.asn), "every IP has its ASN");
  assert.ok(r.json.findings.some((f: any) => f.kind === "origin_leak") && r.json.findings.some((f: any) => f.kind === "pivot_domain"));
});

test("normalised transactions: every statement row in one schema, downloadable", async () => {
  const csv = await h.api("io_a", "GET", `/cases/${A}/transactions.csv?masked=false`);
  assert.equal(csv.status, 200);
  const lines = csv.raw.body.trim().split("\n");
  for (const col of ["Date/time (IST)", "Debit", "Credit", "Balance", "Counterparty", "Account reference", "UTR", "Narration", "Statement file", "Line"]) assert.ok(lines[0].includes(`"${col}"`), col);
  const ev = (await h.api("io_a", "GET", `/cases/${A}/evidence`)).json;
  assert.ok(lines.length - 1 >= ev.balance.rows, `${lines.length - 1} rows for ${ev.balance.rows} balance-checked rows`);
  const xlsx = await h.api("io_a", "GET", `/cases/${A}/transactions.xlsx`);
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.raw.rawPayload.subarray(0, 2).toString(), "PK");
});

test("search: any victim UTR, acknowledgement, UPI IDs from statements", async () => {
  const t = (await h.api("io_a", "GET", `/cases/${A}/trails`)).json.trails.find((x: any) => x.victim_id === "V1");
  const second = t.victim_utrs[1];
  const s = await h.api("io_a", "GET", `/search?q=${second}`);
  assert.ok(s.json.results.some((r: any) => r.type === "victim UTR" && r.link.includes(second)), JSON.stringify(s.json.results));
  const ack = await h.api("io_a", "GET", `/search?q=${t.ack_no}`);
  assert.ok(ack.json.results.some((r: any) => r.type === "acknowledgement"));
  const upi = await h.api("io_a", "GET", `/search?q=tmxdeposit`);
  assert.ok(upi.json.results.some((r: any) => /UPI|vpa/i.test(r.type)), JSON.stringify(upi.json.results));
});

test("probes: whitelisted, read-only, wrap-around hours", async () => {
  const ok = await h.api("io_a", "POST", `/cases/${A}/probes`, { spec: { target: "transactions", filter: [{ field: "direction", op: "=", value: "credit" }, { field: "hour_ist", op: "between", value: [22, 6] }], group_by: ["account_id"], aggregate: [{ fn: "count" }, { fn: "sum", field: "amount" }], limit: 50 } });
  assert.equal(ok.json.ok, true, JSON.stringify(ok.json));
  const badField = await h.api("io_a", "POST", `/cases/${A}/probes`, { spec: { target: "transactions", filter: [{ field: "json); DROP TABLE users; --", op: "=", value: 1 }] } });
  assert.equal(badField.json.ok, false);
  const badOp = await h.api("io_a", "POST", `/cases/${A}/probes`, { spec: { target: "transactions", filter: [{ field: "amount", op: "; DELETE", value: 1 }] } });
  assert.equal(badOp.json.ok, false);
});

test("council: unavailable without Ollama; a SET_THRESHOLD action previews by dry run, applies, rolls back", async () => {
  const st = await h.api("io_a", "GET", `/council/status`);
  assert.equal(st.json.ollama, false);
  assert.equal((await h.api("io_a", "POST", `/cases/${A}/council`, { scope: { kind: "case" } })).status, 503);
  const { q } = await import("../src/db/index.ts");
  q.run("INSERT INTO council_debates (id, case_id, scope, status, models, settings, started_by, started_at) VALUES ('deb_test', ?, '{}', 'done', '{}', '{}', 'io_a', ?)", A, new Date().toISOString());
  const { storeProposal, validateAction } = await import("../src/council/actions.ts");
  assert.equal(validateAction(A, { type: "SET_THRESHOLD", payload: { indicator_id: "not_real", lo: 1 }, reason: "", cites: [], proposed_by: "defence" }).ok, false);
  assert.equal(storeProposal("deb_test", A, { type: "FLAG_FOR_REVIEW", payload: { target: "HDFC:000" }, reason: "x", cites: [], proposed_by: "prosecutor" }), null, "unknown IDs never become actions");
  const id = "AXIS:922020061187415";
  const before = await acct(A, "io_a", id);
  const ind = before.indicators.filter((i: any) => i.score > 0).sort((x: any, y: any) => y.weight * y.score - x.weight * x.score)[0];
  const aid = storeProposal("deb_test", A, { type: "SET_THRESHOLD", payload: { indicator_id: ind.id, weight: 0 }, reason: "test: drop the strongest indicator", cites: [id], proposed_by: "defence" })!;
  assert.ok(aid);
  const pv = await h.api("io_a", "POST", `/council/actions/${aid}/preview`);
  assert.equal(pv.json.preview.kind, "diff", JSON.stringify(pv.json));
  assert.equal((await acct(A, "io_a", id)).rule_score, before.rule_score, "preview changed nothing");
  assert.equal((await h.api("io_b", "POST", `/council/actions/${aid}/approve`)).status, 403, "only the case's officers approve");
  const ap = await h.api("io_a", "POST", `/council/actions/${aid}/approve`, { note: "agree" });
  assert.equal(ap.json.status, "applied", JSON.stringify(ap.json.result));
  const mid = await acct(A, "io_a", id);
  assert.ok(mid.rule_score < before.rule_score, `rule score drops (${before.rule_score} → ${mid.rule_score})`);
  const rb = await h.api("io_a", "POST", `/council/actions/${aid}/rollback`);
  assert.equal(rb.json.status, "rolled_back");
  assert.equal((await acct(A, "io_a", id)).rule_score, before.rule_score);
});

test("reports: engine case report + hash report, masked by default; audit chain verifies and detects tampering", async () => {
  const masked = await h.api("io_a", "POST", `/cases/${A}/reports`, { formats: ["pdf", "xlsx"], masked: true, sections: ["hash", "intel", "transactions", "requests", "fixes", "annex"] });
  assert.equal(masked.status, 200, JSON.stringify(masked.json));
  assert.ok(masked.json.files.some((f: any) => f.name === "hash_report.pdf"));
  for (const n of ["domain_ip_intelligence.pdf", "domain_ip_intelligence.xlsx", "normalised_transactions.xlsx", "normalised_transactions.csv"]) assert.ok(masked.json.files.some((f: any) => f.name === n), n);
  assert.ok(masked.json.files.some((f: any) => /\.pdf$/.test(f.name) && f.name !== "hash_report.pdf"), JSON.stringify(masked.json.files.map((f: any) => f.name)));
  const dl = await h.api("io_a", "GET", `/cases/${A}/reports/${masked.json.pack_id}/${masked.json.zip.name}`);
  assert.equal(dl.status, 200);
  assert.equal((await h.api("r4c_1", "POST", `/cases/${A}/reports`, { masked: false })).status, 403);
  const v = await h.api("aud_1", "GET", `/audit/verify`);
  assert.equal(v.json.ok, true);
  assert.equal((await h.api("io_a", "GET", `/audit`)).status, 403, "IO cannot read the audit log");
  const { q } = await import("../src/db/index.ts");
  q.run("UPDATE audit_log SET detail = '{\"tampered\":true}' WHERE seq = 3");
  const v2 = await h.api("aud_1", "GET", `/audit/verify`);
  assert.equal(v2.json.ok, false);
  assert.equal(v2.json.broken_at, 3);
});
