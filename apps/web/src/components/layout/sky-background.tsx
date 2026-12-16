"use client";

import * as React from "react";
import { useTheme } from "next-themes";
import { SKY_PHASES, phaseAt, readFollowsClock, subscribePrefs, themeAt } from "@/lib/time-of-day";

/**
 * The sky behind the whole CRM: dawn, morning, afternoon, sunset and night scenes stacked on top of each other.
 * The scene that matches the clock is shown (html[data-sky-phase]); the others fade out over a few seconds.
 * Pure CSS gradients, no images. The styles are in globals.css, under "Sky background".
 * Hidden when the person picks the plain background (no "sky" class on <html>).
 */
export function SkyBackground() {
  const { setTheme, theme } = useTheme();
  const followsClock = React.useSyncExternalStore(subscribePrefs, readFollowsClock, () => false);

  React.useEffect(() => {
    const tick = () => {
      document.documentElement.setAttribute("data-sky-phase", phaseAt());
      if (followsClock) {
        const want = themeAt();
        if (theme !== want) setTheme(want);
      }
    };
    tick();
    const id = window.setInterval(tick, 60_000);
    // a laptop waking from sleep should not wait up to a minute for the right sky
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [followsClock, theme, setTheme]);

  return (
    <div aria-hidden className="sky-root">
      {SKY_PHASES.map((p) => (
        <div key={p} className={`sky-scene sky-${p}`} />
      ))}
      <div className="sky-stars" />
      <div className="sky-glow sky-glow-a" />
      <div className="sky-glow sky-glow-b" />
    </div>
  );
}
