// Evidence graph (Cytoscape): left-to-right by hop. Solid = fact with evidence; dashed = inference.
// Fill = risk band; shape = entity type (box for accounts, pill for UPI IDs and infrastructure).
import { useEffect, useRef } from "react";
import cytoscape, { type Core } from "cytoscape";
import { useTheme } from "../theme/theme";

function cssColor(v: string) {
  const el = document.createElement("span");
  el.style.color = `var(${v})`;
  document.body.appendChild(el);
  const c = getComputedStyle(el).color;
  el.remove();
  return c;
}

export interface GraphData { nodes: any[]; edges: any[] }

export default function Graph({ data, height = 560, selected, onSelect, hideAfter, highlight }: {
  data: GraphData; height?: number; selected?: string | null; onSelect?: (kind: "node" | "edge", data: any) => void;
  hideAfter?: string | null; highlight?: string[] | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const cy = useRef<Core | null>(null);
  const cb = useRef(onSelect);
  const theme = useTheme();          // colours are read from CSS, so redraw when the theme changes
  cb.current = onSelect;

  useEffect(() => {
    if (!ref.current) return;
    const C = { ink: cssColor("--ink"), ink2: cssColor("--ink2"), mute: cssColor("--mute"), line: cssColor("--line"), sf: cssColor("--sf"), hi: cssColor("--hi"), onhi: cssColor("--onhi"), med: cssColor("--med"), watch: cssColor("--watch"), acc: cssColor("--acc"), accbg: cssColor("--accbg"), fill: cssColor("--fill"), warn: cssColor("--warn") };
    // layout: money by hop (x), infrastructure below, phones above
    const byHop = new Map<number, any[]>();
    const money = data.nodes.filter((n) => n.data.layer === "money");
    money.forEach((n) => { const h = n.data.kind === "exit" ? (n.data.hop ?? 4) + 0.6 : n.data.hop ?? 1; (byHop.get(h) ?? byHop.set(h, []).get(h)!).push(n); });
    const pos: Record<string, { x: number; y: number }> = {};
    [...byHop.entries()].sort((a, b) => a[0] - b[0]).forEach(([h, ns], col) => {
      ns.sort((a, b) => String(a.data.label).localeCompare(String(b.data.label)));
      ns.forEach((n, i) => { pos[n.data.id] = { x: col * 210, y: (i - (ns.length - 1) / 2) * 96 }; });
    });
    const maxY = Math.max(0, ...Object.values(pos).map((p) => p.y));
    const minY = Math.min(0, ...Object.values(pos).map((p) => p.y));
    const others = data.nodes.filter((n) => n.data.layer !== "money");
    const infra = others.filter((n) => n.data.layer === "infrastructure"), phones = others.filter((n) => n.data.layer === "phones");
    const moneyW = Math.max(600, ...Object.values(pos).map((p) => p.x));
    const place = (ns: any[], y: number) => {
      const dir = y < 0 ? -1 : 1;
      // linked nodes sit near what they link to; isolated ones wrap in rows under the money trail
      let k = 0;
      ns.forEach((n) => {
        const linked = data.edges.filter((e) => e.data.source === n.data.id || e.data.target === n.data.id).map((e) => pos[e.data.source === n.data.id ? e.data.target : e.data.source]).filter(Boolean);
        if (linked.length) pos[n.data.id] = { x: linked.reduce((s, p) => s + p.x, 0) / linked.length, y };
      });
      ns.filter((n) => !pos[n.data.id]).forEach((n) => {
        const perRow = Math.max(3, Math.floor(moneyW / 170) + 1);
        pos[n.data.id] = { x: (k % perRow) * 170, y: y + dir * (60 + Math.floor(k / perRow) * 60) };
        k++;
      });
    };
    place(infra, maxY + 150);
    place(phones, minY - 130);
    // spread infra nodes that collide
    const seen: Array<{ x: number; y: number }> = [];
    for (const n of [...infra, ...phones]) { const p = pos[n.data.id]; let g = 0; while (seen.some((s) => Math.abs(s.x - p.x) < 150 && Math.abs(s.y - p.y) < 40) && g++ < 50) { p.x += 165; if (p.x > moneyW + 100) { p.x = 0; p.y += 50 * Math.sign(p.y || 1); } } seen.push(p); }

    const fillOf = (b: string) => (b === "high" ? C.hi : b === "medium" ? C.med : b === "watch" ? C.watch : C.sf);
    const textOf = (b: string) => (b === "high" ? C.onhi : C.ink);
    const maxAmt = Math.max(1, ...data.edges.filter((e) => e.data.kind === "money").map((e) => e.data.amount));
    const inst = cytoscape({
      container: ref.current,
      elements: [...data.nodes.map((n) => ({ ...n, position: pos[n.data.id] ?? { x: 0, y: 0 } })), ...data.edges],
      layout: { name: "preset", fit: true, padding: 40 },
      wheelSensitivity: 0.25, minZoom: 0.2, maxZoom: 2.5,
      style: [
        { selector: "node", style: { label: (n: any) => `${n.data("label")}${n.data("sub") ? "\n" + n.data("sub") : ""}${n.data("recurrence") ? `\n◆ ${n.data("recurrence")}` : ""}`, "text-wrap": "wrap", "text-valign": "center", "font-family": "Inter, system-ui", "font-size": 11, color: C.ink, "background-color": C.sf, "border-width": 1.5, "border-color": C.ink2, shape: "round-rectangle", width: 130, height: 50, "text-max-width": "124px" } as any },
        { selector: "node[kind = 'account']", style: { "background-color": (n: any) => fillOf(n.data("band")), color: (n: any) => textOf(n.data("band")) } as any },
        { selector: "node[band = 'victim']", style: { "border-color": C.acc, "border-width": 2, "background-color": C.accbg, color: C.ink } },
        { selector: "node[?recurrence]", style: { "border-width": 3 } },
        { selector: "node[kind = 'account'][!has_statement]", style: { "border-style": "dashed" } },
        { selector: "node[kind = 'exit']", style: { shape: "round-rectangle", "background-color": C.fill, "border-style": "solid", width: 150 } },
        { selector: "node[layer = 'infrastructure'], node[layer = 'phones']", style: { shape: "round-rectangle", "corner-radius": 22, height: 34, width: "label" as any, "padding-left": 12, "padding-right": 12, "padding-top": 4, "padding-bottom": 4, "font-size": 10.5, "background-color": C.sf, "border-color": C.mute } as any },
        { selector: "node[?intermediary]", style: { "border-style": "dotted", color: C.mute } },
        { selector: "edge", style: { width: 1.5, "line-color": C.ink2, "target-arrow-color": C.ink2, "target-arrow-shape": "triangle", "curve-style": "bezier", "font-size": 10, color: C.ink2, "text-background-color": C.sf, "text-background-opacity": 1, "text-background-padding": "2px", "font-family": "Inter, system-ui" } as any },
        { selector: "edge[kind = 'money']", style: { label: "data(label)", width: (e: any) => 1.5 + 4 * Math.sqrt(e.data("amount") / maxAmt) } as any },
        { selector: "edge[?dashed]", style: { "line-style": "dashed", "line-dash-pattern": [6, 4], "line-color": C.mute, "target-arrow-color": C.mute } as any },
        { selector: "edge[kind != 'money']", style: { label: "data(label)", "font-size": 9, color: C.mute, width: 1.2, "line-color": C.line, "target-arrow-color": C.line, "target-arrow-shape": "vee" } as any },
        { selector: "edge[kind != 'money'][?dashed]", style: { "line-color": C.mute } },
        { selector: ":selected", style: { "border-color": C.acc, "line-color": C.acc, "target-arrow-color": C.acc, "border-width": 3, width: 4 } as any },
        { selector: ".dim", style: { opacity: 0.18 } },
        { selector: ".hidden", style: { display: "none" } },
      ],
    });
    // keep the money trail readable: fit everything, but never below 55% zoom; centre on the money if needed
    inst.fit(undefined, 30);
    if (inst.zoom() < 0.55) { inst.zoom(0.55); inst.center(inst.nodes("[layer = 'money']")); }
    inst.on("tap", "node", (e) => cb.current?.("node", e.target.data()));
    inst.on("tap", "edge", (e) => cb.current?.("edge", e.target.data()));
    cy.current = inst;
    return () => inst.destroy();
  }, [JSON.stringify(data.nodes.map((n) => [n.data.id, n.data.band, n.data.recurrence])), JSON.stringify(data.edges.map((e) => [e.data.id, e.data.status])), theme]);

  useEffect(() => {
    const c = cy.current;
    if (!c) return;
    c.elements().unselect();
    if (selected) c.getElementById(selected).select();
  }, [selected, data, theme]);

  useEffect(() => {
    const c = cy.current;
    if (!c) return;
    c.edges().removeClass("hidden");
    if (hideAfter) c.edges().filter((e) => e.data("kind") === "money" && e.data("ts_utc") > hideAfter).addClass("hidden");
  }, [hideAfter, data, theme]);

  useEffect(() => {
    const c = cy.current;
    if (!c) return;
    c.elements().removeClass("dim");
    if (highlight?.length) {
      const keep = c.collection();
      highlight.forEach((id) => { const e = c.getElementById(id); keep.merge(e).merge(e.connectedNodes()); });
      c.elements().not(keep).addClass("dim");
    }
  }, [highlight, data, theme]);

  return <div ref={ref} className="cy" style={{ height }} role="img" aria-label="Money trail and infrastructure graph" />;
}
