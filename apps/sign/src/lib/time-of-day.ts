// Time of day for the sky background and the "Time of day" theme: the same scenes and hours as the Trace CRM
// (apps/web/src/lib/time-of-day.ts), so both apps look alike. Uses the clock of the computer TRACE.SIGN is open on.
// Only the dashboard (/admin) gets the sky; the public signing pages keep their plain look.

export const SKY_PHASES = ["dawn", "morning", "afternoon", "evening", "night"] as const;
export type SkyPhase = (typeof SKY_PHASES)[number];
export type ThemeMode = "time" | "light" | "dark" | "system";
export type BackgroundStyle = "sky" | "plain";

/** dawn 5–8, morning 8–12, afternoon 12–17, evening (sunset) 17–19, night 19–5 */
export function phaseAt(date = new Date()): SkyPhase {
  const h = date.getHours();
  if (h >= 5 && h < 8) return "dawn";
  if (h >= 8 && h < 12) return "morning";
  if (h >= 12 && h < 17) return "afternoon";
  if (h >= 17 && h < 19) return "evening";
  return "night";
}

/** The "Time of day" theme: light from 6 AM, dark from 6 PM. */
export function themeAt(date = new Date()): "light" | "dark" {
  const h = date.getHours();
  return h >= 6 && h < 18 ? "light" : "dark";
}

export const THEME_KEY = "ts-theme"; // "time" | "light" | "dark" | (unset = system, or "time" in the dashboard)
export const BACKGROUND_KEY = "ts-background"; // "sky" (default) | "plain"

const inDashboard = () => location.pathname.startsWith("/admin");

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: the choice lasts until the page reloads */
  }
}

export function readMode(): ThemeMode {
  const m = read(THEME_KEY);
  if (m === "time" || m === "light" || m === "dark") return m;
  if (m === "system") return "system";
  return inDashboard() ? "time" : "system";
}

export const readBackground = (): BackgroundStyle => (read(BACKGROUND_KEY) === "plain" ? "plain" : "sky");

/** The light/dark the page should show now for a mode. */
export function resolve(mode: ThemeMode): "light" | "dark" {
  if (mode === "time") return themeAt();
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Applies the theme, the sky scene and the background to <html>. */
export function applyAppearance() {
  const d = document.documentElement;
  d.dataset.theme = resolve(readMode());
  d.dataset.skyPhase = phaseAt();
  d.classList.toggle("sky", inDashboard() && readBackground() === "sky");
}

export function setMode(mode: ThemeMode) {
  write(THEME_KEY, mode === "system" ? "system" : mode);
  applyAppearance();
}

export function setBackground(style: BackgroundStyle) {
  write(BACKGROUND_KEY, style);
  applyAppearance();
}

/** Runs in <head> before the page paints, so the first frame already has the right theme, sky and glass. */
export const appearanceBootScript = `(function(){try{
var d=document.documentElement,s=localStorage,h=new Date().getHours(),a=location.pathname.indexOf("/admin")===0;
d.setAttribute("data-sky-phase",h>=5&&h<8?"dawn":h>=8&&h<12?"morning":h>=12&&h<17?"afternoon":h>=17&&h<19?"evening":"night");
if(a&&s.getItem("${BACKGROUND_KEY}")!=="plain")d.classList.add("sky");
var m=s.getItem("${THEME_KEY}");if(m!=="time"&&m!=="light"&&m!=="dark")m=m==="system"||!a?"system":"time";
d.setAttribute("data-theme",m==="time"?(h>=6&&h<18?"light":"dark"):m==="system"?(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"):m);
}catch(e){}})();`;
