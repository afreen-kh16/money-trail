// Fast check (no engine process): the engine's own example responses (backend/engine/outputs/CASE-*_analyze.json)
// match backend/contracts (1.1), and the adapter maps them to the app's types without inventing anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateRef } from "../src/services/contracts.ts";
import { v11Client } from "../src/engine-client/v11.ts";

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "engine", "outputs");
const load = (c: string) => JSON.parse(fs.readFileSync(path.join(OUT, `${c}_analyze.json`), "utf8"));

for (const c of ["CASE-A", "CASE-B"]) {
  test(`${c}: engine example matches contract 1.1 and maps cleanly`, async () => {
    const env = load(c);
    assert.deepEqual(validateRef("common.schema.json#/$defs/Envelope", env).errors, []);
    assert.deepEqual(validateRef("case.schema.json#/$defs/AnalyzeResult", env.result).errors, []);
    const client = v11Client({ mode: "test", analyze: async () => structuredClone(env) } as any);
    const r = (await client.analyze(c, {} as any)).result;
    // every engine link edge and every hop edge is on the map exactly once (root edges absorb the victim's own debit link)
    const ids = new Set(r.trail_edges.map((e) => e.edge_id));
    assert.equal(ids.size, r.trail_edges.length);
    const hopIds = new Set(env.result.trails.flatMap((t: any) => t.edges.map((e: any) => e.edge_id)));
    for (const id of hopIds) assert.ok(ids.has(id as string));
    // bands, reasons and scores pass through untouched
    for (const a of env.result.account_risks) {
      const m = r.account_risk.find((x) => x.account_id === a.account_id)!;
      assert.equal(m.final_band, a.final_band);
      assert.equal(m.rule_score, a.rule_score);
      assert.equal(m.band_reason, a.band_reason);
    }
    assert.equal(r.trails.length, env.result.trails.length);
    for (const t of r.trails) {
      assert.ok(t.victim_utrs.includes(t.victim_utr));
      assert.ok(t.ack_no, "acknowledgement number joined from the complaint");
    }
    assert.equal(r.correlations.length, env.result.correlations.length);
    assert.equal(r.request_suggestions.length, env.result.request_suggestions.length);
  });
}

test("a response that breaks the contract is rejected with the schema errors", async () => {
  const env = load("CASE-A");
  env.result.account_risks[0].final_band = "very high";
  const client = v11Client({ mode: "test", analyze: async () => env } as any);
  await assert.rejects(() => client.analyze("CASE-A", {} as any), /failed contract validation: \/account_risks\/0\/final_band/);
});
