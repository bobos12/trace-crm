"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useCanWrite } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import { api, errorMessage } from "@/lib/api";
import { relTime } from "@/lib/format";
import { cn } from "@/lib/utils";

export type ReplySyncResult = {
  synced: number;
  processed: number;
  errors: number;
  remaining: number;
  last_synced_at: string | null;
  backing_off: number;
  needs_reconnect: number;
};

const EVERY_MS = 60_000;
// what a sync can change on screen
const AFFECTED = [["inbox"], ["inbox-unread"], ["inbox-thread"], ["engaged"]] as const;

/** Checks the mailboxes for new replies while this page is open: on load, then every minute. React Query pauses
 *  the interval when the tab is hidden or after 10 idle minutes (providers.tsx), so an unattended tab never keeps
 *  the database awake. The server throttles each mailbox, so several open tabs cost nothing extra. */
export function useReplySync() {
  const qc = useQueryClient();
  const canWrite = useCanWrite(); // viewers can't trigger a sync (the API refuses); they see what others' syncs bring in
  const refresh = React.useCallback(
    (r: ReplySyncResult) => {
      qc.setQueryData(["reply-sync"], r);
      if (r.processed > 0) AFFECTED.forEach((queryKey) => qc.invalidateQueries({ queryKey: [...queryKey] }));
    },
    [qc],
  );
  const auto = useQuery({
    queryKey: ["reply-sync"],
    queryFn: async () => {
      const r = await api<ReplySyncResult>("/api/inbox/sync", { method: "POST" });
      if (r.processed > 0) AFFECTED.forEach((queryKey) => qc.invalidateQueries({ queryKey: [...queryKey] }));
      return r;
    },
    enabled: canWrite,
    refetchInterval: EVERY_MS,
    staleTime: 30_000,
    retry: false,
  });
  const now = useMutation({
    mutationFn: () => api<ReplySyncResult>("/api/inbox/sync", { method: "POST", query: { force: true } }),
    onSuccess: (r) => {
      refresh(r);
      if (r.processed > 0) toast.success(`${r.processed} new repl${r.processed === 1 ? "y" : "ies"}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return { canWrite, data: now.data ?? auto.data, syncing: now.isPending || auto.isFetching, syncNow: () => now.mutate() };
}

/** "Synced 2 min ago" + a Sync now button, for a page header. */
export function ReplySyncControl({ className }: { className?: string }) {
  const { canWrite, data, syncing, syncNow } = useReplySync();
  // re-render every 30 s so the relative time stays current
  const [, tick] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    const t = window.setInterval(tick, 30_000);
    return () => window.clearInterval(t);
  }, []);
  if (!canWrite) return null;
  const warn = data && (data.needs_reconnect > 0 || data.backing_off > 0);
  const label = syncing && !data
    ? "Checking for replies…"
    : data?.last_synced_at
      ? `Replies synced ${relTime(data.last_synced_at)}`
      : "Not synced yet";
  const title = warn
    ? [
        data.needs_reconnect ? `${data.needs_reconnect} mailbox(es) need reconnecting in Email Accounts.` : "",
        data.backing_off ? `${data.backing_off} mailbox(es) failed to sync and will retry automatically.` : "",
      ].filter(Boolean).join(" ")
    : "New replies are checked every minute while this page is open.";
  return (
    <div className={cn("flex items-center gap-2 text-xs text-muted-foreground", className)}>
      <span title={title} className={cn(warn && "text-amber-600 dark:text-amber-400")} aria-live="polite">
        {label}
        {warn ? " · check mailboxes" : ""}
      </span>
      <Button variant="outline" size="sm" onClick={syncNow} disabled={syncing} aria-label="Check for new replies now">
        <RefreshCw className={cn(syncing && "animate-spin")} /> Sync now
      </Button>
    </div>
  );
}
