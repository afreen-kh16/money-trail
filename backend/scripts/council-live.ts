// Live AI Council check with the real Ollama models on a throwaway data dir and engine store (nothing is written to
// backend/storage): uploads a small slice of the engine's sample case, waits for the engine's analysis, runs one
// debate and prints what each agent produced, how much of it was grounded, and which actions survived validation.
//   npx tsx scripts/council-live.ts
import { CP, NCRP, ST, setupEnv, startHarness } from "../test/helpers.ts";
import path from "node:path";

setupEnv("council-live", { OLLAMA_URL: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434" });
const h = await startHarness(["io_a"]);
try {
  const { councilAvailability } = await import("../src/council/ollama.ts");
  const av = await councilAvailability();
  console.log("council:", av.ready ? "ready" : "NOT ready", av.roles.map((r: any) => `${r.role}=${r.model}${r.available ? "" : " (missing)"}`).join(", "));
  if (!av.ready) process.exit(1);
  const A = (await h.api("io_a", "POST", "/cases", { title: "Investment fraud (live council check)", fraud_type: "Investment fraud" })).json.id;
  await h.upload("io_a", A, [
    ...["SBI_32784519066_Ramesh.xlsx", "HDFC_50200087431926_Ms.xlsx", "PNB_0631000109874412_Rakesh.pdf", "AXIS_922020061187415_Om.xlsx"].map((f) => ({ path: path.join(ST, f), kind: "statement" })),
    { path: path.join(CP, "complaint_32710267642011_V1.md"), kind: "complaint" },
    { path: path.join(NCRP, "32710267642011_28-10-2026.xlsx"), kind: "ncrp_workbook" },
  ]);
  await h.idle(A);
  const t0 = Date.now();
  const st = await h.api("io_a", "POST", `/cases/${A}/council`, { scope: { kind: "case" } });
  if (st.status !== 200) throw new Error(JSON.stringify(st.json));
  let d: any;
  for (;;) {
    d = (await h.api("io_a", "GET", `/council/${st.json.debate_id}`)).json;
    if (d.status !== "running") break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`debate ${d.status} in ${Math.round((Date.now() - t0) / 1000)} s${d.error ? `: ${d.error}` : ""}`);
  for (const m of d.messages) {
    const c = m.content ?? {};
    if (!m.content) { console.log(`  ${m.agent.padEnd(10)} ${m.phase.padEnd(9)} ${m.model ?? ""} no usable answer${m.note ? ` (${m.note})` : ""}`); continue; }
    const claims = [...(c.claims ?? []), ...(c.new_claims ?? [])];
    const g = claims.filter((x: any) => x.grounded).length;
    const extra = m.phase === "probes" ? ` probes=${c.length} ok=${c.filter((p: any) => p.ok).length}${c.filter((p: any) => !p.ok).map((p: any) => `
      ✗ probe: ${p.error}`).join("")}`
      : m.phase === "verdict" ? ` verdicts=${(c.verdicts ?? []).length} suggestions=${(c.suggestions ?? []).length}` : ` claims=${claims.length} grounded=${g}`;
    console.log(`  ${m.agent.padEnd(10)} ${m.phase.padEnd(9)} ${m.model ?? ""}${extra}${m.retried ? " (retried)" : ""}${m.error ? ` ERROR ${m.error}` : ""}`);
    for (const x of claims.slice(0, 2)) console.log(`      ${x.grounded ? "✓" : "✗"} ${String(x.text).slice(0, 110)}`);
  }
  for (const a of d.actions) console.log(`  action ${a.type.padEnd(16)} ${a.status}${a.error ? ` (${a.error})` : ""}`);
} catch (e) {
  console.error(e);
} finally {
  // never hang on shutdown: the engine child is killed by close(); give it 10 s
  await Promise.race([h.close(), new Promise((r) => setTimeout(r, 10000))]);
}
process.exit(0);
