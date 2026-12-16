// Time of day for the sky background and the "Time of day" theme. Everything uses the clock of the computer the CRM
// is open on, so the sky matches the window you are sitting next to.

export const SKY_PHASES = ["dawn", "morning", "afternoon", "evening", "night"] as const;
export type SkyPhase = (typeof SKY_PHASES)[number];

/** dawn 5–8, morning 8–12, afternoon 12–17, evening (sunset) 17–20, night 20–5 */
export function phaseAt(date = new Date()): SkyPhase {
  const h = date.getHours();
  if (h >= 5 && h < 8) return "dawn";
  if (h >= 8 && h < 12) return "morning";
  if (h >= 12 && h < 17) return "afternoon";
  if (h >= 17 && h < 20) return "evening";
  return "night";
}

/** The "Time of day" theme: light from 6 AM, dark from 6 PM. */
export function themeAt(date = new Date()): "light" | "dark" {
  const h = date.getHours();
  return h >= 6 && h < 18 ? "light" : "dark";
}

// Saved choices (localStorage). next-themes keeps "theme" itself; these two are ours.
export const BACKGROUND_KEY = "ts-background"; // "sky" (default) | "plain"
export const THEME_MODE_KEY = "ts-theme-mode"; // "time" when the theme follows the clock

export type BackgroundStyle = "sky" | "plain";

const listeners = new Set<() => void>();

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
  listeners.forEach((l) => l());
}

export function subscribePrefs(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export const readBackground = (): BackgroundStyle => (read(BACKGROUND_KEY) === "plain" ? "plain" : "sky");
export const readFollowsClock = () => read(THEME_MODE_KEY) === "time";

export function setBackground(style: BackgroundStyle) {
  write(BACKGROUND_KEY, style);
  document.documentElement.classList.toggle("sky", style === "sky");
}

export function setFollowsClock(on: boolean) {
  write(THEME_MODE_KEY, on ? "time" : null);
}

/**
 * Runs in <head> before the page paints, so the first frame already has the right sky, glass and theme (no flash).
 * New visitors with no saved theme start on "Time of day". It writes the clock's theme into next-themes' "theme" key
 * before next-themes reads it.
 */
export const EARLY_SCRIPT = `(function(){try{
var d=document.documentElement,s=localStorage,h=new Date().getHours();
var p=h>=5&&h<8?"dawn":h>=8&&h<12?"morning":h>=12&&h<17?"afternoon":h>=17&&h<20?"evening":"night";
d.setAttribute("data-sky-phase",p);
if(s.getItem("${BACKGROUND_KEY}")!=="plain")d.classList.add("sky");
var m=s.getItem("${THEME_MODE_KEY}");
if(m===null&&s.getItem("theme")===null){m="time";s.setItem("${THEME_MODE_KEY}","time");}
if(m==="time")s.setItem("theme",h>=6&&h<18?"light":"dark");
}catch(e){document.documentElement.classList.add("sky");}})();`;
