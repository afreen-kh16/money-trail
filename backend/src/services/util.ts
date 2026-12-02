import crypto from "node:crypto";
import fs from "node:fs";

export const sha256Hex = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");

export async function sha256File(p: string): Promise<string> {
  const h = crypto.createHash("sha256");
  await new Promise<void>((res, rej) => {
    fs.createReadStream(p).on("data", (c) => h.update(c)).on("end", () => res()).on("error", rej);
  });
  return h.digest("hex");
}

export const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;

/** Canonical JSON (sorted keys) so hashes are stable. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public detail?: unknown) {
    super(message);
  }
}
export const bad = (m: string, d?: unknown) => new HttpError(400, m, d);
export const forbidden = (m = "Not permitted for your role") => new HttpError(403, m);
export const notFound = (m = "Not found") => new HttpError(404, m);
export const conflict = (m: string, d?: unknown) => new HttpError(409, m, d);

/** Mask account numbers and phones for display/export: keep the last 4 digits. */
export function maskId(v: string | null | undefined): string {
  if (!v) return "";
  const s = String(v);
  if (!/^[+\dX\s-]{8,}$/.test(s)) return s;
  const total = (s.match(/\d/g) ?? []).length;
  let seen = 0;
  return s.replace(/\d/g, (d) => (++seen > total - 4 ? d : "X"));
}

export function istHour(tsUtc: string | null): number | null {
  if (!tsUtc) return null;
  const d = new Date(tsUtc);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 330 * 60000).getUTCHours();
}
export function istWeekday(tsUtc: string | null): number | null {
  if (!tsUtc) return null;
  const d = new Date(tsUtc);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 330 * 60000).getUTCDay();
}
export function toIst(tsUtc: string): string {
  const d = new Date(new Date(tsUtc).getTime() + 330 * 60000);
  return d.toISOString().replace("Z", "+05:30");
}
