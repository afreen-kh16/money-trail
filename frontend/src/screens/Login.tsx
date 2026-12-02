import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { api, setToken } from "../api/client";
import { roleName } from "../components/Shell";

const ROLE_NOTE: Record<string, string> = {
  io: "Own cases: evidence, trail, risk, requests, council",
  supervisor: "Unit cases; approves outgoing requests",
  r4c_analyst: "Cross-case alerts and access grants",
  administrator: "Users and system only — no case data",
  auditor: "Read-only audit log and chain verification",
};

export default function Login() {
  const nav = useNavigate();
  const { data: users, error } = useQuery({ queryKey: ["users"], queryFn: () => api<any[]>("/auth/users") });
  const go = async (id: string) => {
    const r = await api("/auth/login", { body: { user_id: id } });
    setToken(r.token);
    nav("/");
  };
  return (
    <main style={{ maxWidth: 720, paddingTop: 60 }}>
      <div className="logo" style={{ fontSize: 24 }}>DhanSutra<small>Investigation desk · PS05</small></div>
      <p className="mute">Offline evidence desk: bank statements to a verified money trail, joined to the scam's infrastructure, with unit-level case memory.</p>
      <div className="card">
        <h3>Sign in as <span className="r">hackathon role switcher · multi-factor sign-in is future work</span></h3>
        {error && <div className="banner bad">Backend not reachable: start it with <span className="mono">npm run dev</span> in backend/</div>}
        <div className="g g2">
          {(users ?? []).map((u) => (
            <button key={u.id} className="tile" onClick={() => go(u.id)}>
              <div style={{ fontWeight: 600 }}>{u.name}</div>
              <div className="l">{roleName(u.role)}</div>
              <div className="s">{ROLE_NOTE[u.role]}</div>
            </button>
          ))}
        </div>
      </div>
      <p className="faint" style={{ fontSize: 12 }}>Synthetic data only. Every sign-in, view, upload, edit and export is written to a hash-chained audit log.</p>
    </main>
  );
}
