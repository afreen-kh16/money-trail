// Domain & IP intelligence dossier and the normalised transaction table (PS05 "combined case report").
// Presentation only: every value is read from the engine's entities, relations, findings and transactions of the
// current run; nothing is looked up, scored or inferred here. Each row keeps the snapshot file it came from.
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import fs from "node:fs";
import type { Entity, InfraFinding, Relation, Transaction } from "../engine-client/types.ts";
import { maskId } from "./util.ts";

export const complaintDomains = (complaints: Array<{ indicators: Array<{ type: string; value: string }> }>) =>
  new Set(complaints.flatMap((c) => c.indicators).filter((i) => i.type === "domain").map((i) => i.value.toLowerCase()));

const LEGAL = "obtained via legal process (simulated)";
const src = (r: { evidence?: Array<{ file_name?: string | null }> } | { sources?: Array<{ file_name?: string | null }> }) =>
  [...new Set((("evidence" in r ? r.evidence : (r as any).sources) ?? []).map((e: any) => e?.file_name).filter(Boolean))].join(", ");
const isV6 = (ip: string) => ip.includes(":");

export interface DomainDossier {
  domain: string; entity_id: string; in_complaint: boolean; registrar: string | null; created: string | null; expires: string | null;
  registrant_redacted: boolean | null; model_risk: number | null; sources: string;
  dns: Array<{ type: string; value: string; seen: string; kind: "current" | "historical" | "discovered"; note: string | null; source: string }>;
  certificates: Array<{ id: string; issuer: string; logged_at: string; common_name: string; other_names: string[] }>;
  subdomains: Array<{ name: string; ips: string[]; note: string | null }>;
  related: Array<{ domain: string; score: number | null; via: string | null }>;
  lawful: Array<{ what: string; value: string; source: string }>;
}
export interface IpDossier {
  ip: string; version: string; asn: string | null; as_name: string | null; provider: string | null; type: string | null; country: string | null;
  region: string | null; reverse_dns: string | null; intermediary: string | null; note: string | null; names: string[]; sources: string;
}

/** caseDomains: the domains this case's own complaints name (the snapshot flags every case's indicators alike). */
export function intelligence(entities: Entity[], relations: Relation[], findings: InfraFinding[], caseDomains?: Set<string>) {
  const byId = new Map(entities.map((e) => [e.entity_id, e]));
  const val = (id: string) => byId.get(id)?.value ?? id;
  const typeOf = (id: string) => byId.get(id)?.type;
  const rel = (pred: (r: Relation) => boolean) => relations.filter(pred);
  const dnsKind = (r: Relation): "current" | "historical" | "discovered" => {
    const s = src(r);
    return /passive/i.test(s) ? "historical" : /subdomain/i.test(s) ? "discovered" : "current";
  };
  const seen = (r: Relation) => (r.valid_from ? `${String(r.valid_from).slice(0, 10)}${r.valid_to && r.valid_to !== r.valid_from ? ` → ${String(r.valid_to).slice(0, 10)}` : ""}` : "");

  const domains: DomainDossier[] = entities.filter((e) => e.type === "domain").map((d) => {
    const id = d.entity_id;
    const a = (d.attributes ?? {}) as any;
    const family = new Set([id, ...rel((r) => r.type === "subdomain_of" && r.to === id).map((r) => r.from)]);
    const dns: DomainDossier["dns"] = [];
    for (const r of rel((r) => r.type === "resolves_to" && r.from === id)) dns.push({ type: isV6(val(r.to)) ? "AAAA" : "A", value: val(r.to), seen: seen(r), kind: dnsKind(r), note: r.note ?? null, source: src(r) });
    for (const r of rel((r) => r.type === "same_ns" && r.from === id && typeOf(r.to) === "nameserver")) dns.push({ type: "NS", value: val(r.to), seen: "", kind: "current", note: null, source: src(r) });
    for (const r of rel((r) => r.type === "mail_server_for" && r.to === id)) dns.push({ type: "MX", value: val(r.from), seen: "", kind: "current", note: null, source: src(r) });
    for (const r of rel((r) => r.type === "spf_sender_for" && r.to === id)) dns.push({ type: "TXT (SPF)", value: `ip4:${val(r.from)}`, seen: "", kind: "current", note: "SPF sender IP", source: src(r) });
    // CNAMEs sit on names under the domain (www.…): shown with the owner name
    for (const r of rel((r) => r.type === "cname_to" && family.has(r.from))) dns.push({ type: "CNAME", value: r.from === id ? val(r.to) : `${val(r.from)} → ${val(r.to)}`, seen: "", kind: "current", note: null, source: src(r) });
    const dedup = [...new Map(dns.map((x) => [`${x.type}|${x.value}|${x.seen}|${x.kind}`, x])).values()];
    const certIds = new Set(rel((r) => r.type === "same_certificate" && family.has(r.from) && typeOf(r.to) === "certificate").map((r) => r.to));
    const certificates = [...certIds].map((cid) => {
      const c = byId.get(cid)!;
      const ca = (c.attributes ?? {}) as any;
      const names = rel((r) => r.type === "same_certificate" && r.to === cid).map((r) => val(r.from));
      return { id: c.value, issuer: ca.issuer ?? "", logged_at: ca.logged_at ?? "", common_name: ca.common_name ?? "", other_names: names.filter((n) => n !== d.value) };
    }).sort((x, y) => x.logged_at.localeCompare(y.logged_at));
    const subdomains = rel((r) => r.type === "subdomain_of" && r.to === id).map((r) => {
      const s = byId.get(r.from);
      return { name: val(r.from), ips: [...new Set(rel((x) => x.type === "resolves_to" && x.from === r.from).map((x) => val(x.to)))], note: ((s?.attributes ?? {}) as any).note ?? null };
    });
    const related = rel((r) => r.type === "linked_infrastructure" && (r.from === id || r.to === id))
      .map((r) => ({ domain: val(r.from === id ? r.to : r.from), score: r.confidence ?? null, via: r.note ?? null }));
    const lawful = rel((r) => r.type === "registered_in_account" && r.from === id).flatMap((r) => {
      const acct = r.to;
      return [{ what: "registrar account", value: val(acct), source: src(r) },
        ...rel((x) => x.type === "registrant_contact" && x.from === acct).map((x) => ({ what: `registrant ${typeOf(x.to)}`, value: val(x.to), source: src(x) }))];
    });
    return {
      domain: d.value, entity_id: id, in_complaint: caseDomains ? caseDomains.has(d.value.toLowerCase()) : !!a.in_complaint, registrar: a.registrar ?? null, created: a.created ?? null, expires: a.expires ?? null,
      registrant_redacted: a.registrant_redacted ?? null, model_risk: typeof a.domain_risk === "number" ? a.domain_risk : null, sources: src(d),
      dns: dedup.sort((x, y) => x.type.localeCompare(y.type) || x.kind.localeCompare(y.kind) || x.seen.localeCompare(y.seen)), certificates, subdomains, related, lawful,
    };
  }).sort((x, y) => Number(y.in_complaint) - Number(x.in_complaint) || x.domain.localeCompare(y.domain));

  const ips: IpDossier[] = entities.filter((e) => e.type === "ip").map((e) => {
    const a = (e.attributes ?? {}) as any;
    const names = [...new Set(rel((r) => r.type === "resolves_to" && r.to === e.entity_id).map((r) => val(r.from)))];
    return {
      ip: e.value, version: a.version ?? (isV6(e.value) ? "IPv6" : "IPv4"), asn: a.asn ? `AS${a.asn}` : null, as_name: a.as_name ?? null, provider: a.provider ?? null,
      type: a.ip_type ?? null, country: a.country ?? null, region: a.region ?? null, reverse_dns: a.reverse_dns || null,
      intermediary: e.is_intermediary ? e.intermediary_kind ?? "intermediary" : null, note: a.note ?? null, names, sources: src(e),
    };
  }).sort((x, y) => x.ip.localeCompare(y.ip));
  return { domains, ips, findings };
}

export async function intelligencePdf(path: string, title: string, stamp: string, intel: ReturnType<typeof intelligence>) {
  await new Promise<void>((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 44, info: { Title: title, Producer: "DhanSutra app" } });
    const out = fs.createWriteStream(path);
    doc.pipe(out);
    out.on("finish", () => resolve());
    out.on("error", reject);
    const h = (t: string) => doc.moveDown(0.6).font("Helvetica-Bold").fontSize(11).fillColor("#000").text(t).font("Helvetica").fontSize(8.5);
    doc.font("Helvetica-Bold").fontSize(15).text("Domain and IP intelligence");
    doc.font("Helvetica").fontSize(9).fillColor("#555").text(stamp);
    doc.text("From the offline snapshots (RDAP/WHOIS, DNS, passive DNS, Certificate Transparency, subdomains, IP/ASN intelligence) as read by the analysis engine. Nothing was scanned or probed. Geolocation and hosting attribution are indicative only, never proof of a person's location or identity. Registrant, customer and login data comes only from lawful replies.").fillColor("#000");
    if (intel.findings.length) {
      h("Findings");
      for (const f of intel.findings) doc.text(`• ${f.summary}${f.confidence != null ? ` (confidence ${f.confidence})` : ""}${f.indicative ? " · indicative" : ""}`);
    }
    for (const d of intel.domains) {
      h(`${d.domain}${d.in_complaint ? "  ·  named in a complaint" : ""}`);
      doc.text(`Registrar ${d.registrar ?? "—"} · registered ${d.created?.slice(0, 10) ?? "—"} · expires ${d.expires?.slice(0, 10) ?? "—"} · registrant ${d.registrant_redacted ? "privacy-redacted" : d.registrant_redacted === false ? "shown" : "—"}${d.model_risk != null ? ` · M9 domain-risk score ${d.model_risk} (model inference)` : ""}`);
      for (const r of d.dns) doc.text(`   ${r.type.padEnd(9)} ${r.value}${r.seen ? `   ${r.kind === "historical" ? "seen" : "at"} ${r.seen}` : ""}   [${r.kind}${r.note ? `; ${r.note}` : ""}]`);
      for (const c of d.certificates) doc.text(`   CT ${c.id} · ${c.logged_at.slice(0, 10)} · ${c.issuer} · CN ${c.common_name}${c.other_names.length ? ` · also ${c.other_names.join(", ")}` : ""}`);
      for (const s of d.subdomains) doc.text(`   sub ${s.name} → ${s.ips.join(", ") || "—"}${s.note ? `   (${s.note})` : ""}`);
      for (const r of d.related) doc.text(`   related ${r.domain}${r.score != null ? ` · link score ${Number(r.score).toFixed(2)} (inference)` : ""}${r.via ? ` · ${r.via}` : ""}`);
      for (const l of d.lawful) doc.fillColor("#555").text(`   ${l.what}: ${l.value} — ${LEGAL}`).fillColor("#000");
    }
    h("IP addresses (attribution indicative)");
    for (const i of intel.ips) {
      doc.text(`${i.ip} · ${i.version} · ${i.asn ?? "—"} ${i.as_name ?? ""} · ${i.provider ?? "—"} · ${i.type ?? "—"} · ${[i.region, i.country].filter(Boolean).join(", ") || "—"}${i.reverse_dns ? ` · rDNS ${i.reverse_dns}` : ""}${i.intermediary ? ` · ${i.intermediary.toUpperCase()} (shared; never linked to a person on its own)` : ""}`);
      if (i.names.length || i.note) doc.fillColor("#555").text(`   ${i.names.length ? `names: ${i.names.join(", ")}` : ""}${i.note ? `   note: ${i.note}` : ""}`).fillColor("#000");
    }
    doc.end();
  });
}

export async function intelligenceXlsx(path: string, intel: ReturnType<typeof intelligence>) {
  const wb = new ExcelJS.Workbook();
  const sheet = (name: string, cols: string[], rows: unknown[][]) => {
    const ws = wb.addWorksheet(name);
    ws.addRow(cols).font = { bold: true };
    rows.forEach((r) => ws.addRow(r));
    ws.columns.forEach((c) => { c.width = 22; });
  };
  sheet("Domains", ["Domain", "In complaint", "Registrar", "Registered", "Expires", "Registrant redacted", "M9 risk (inference)", "Source"],
    intel.domains.map((d) => [d.domain, d.in_complaint ? "yes" : "", d.registrar, d.created, d.expires, d.registrant_redacted, d.model_risk, d.sources]));
  sheet("DNS", ["Domain", "Record", "Value", "Seen", "Kind", "Note", "Source"], intel.domains.flatMap((d) => d.dns.map((r) => [d.domain, r.type, r.value, r.seen, r.kind, r.note, r.source])));
  sheet("Certificates (CT)", ["Domain", "crt.sh id", "Logged", "Issuer", "Common name", "Other names on the certificate"], intel.domains.flatMap((d) => d.certificates.map((c) => [d.domain, c.id, c.logged_at, c.issuer, c.common_name, c.other_names.join("; ")])));
  sheet("Subdomains", ["Domain", "Subdomain", "Resolves to", "Note"], intel.domains.flatMap((d) => d.subdomains.map((s) => [d.domain, s.name, s.ips.join("; "), s.note])));
  sheet("Related domains", ["Domain", "Related", "Link score (inference)", "Shared artefacts"], intel.domains.flatMap((d) => d.related.map((r) => [d.domain, r.domain, r.score, r.via])));
  sheet("IPs", ["IP", "Version", "ASN", "AS name", "Provider", "Type", "Region (indicative)", "Country (indicative)", "Reverse DNS", "Intermediary", "Names", "Note", "Source"],
    intel.ips.map((i) => [i.ip, i.version, i.asn, i.as_name, i.provider, i.type, i.region, i.country, i.reverse_dns, i.intermediary, i.names.join("; "), i.note, i.sources]));
  sheet("Findings", ["Kind", "Summary", "Confidence", "Indicative"], intel.findings.map((f) => [f.kind, f.summary, f.confidence, f.indicative ? "indicative" : ""]));
  await wb.xlsx.writeFile(path);
}

/** The common schema of the problem statement, one row per transaction, with its evidence reference. */
export const TXN_COLUMNS = ["Statement file", "Page", "Line", "Account reference", "Bank", "Holder", "Date/time (IST)", "Date/time (UTC)", "Precision", "Value date",
  "Debit", "Credit", "Balance", "Channel", "Counterparty", "Counterparty account", "Counterparty IFSC", "Counterparty UPI", "UTR", "UTR (as printed)", "Narration",
  "Balance check", "Excluded", "Corrections", "Txn id", "File SHA-256"] as const;

export function txnRows(txns: Transaction[], masked: boolean) {
  const m = (v: string | null | undefined) => (masked ? maskId(v ?? "") : v ?? "");
  return txns.map((t) => [
    t.source_file, t.page, t.line, m(t.account_no), t.bank, t.holder, t.ts_local?.replace("T", " ") ?? "", t.ts_utc ?? "", t.ts_precision, t.value_date ?? "",
    t.direction === "DR" ? t.amount : null, t.direction === "CR" ? t.amount : null, t.balance, t.channel, t.cp_name ?? "", m(t.cp_account_masked), t.cp_ifsc ?? "",
    t.cp_vpa ?? "", t.utr_canonical ?? "", t.utr_raw ?? "", masked ? t.narration_raw.replace(/\d{8,}/g, (d) => maskId(d)) : t.narration_raw,
    t.balance_ok === null ? "n/a" : t.balance_ok ? "pass" : "FAIL", t.excluded ? "excluded" : "", t.corrections.map((c) => `${c.field}: ${c.from} → ${c.to}`).join("; "), t.txn_id, t.sha256,
  ]);
}

export async function transactionsXlsx(path: string, txns: Transaction[], masked: boolean) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Transactions");
  ws.addRow([...TXN_COLUMNS]).font = { bold: true };
  txnRows(txns, masked).forEach((r) => ws.addRow(r));
  ws.columns.forEach((c) => { c.width = 18; });
  ws.views = [{ state: "frozen", ySplit: 1 }];
  await wb.xlsx.writeFile(path);
}

export function transactionsCsv(txns: Transaction[], masked: boolean) {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return [TXN_COLUMNS.map(esc).join(","), ...txnRows(txns, masked).map((r) => r.map(esc).join(","))].join("\n");
}
