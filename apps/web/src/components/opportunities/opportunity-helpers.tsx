"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import type { OppTask, TaskBrief } from "@/lib/types";

export const REMINDER_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "No reminder" },
  { value: "0", label: "At due time" },
  { value: "15", label: "15 minutes before" },
  { value: "60", label: "1 hour before" },
  { value: "1440", label: "1 day before" },
];

export function reminderLabel(minutes: number | null) {
  if (minutes === null) return null;
  return REMINDER_OPTIONS.find((o) => o.value === String(minutes))?.label ?? `${minutes} min before`;
}

export const money = (cents: number | null | undefined) =>
  ((cents ?? 0) / 100).toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });

/** Short zone label for an IANA name in the viewer's locale, e.g. "CDT". */
export function zoneAbbr(iso: string, tz: string | null) {
  if (!tz) return "";
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
      .formatToParts(new Date(iso)).find((p) => p.type === "timeZoneName")?.value ?? tz;
  } catch {
    return tz;
  }
}

/** "Mar 10, 2030 · 2:30 PM CDT" in the task's own timezone. */
export function dueLabel(t: Pick<OppTask, "due_at" | "due_date" | "due_time" | "timezone"> | TaskBrief) {
  if (!t.due_at) return "No due date";
  const date = "due_date" in t && t.due_date ? t.due_date : null;
  const time = "due_time" in t && t.due_time ? t.due_time : null;
  if (date && time) {
    const [h, m] = time.split(":").map(Number);
    const d = new Date(`${date}T00:00:00`);
    d.setHours(h, m);
    return `${format(d, "MMM d, yyyy · h:mm a")} ${zoneAbbr(t.due_at, t.timezone)}`.trim();
  }
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: t.timezone ?? undefined, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(t.due_at));
  } catch {
    return format(new Date(t.due_at), "MMM d, yyyy h:mm a");
  }
}

export function useInvalidateOpportunity(contactId: string) {
  const qc = useQueryClient();
  return React.useCallback(
    (...extra: string[]) => {
      qc.invalidateQueries({ queryKey: ["opportunity", contactId] });
      qc.invalidateQueries({ queryKey: ["opportunities"] });
      for (const k of extra) qc.invalidateQueries({ queryKey: [k, contactId] });
    },
    [qc, contactId],
  );
}

// Unsaved-changes registry: each editor reports whether it holds unsaved input, so closing can ask first.
type DirtyCtx = { set: (key: string, dirty: boolean) => void };
export const DirtyContext = React.createContext<DirtyCtx>({ set: () => {} });

export function useDirty(key: string, dirty: boolean) {
  const { set } = React.useContext(DirtyContext);
  React.useEffect(() => {
    set(key, dirty);
    return () => set(key, false);
  }, [key, dirty, set]);
}

/**
 * Look of the opportunity and subscription windows: centered over the page (full screen on a phone), frosted glass,
 * opening with a short scale-and-fade. Only opacity, scale and translate animate, so it stays smooth on long boards.
 */
export const WINDOW_BACKDROP =
  "fixed inset-0 z-50 bg-white/10 backdrop-blur-md dark:bg-[rgb(8_10_22/0.28)] transition-opacity duration-300 ease-out data-ending-style:opacity-0 data-ending-style:duration-200 data-starting-style:opacity-0";
export const WINDOW_POPUP = [
  "fixed z-50 flex flex-col overflow-hidden text-popover-foreground outline-none",
  "inset-0 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2",
  "sm:h-[min(900px,calc(100dvh-4rem))] sm:w-[min(1180px,calc(100vw-4rem))] sm:rounded-2xl",
  "bg-popover/80 backdrop-blur-2xl backdrop-saturate-150 ring-1 ring-foreground/10 shadow-[0_40px_120px_-30px_rgb(0_0_0/0.45)]",
  "transition-[opacity,scale,translate] duration-[420ms] ease-[cubic-bezier(0.16,1,0.3,1)]",
  "data-starting-style:opacity-0 data-starting-style:scale-[0.94] max-sm:data-starting-style:translate-y-6",
  "data-ending-style:opacity-0 data-ending-style:scale-[0.97] data-ending-style:duration-200 data-ending-style:ease-in",
].join(" ");
