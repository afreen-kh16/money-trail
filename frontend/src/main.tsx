import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./theme/tokens.css";
import { initTheme } from "./theme/theme";
import { getToken } from "./api/client";
import Shell from "./components/Shell";
import { DrawerProvider, ToastProvider } from "./components/ui";
import Login from "./screens/Login";
import Dashboard from "./screens/Dashboard";
import CaseOverview from "./screens/CaseOverview";
import Evidence from "./screens/Evidence";
import FixMapping from "./screens/FixMapping";
import MoneyTrail from "./screens/MoneyTrail";
import RiskList from "./screens/RiskList";
import RiskProfile from "./screens/RiskProfile";
import Infrastructure from "./screens/Infrastructure";
import Timeline from "./screens/Timeline";
import Requests from "./screens/Requests";
import CrossCase from "./screens/CrossCase";
import Reports from "./screens/Reports";
import Council from "./screens/Council";
import Audit from "./screens/Audit";
import System from "./screens/System";
import NcrpLookup from "./screens/NcrpLookup";

const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 5000, retry: (n, e: any) => e?.status !== 403 && e?.status !== 401 && n < 1, refetchOnWindowFocus: false } } });

function Guard({ children }: { children: React.ReactNode }) {
  if (!getToken()) return <Navigate to="/login" replace />;
  return <Shell>{children}</Shell>;
}

initTheme();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <ToastProvider>
          <DrawerProvider>
            <Routes>
              <Route path="/login" element={<Login />} />
              <Route path="/" element={<Guard><Dashboard /></Guard>} />
              <Route path="/cases/:id" element={<Guard><CaseOverview /></Guard>} />
              <Route path="/cases/:id/evidence" element={<Guard><Evidence /></Guard>} />
              <Route path="/cases/:id/evidence/fix/:fileId" element={<Guard><FixMapping /></Guard>} />
              <Route path="/cases/:id/trail" element={<Guard><MoneyTrail /></Guard>} />
              <Route path="/cases/:id/risk" element={<Guard><RiskList /></Guard>} />
              <Route path="/cases/:id/risk/:aid" element={<Guard><RiskProfile /></Guard>} />
              <Route path="/cases/:id/infra" element={<Guard><Infrastructure /></Guard>} />
              <Route path="/cases/:id/timeline" element={<Guard><Timeline /></Guard>} />
              <Route path="/cases/:id/requests" element={<Guard><Requests /></Guard>} />
              <Route path="/cases/:id/reports" element={<Guard><Reports /></Guard>} />
              <Route path="/cases/:id/council" element={<Guard><Council /></Guard>} />
              <Route path="/crosscase" element={<Guard><CrossCase /></Guard>} />
              <Route path="/crosscase/:alertId" element={<Guard><CrossCase /></Guard>} />
              <Route path="/ncrp" element={<Guard><NcrpLookup /></Guard>} />
              <Route path="/audit" element={<Guard><Audit /></Guard>} />
              <Route path="/system" element={<Guard><System /></Guard>} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </DrawerProvider>
        </ToastProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
