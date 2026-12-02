// JSON Schema validation against backend/contracts/*.schema.json (contract 1.1, A1.4, ground rule 6).
// engine-client/v11.ts calls validateRef on every engine response before mapping it.
import fs from "node:fs";
import path from "node:path";
import Ajv2020Mod from "ajv/dist/2020.js";
import addFormatsMod from "ajv-formats";
import type { ValidateFunction } from "ajv";
import { config } from "../config.ts";

const Ajv2020 = (Ajv2020Mod as any).default ?? Ajv2020Mod;
const addFormats = (addFormatsMod as any).default ?? addFormatsMod;

export const CONTRACT_VERSION = "1.1";
const BASE = "https://dhansutra.local/contracts/";

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
for (const f of fs.readdirSync(config.contractsDir).filter((f) => f.endsWith(".schema.json"))) {
  ajv.addSchema(JSON.parse(fs.readFileSync(path.join(config.contractsDir, f), "utf8")));
}

const cache = new Map<string, ValidateFunction>();
function validator(ref: string): ValidateFunction {
  let v: ValidateFunction | undefined = cache.get(ref);
  if (!v) {
    v = ajv.compile({ $ref: BASE + ref });
    cache.set(ref, v!);
  }
  return v!;
}

export interface ValidationReport { ok: boolean; errors: string[] }

function fmt(v: ValidateFunction): string[] {
  return (v.errors ?? []).slice(0, 12).map((e) => `${e.instancePath || "/"} ${e.message}${e.params ? " " + JSON.stringify(e.params) : ""}`);
}

export function validateRef(ref: string, data: unknown): ValidationReport {
  const v = validator(ref);
  const ok = v(data) as boolean;
  return { ok, errors: ok ? [] : fmt(v) };
}
