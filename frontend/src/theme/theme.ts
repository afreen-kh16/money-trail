// Light / dark switch. The choice sits on <html data-theme> (tokens.css reads it) and is remembered per browser.
import { useEffect, useState } from "react";

export type Theme = "light" | "dark";
const KEY = "dhansutra.theme";
const EVENT = "dhansutra-theme";

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function setTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem(KEY, t); } catch { /* private mode: still switches for this page */ }
  window.dispatchEvent(new Event(EVENT));
}

/** Applies the remembered theme (default light). Called once before the app renders. */
export function initTheme() {
  let t: Theme = "light";
  try { if (localStorage.getItem(KEY) === "dark") t = "dark"; } catch { /* ignore */ }
  document.documentElement.dataset.theme = t;
}

/** Current theme, re-rendering when it changes (used by the toggle and by canvases that read CSS colours). */
export function useTheme(): Theme {
  const [t, set] = useState<Theme>(currentTheme);
  useEffect(() => {
    const on = () => set(currentTheme());
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return t;
}
