"use client";
import { useEffect, useState } from "react";
import { Clock, Monitor, Moon, Sparkles, Square, Sun } from "lucide-react";
import {
  SKY_PHASES, applyAppearance, readBackground, readMode, setBackground, setMode,
  type BackgroundStyle, type ThemeMode,
} from "@/lib/time-of-day";

export { appearanceBootScript as themeBootScript } from "@/lib/time-of-day";

/**
 * The sky behind the dashboard: the same five scenes as the Trace CRM (styles in globals.css, "Sky background").
 * Keeps the scene, and the "Time of day" / "System" theme, current while the page stays open.
 */
export function SkyBackground() {
  useEffect(() => {
    applyAppearance();
    const id = window.setInterval(applyAppearance, 60_000);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    // a laptop waking from sleep should not wait up to a minute for the right sky
    document.addEventListener("visibilitychange", applyAppearance);
    media.addEventListener("change", applyAppearance);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", applyAppearance);
      media.removeEventListener("change", applyAppearance);
    };
  }, []);
  return (
    <div aria-hidden className="sky-root">
      {SKY_PHASES.map((p) => <div key={p} className={`sky-scene sky-${p}`} />)}
      <div className="sky-stars" />
      <div className="sky-glow sky-glow-a" />
      <div className="sky-glow sky-glow-b" />
    </div>
  );
}

export function ThemeToggle() {
  const [mode, setModeState] = useState<ThemeMode>("time");
  const [bg, setBg] = useState<BackgroundStyle>("sky");
  useEffect(() => {
    setModeState(readMode());
    setBg(readBackground());
  }, []);
  const modes: [ThemeMode, typeof Sun, string][] = [
    ["time", Clock, "Time of day (dark from 6 PM to 6 AM)"],
    ["light", Sun, "Light"],
    ["dark", Moon, "Dark"],
    ["system", Monitor, "System"],
  ];
  const backgrounds: [BackgroundStyle, typeof Sun, string][] = [
    ["sky", Sparkles, "Sky"],
    ["plain", Square, "Plain"],
  ];
  return (
    <div className="stack tight">
      <div className="seg" role="radiogroup" aria-label="Theme">
        {modes.map(([m, Icon, label]) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? "on" : ""} title={label} aria-label={label}
            onClick={() => { setModeState(m); setMode(m); }} style={{ padding: "0 8px" }}>
            <Icon size={13} />
          </button>
        ))}
      </div>
      <div className="xs muted">Background</div>
      <div className="seg" role="radiogroup" aria-label="Background">
        {backgrounds.map(([b, Icon, label]) => (
          <button key={b} type="button" role="radio" aria-checked={bg === b} className={bg === b ? "on" : ""}
            onClick={() => { setBg(b); setBackground(b); }}>
            <Icon size={13} /> {label}
          </button>
        ))}
      </div>
    </div>
  );
}
