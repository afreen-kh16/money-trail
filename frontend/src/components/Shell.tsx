import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, setToken, useEvents } from "../api/client";
import { useToast } from "./ui";
import { setTheme, useTheme } from "../theme/theme";

const LAST = "dhansutra.case";
export const lastCase = () => { try { return localStorage.getItem(LAST); } catch { return null; } };

export function useMe() {
  return useQuery({ queryKey: ["me"], queryFn: () => api("/auth/me"), retry: false });
}

export default function Shell({ children }: { children: ReactNode }) {
  const loc = useLocation();
  const nav = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: me } = useMe();
  const m = loc.pathname.match(/^\/cases\/([^/]+)/);
  useEffect(() => { if (m?.[1]) try { localStorage.setItem(LAST, m[1]); } catch { /* */ } }, [m?.[1]]);
  const { data: cases } = useQuery({ queryKey: ["cases"], queryFn: () => api<any[]>("/cases"), enabled: !!me });
  const remembered = lastCase();
  const caseId = m?.[1] ?? (cases?.some((c) => c.id === remembered) ? remembered! : cases?.[0]?.id);
  const { data: status } = useQuery({ queryKey: ["system"], queryFn: () => api("/system/status"), refetchInterval: 15000, enabled: !!me });
  const { data: alerts } = useQuery({ queryKey: ["crosscase"], queryFn: () => api("/crosscase/alerts"), enabled: !!me });
  const [menu, setMenu] = useState<null | "alerts" | "role" | "case">(null);
  useEvents((e) => {
    if (e.type === "alert") toast("Cross-case alert raised");
    if (e.type === "run_done" && e.case_id === caseId) toast("Analysis updated");
    if (e.type === "watch_hit") toast(`Watch pattern "${e.data?.name}" matched ${e.data?.rows} rows (inference)`);
  });
  const current = cases?.find((c) => c.id === caseId);
  const newAlerts = (alerts?.alerts ?? []).filter((a: any) => a.status === "new").length;
  const eng = status?.engine;
  const tabs: Array<[string, string, boolean?]> = [
    ["Dashboard", "/"], ["Case", `/cases/${caseId}`], ["Evidence", `/cases/${caseId}/evidence`], ["Money trail", `/cases/${caseId}/trail`],
    ["Risk", `/cases/${caseId}/risk`], ["Infrastructure", `/cases/${caseId}/infra`], ["Timeline", `/cases/${caseId}/timeline`],
    ["Requests", `/cases/${caseId}/requests`], ["Cross-case", "/crosscase"], ["NCRP lookup", "/ncrp"],["Reports", `/cases/${caseId}/reports`],
    ["AI Council", `/cases/${caseId}/council`], ["Audit", "/audit"],
  ];
  const caseTab = (to: string) => to.startsWith("/cases/");
  const switchUser = async (id: string) => {
    const r = await api("/auth/role", { body: { user_id: id } });
    setToken(r.token);
    qc.clear();
    setMenu(null);
    nav("/");
  };
  return (
    <>
      <header className="bar">
        <div className="top">
          <Link to="/" className="logo">DhanSutra<small>Investigation desk</small></Link>
          <div style={{ position: "relative" }}>
            <button className="case" onClick={() => setMenu(menu === "case" ? null : "case")}>{current ? `${current.case_no} · ${current.title}` : "Choose a case"} ▾</button>
            {menu === "case" && <div className="menu" style={{ left: 0, right: "auto" }}>
              {(cases ?? []).map((c) => <Link key={c.id} className="alertitem" to={`/cases/${c.id}`} onClick={() => setMenu(null)}><strong>{c.case_no}</strong> · {c.title}<div className="faint" style={{ fontSize: 12 }}>{c.owner_name} · {c.next_action}</div></Link>)}
              {!cases?.length && <div className="mute">No cases you can see.</div>}
            </div>}
          </div>
          <Search />
          <div className="sp" />
          <Link to="/system" className={`chipbtn ${eng?.online ? (eng?.rules_only ? "gap" : "") : "off"}`} style={{ textDecoration: "none", color: "inherit" }} title={eng?.error ?? ""}>
            <span className="dot" />Engine {eng?.online ? (eng.rules_only ? "· rules only" : "online") : "offline"}
          </Link>
          <GatewayChip status={status} />
          <ThemeToggle />
          <div style={{ position: "relative" }}>
            <button className="chipbtn" onClick={() => setMenu(menu === "alerts" ? null : "alerts")}>Alerts{newAlerts > 0 && <span className="badge">{newAlerts}</span>}</button>
            {menu === "alerts" && <div className="menu">
              {(alerts?.alerts ?? []).slice(0, 8).map((a: any) => <Link key={a.alert_id} to={`/crosscase/${a.alert_id}`} className={`alertitem ${a.status === "new" ? "acc" : ""}`} onClick={() => setMenu(null)}><strong>Cross-case</strong> · {a.entity_display}<div className="faint" style={{ fontSize: 12 }}>{a.cases.length} cases · recurrence {a.recurrence}</div></Link>)}
              {!alerts?.alerts?.length && <div className="mute">No alerts.</div>}
            </div>}
          </div>
          <div style={{ position: "relative" }}>
            <button className="chipbtn" onClick={() => setMenu(menu === "role" ? null : "role")}>{roleName(me?.role)} · {me?.name}</button>
            {menu === "role" && <RoleMenu onPick={switchUser} onLogout={() => { setToken(null); qc.clear(); nav("/login"); }} />}
          </div>
        </div>
        <nav className="tabs" aria-label="Modules">
          {tabs.map(([label, to]) => {
            const disabled = caseTab(to) && !caseId;
            const on = to === "/" ? loc.pathname === "/" : loc.pathname === to || (to !== `/cases/${caseId}` && loc.pathname.startsWith(to)) || (label === "Cross-case" && loc.pathname.startsWith("/crosscase"));
            return <NavLink key={label} to={disabled ? "#" : to} className={`${on ? "on" : ""} ${disabled ? "dis" : ""}`} end>{label}</NavLink>;
          })}
        </nav>
      </header>
      {eng && !eng.online && <div className="banner bad" style={{ borderRadius: 0, margin: 0 }}>Engine offline: uploads are still hashed and sealed; jobs wait in the queue. {eng.error}</div>}
      <main onClick={() => menu && setMenu(null)}>{children}</main>
      <div className="foot">Runs on this computer only ·facts are solid lines with an evidence reference; dashed lines are inferences an officer must confirm · every view and export is logged</div>
    </>
  );
}

export const roleName = (r?: string) => ({ io: "IO", supervisor: "Supervisor", r4c_analyst: "R4C analyst", administrator: "Admin", auditor: "Auditor" } as Record<string, string>)[r ?? ""] ?? "";

function RoleMenu({ onPick, onLogout }: { onPick: (id: string) => void; onLogout: () => void }) {
  const { data: users } = useQuery({ queryKey: ["users"], queryFn: () => api<any[]>("/auth/users") });
  return (
    <div className="menu">
      <div className="faint" style={{ fontSize: 12, marginBottom: 6 }}>Switch role (hackathon sign-in; MFA is future work)</div>
      {(users ?? []).map((u) => <button key={u.id} className="alertitem" onClick={() => onPick(u.id)}><strong>{u.name}</strong> · {roleName(u.role)}</button>)}
      <button className="btn sm" onClick={onLogout}>Sign out</button>
    </div>
  );
}

function GatewayChip({ status }: { status: any }) {
  const qc = useQueryClient();
  const g = status?.gateway;
  if (!g) return null;
  const toggle = async () => { await api("/system/gateway", { method: "PUT", body: { enabled: !g.enabled } }); qc.invalidateQueries({ queryKey: ["system"] }); };
  return <button className={`chipbtn ${g.enabled ? "" : "gap"}`} onClick={toggle} title={g.live_note}><span className="dot" />Gateway {g.enabled ? "on · passive" : "off · air-gapped"}</button>;
}

function Search() {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<any[] | null>(null);
  const nav = useNavigate();
  const t = useRef<ReturnType<typeof setTimeout>>(null);
  useEffect(() => {
    if (t.current) clearTimeout(t.current);
    if (q.trim().length < 3) { setRes(null); return; }
    t.current = setTimeout(() => api(`/search?q=${encodeURIComponent(q.trim())}`).then((r) => setRes(r.results)).catch(() => setRes([])), 250);
  }, [q]);
  return (
    <div className="search">
      <input placeholder="Search UTR, account, phone, domain, IP" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
      {res && <div className="menu" style={{ left: 0, right: "auto", width: "100%", top: 40 }}>
        {res.map((r, i) => <button key={i} className="alertitem" onClick={() => { setQ(""); setRes(null); nav(r.link); }}><span className="chip">{r.type}</span> <span className="mono">{r.value}</span><div className="faint" style={{ fontSize: 12 }}>{r.case_no}</div></button>)}
        {!res.length && <div className="mute">No match in cases you can see or in the NCRP records.</div>}
        <button className="alertitem" onClick={() => { const t = q.trim(); setQ(""); setRes(null); nav(`/ncrp?q=${encodeURIComponent(t)}`); }}><span className="chip inf">NCRP</span> Search all NCRP records for <span className="mono">{q.trim()}</span></button>
      </div>}
    </div>
  );
}

export function useCaseId() {
  const { id } = useParams();
  return id!;
}

function ThemeToggle() {
  const theme = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button className="chipbtn" onClick={() => setTheme(next)} title={`Switch to ${next} mode`} aria-label={`Switch to ${next} mode`}>
      {theme === "dark" ? "☀ Light" : "☾ Dark"}
    </button>
  );
}
