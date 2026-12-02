"""Case report (blueprint Phase 12): PDF (reportlab) and Excel (openpyxl).

Trail graph (solid = fact edge with a source row, dashed = model candidate), per-hop table with source
references, account risk table with reasons, infrastructure findings with confidence and "indicative"
labels, a timeline in IST and UTC, and the draft information requests. Facts only by default; account
numbers masked unless the app asks for an unmasked copy (authorised roles)."""
from __future__ import annotations

import hashlib
import re
from datetime import datetime, timedelta
from pathlib import Path

from xml.sax.saxutils import escape as _e

from ..config import OUTPUTS

IST = timedelta(minutes=330)


def mask(s, on: bool) -> str:
    s = str(s or "")
    if not on:
        return s
    return re.sub(r"\d(?=\d{4})", "X", s)


def mask_text(s, on: bool) -> str:
    if not on:
        return str(s)
    return re.sub(r"(?<![A-Z])(\d{6,})(\d{4})(?!\d)", lambda m: "X" * len(m.group(1)) + m.group(2), str(s))


def _ist(utc: str | None) -> str:
    if not utc:
        return ""
    t = datetime.strptime(utc[:19], "%Y-%m-%dT%H:%M:%S")
    return (t + IST).strftime("%Y-%m-%d %H:%M")


def trail_png(result: dict, path: Path, masked: bool) -> Path:
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import networkx as nx

    G = nx.DiGraph()
    holder = {r["account_id"]: r.get("holder") or r["account_id"] for r in result["account_risks"]}
    band = {r["account_id"]: r["final_band"] for r in result["account_risks"]}
    for t in result["trails"]:
        for e in t["edges"]:
            u = e["from"].get("account_id") or e["from"].get("external")
            v = e["to"].get("account_id") or ("EXIT: " + e["to"].get("exit_type", "external"))
            w = G[u][v]["w"] + e["victim_amount"] if G.has_edge(u, v) else e["victim_amount"]
            G.add_edge(u, v, w=w, fact=e["status"] == "fact")
    if not G.number_of_nodes():
        return path
    lvl = {}
    try:
        for n in nx.topological_sort(G):
            lvl[n] = 0 if str(n).startswith("victim") else max([lvl.get(p, 0) + 1 for p in G.predecessors(n)] or [0])
    except nx.NetworkXUnfeasible:
        lvl = {n: 0 for n in G.nodes}
    for n in G.nodes:
        G.nodes[n]["layer"] = min(lvl.get(n, 0), 5)
    pos = nx.multipartite_layout(G, subset_key="layer", align="vertical")
    colors = {"high": "#c0392b", "medium": "#e67e22", "watch": "#f1c40f", "low": "#7f8c8d", None: "#2c7be5"}
    fig, ax = plt.subplots(figsize=(14, 8))
    nx.draw_networkx_nodes(G, pos, node_color=[colors.get(band.get(n), "#95a5a6") if not str(n).startswith(("victim", "EXIT"))
                                               else ("#2c7be5" if str(n).startswith("victim") else "#34495e") for n in G.nodes],
                           node_size=900, ax=ax)
    labels = {n: (mask_text(holder.get(n, n), masked)[:22] if not str(n).startswith(("victim", "EXIT")) else str(n)[:22]) for n in G.nodes}
    nx.draw_networkx_labels(G, pos, labels, font_size=7, ax=ax)
    for style, fact in (("solid", True), ("dashed", False)):
        es = [(u, v) for u, v, d in G.edges(data=True) if d["fact"] == fact]
        if es:
            mx = max(G[u][v]["w"] for u, v in G.edges)
            nx.draw_networkx_edges(G, pos, edgelist=es, style=style, width=[0.5 + 4 * G[u][v]["w"] / mx for u, v in es],
                                   arrows=True, arrowsize=12, ax=ax, edge_color="#555")
    ax.set_title(f"{result['case']} money trail — solid: fact edge (UTR-exact, source row cited); dashed: model inference")
    ax.axis("off")
    fig.tight_layout()
    fig.savefig(path, dpi=130)
    plt.close(fig)
    return path


def build(result: dict, out_dir: Path | None = None, masked: bool = True, formats=("pdf", "xlsx")) -> dict:
    out_dir = Path(out_dir or OUTPUTS / "reports")
    out_dir.mkdir(parents=True, exist_ok=True)
    tag = f"{result['case']}_{'masked' if masked else 'full'}"
    files = []
    png = trail_png(result, out_dir / f"{tag}_trail.png", masked)
    if "xlsx" in formats:
        files.append(("xlsx", _xlsx(result, out_dir / f"{tag}.xlsx", masked)))
    if "pdf" in formats:
        files.append(("pdf", _pdf(result, out_dir / f"{tag}.pdf", masked, png)))
    return {"case": result["case"], "masked": masked,
            "files": [{"format": f, "path": str(p), "sha256": hashlib.sha256(p.read_bytes()).hexdigest()} for f, p in files]}


def _hop_rows(result, masked):
    rows = []
    for t in result["trails"]:
        for e in sorted(t["edges"], key=lambda e: (e["hop_level"], e["ts_utc"] or "")):
            pv = e.get("provenance") or {}
            src = f"{pv.get('file_name')} p{pv.get('page') or '-'} l{pv.get('line')}"
            rows.append([t["victim_id"], e["hop_level"], mask_text(e["from"].get("account_id") or e["from"].get("external"), masked),
                         mask_text(e["to"].get("account_id") or f"{e['to'].get('exit_type')}: {e['to'].get('external')}", masked),
                         e.get("utr") or "", round(e["amount"], 2), round(e["victim_amount"], 2), round(e.get("prorata_amount") or 0, 2),
                         e["ts_utc"], _ist(e["ts_utc"]), e["match_type"], e["status"], src])
    return rows


def _xlsx(result, path, masked):
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "Summary"
    ws.append(["Case", result["case"]])
    ws.append(["Generated (UTC)", result["generated_utc"]])
    ws.append(["Masked", masked])
    for t in result["trails"]:
        ws.append([f"Victim {t['victim_id']}", f"loss Rs {t['amount']:,.0f}", f"traced {t['traced_pct']}%",
                   "exits: " + ", ".join(f"{x['type']} Rs {x['amount']:,.0f}" for x in t["exits"])])
    ws = wb.create_sheet("Hops")
    ws.append(["Victim", "Hop", "From", "To", "UTR", "Amount", "Victim share (FIFO)", "Pro-rata band", "Time UTC", "Time IST",
               "Match", "Status", "Source row"])
    for r in _hop_rows(result, masked):
        ws.append(r)
    ws = wb.create_sheet("Account risk")
    ws.append(["Account", "Holder", "Band", "P (fused)", "Band source", "Rule R'", "p(mule)", "Anomaly z", "PPR", "Taint share",
               "Recurrence", "Top reasons"])
    for r in result["account_risks"]:
        reasons = "; ".join(x["text"] for x in (r["ml"] or {}).get("reasons", [])) if r["ml"] else ""
        ws.append([mask_text(r["account_id"], masked), r.get("holder"), r["final_band"] or "victim", r["fused"]["p"], r["band_source"],
                   r["rule_score"], (r["ml"] or {}).get("p_mule"), (r["anomaly"] or {}).get("z"), (r["graph"] or {}).get("ppr"),
                   r["taint_share"], r["recurrence"], r["band_reason"] + (" | " + reasons if reasons else "")])
    ws = wb.create_sheet("Indicators")
    ws.append(["Account", "Indicator", "Group", "Raw", "Score", "Weight", "Explanation", "Evidence txn ids"])
    for r in result["account_risks"]:
        for i in r["indicators"]:
            ws.append([mask_text(r["account_id"], masked), i["label"], i["group"], i["raw"], i["score"], i["weight"], i["explanation"],
                       ", ".join(i["evidence_txn_ids"][:15])])
    ws = wb.create_sheet("Infrastructure")
    ws.append(["Finding", "Kind", "Confidence", "Indicative", "Summary"])
    for f in result["infra_findings"]:
        ws.append([f["finding_id"], f["kind"], f.get("confidence"), "indicative" if f.get("indicative", True) else "", f["summary"]])
    ws = wb.create_sheet("Timeline")
    ws.append(["Time UTC", "Time IST", "Source", "Event", "IP", "Port", "Actor", "Strength", "Label"])
    for c in result["correlations"]:
        for e in c["events"]:
            ws.append([e["ts_utc"], _ist(e["ts_utc"]), e["source"], e.get("what"), e["ip"], e.get("port"),
                       mask_text(e.get("actor") or "", masked), c["strength"], "obtained via legal process (simulated)"])
    ws = wb.create_sheet("Requests (drafts)")
    ws.append(["Target", "Org", "Identifiers", "Reason", "Draft text"])
    for q in result["request_suggestions"]:
        ws.append([q["target_type"], q["org"], mask_text(str(q["identifiers"]), masked), q["reason"], mask_text(q["draft"]["text"], masked)])
    wb.save(path)
    return path


def _pdf(result, path, masked, png):
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.lib.units import cm
    from reportlab.platypus import Image, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    ss = getSampleStyleSheet()
    small = ss["BodyText"].clone("small", fontSize=7, leading=8.5)
    doc = SimpleDocTemplate(str(path), pagesize=landscape(A4), leftMargin=1 * cm, rightMargin=1 * cm, topMargin=1 * cm, bottomMargin=1 * cm)
    S = [Paragraph(f"DhanSutra case report — {result['case']}", ss["Title"]),
         Paragraph(f"Generated {result['generated_utc']} UTC. Facts only (UTR-confirmed edges with source rows). Model outputs are labelled "
                   f"as inferences. Subscriber, KYC and login data: obtained via legal process (simulated). Geolocation, VPN, Tor and "
                   f"hosting attribution: indicative only. Account numbers {'masked' if masked else 'unmasked (authorised copy)'}.", small),
         Spacer(1, 6)]
    for t in result["trails"]:
        S.append(Paragraph(f"<b>Victim {t['victim_id']}</b>: loss Rs {t['amount']:,.0f}; traced {t['traced_pct']}% "
                           f"(conservation error {t['conservation_error_pct']}%); exits: " +
                           ", ".join(f"{x['type'].replace('_', ' ')} Rs {x['amount']:,.0f} (pro-rata Rs {x['prorata_amount']:,.0f})" for x in t["exits"]),
                           small))
    if png and Path(png).exists():
        S += [Spacer(1, 6), Image(str(png), width=26 * cm, height=14.8 * cm)]
    S.append(PageBreak())
    S.append(Paragraph("Per-hop table (each hop tied to its source row)", ss["Heading2"]))
    hdr = ["Victim", "Hop", "From", "To", "UTR", "Amount", "Victim share", "Pro-rata", "UTC", "IST", "Match", "Status", "Source"]
    rows = [hdr] + [[Paragraph(_e(str(x)), small) for x in r] for r in _hop_rows(result, masked)[:400]]
    t = Table(rows, repeatRows=1, colWidths=[1.2 * cm, 0.8 * cm, 3 * cm, 3.4 * cm, 3 * cm, 1.6 * cm, 1.6 * cm, 1.5 * cm, 2.5 * cm, 2.2 * cm,
                                             1.7 * cm, 1.1 * cm, 3.4 * cm])
    t.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.25, colors.grey), ("BACKGROUND", (0, 0), (-1, 0), colors.lightgrey),
                           ("FONTSIZE", (0, 0), (-1, -1), 6)]))
    S += [t, PageBreak(), Paragraph("Account risk (fused band M10; rules R' always shown)", ss["Heading2"])]
    rr = [["Account", "Holder", "Band", "P", "R'", "p(mule)", "Reasons"]]
    for r in result["account_risks"]:
        reasons = "; ".join(x["text"] for x in (r["ml"] or {}).get("reasons", [])) if r["ml"] else ""
        rr.append([Paragraph(_e(mask_text(r["account_id"], masked)), small), Paragraph(_e(str(r.get("holder"))), small),
                   r["final_band"] or "victim", r["fused"]["p"], r["rule_score"], (r["ml"] or {}).get("p_mule"),
                   Paragraph(_e((r["band_reason"] + (" | model: " + reasons if reasons else ""))[:600]), small)])
    t = Table(rr, repeatRows=1, colWidths=[3.2 * cm, 3.5 * cm, 1.4 * cm, 1.2 * cm, 1.2 * cm, 1.4 * cm, 14.5 * cm])
    t.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.25, colors.grey), ("BACKGROUND", (0, 0), (-1, 0), colors.lightgrey),
                           ("FONTSIZE", (0, 0), (-1, -1), 7), ("VALIGN", (0, 0), (-1, -1), "TOP")]))
    S += [t, PageBreak(), Paragraph("Infrastructure findings (indicative where marked)", ss["Heading2"])]
    for f in result["infra_findings"]:
        S.append(Paragraph(f"<b>{f['kind']}</b> (confidence {f.get('confidence')}){' — indicative' if f.get('indicative') else ''}: "
                           f"{_e(f['summary'])}", small))
    S += [Spacer(1, 8), Paragraph("Timeline (UTC and IST) — lawful-reply events, labelled obtained via legal process (simulated)", ss["Heading2"])]
    tl = [["UTC", "IST", "Source", "Event", "IP:port", "Actor", "Correlation"]]
    for c in result["correlations"]:
        for e in c["events"]:
            tl.append([e["ts_utc"], _ist(e["ts_utc"]), e["source"], Paragraph(_e(str(e.get("what"))), small), f"{e['ip']}:{e.get('port') or '-'}",
                       mask_text(e.get("actor") or "", masked), Paragraph(_e(f"{c['strength']}: {c['reason']}"), small)])
    t = Table(tl, repeatRows=1, colWidths=[3 * cm, 2.6 * cm, 2.3 * cm, 4 * cm, 3.3 * cm, 3 * cm, 9 * cm])
    t.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.25, colors.grey), ("FONTSIZE", (0, 0), (-1, -1), 6.5),
                           ("BACKGROUND", (0, 0), (-1, 0), colors.lightgrey), ("VALIGN", (0, 0), (-1, -1), "TOP")]))
    S += [t, PageBreak(), Paragraph("Draft information requests (for officer approval — never sent)", ss["Heading2"])]
    for q in result["request_suggestions"]:
        S.append(Paragraph(f"<b>{_e(q['target_type'].upper())} — {_e(str(q['org']))}</b>: {_e(q['reason'])}", small))
        # escape, cut, then add line breaks: cutting after "<br/>" insertion could split a tag
        S.append(Paragraph(_e(mask_text(q["draft"]["text"], masked)[:3000]).replace("\n", "<br/>"), small))
        S.append(Spacer(1, 6))
    doc.build(S)
    return path
