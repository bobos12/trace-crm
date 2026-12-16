"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Archive, ArchiveRestore, ArrowDownWideNarrow, ArrowUpNarrowWide, CalendarDays, MailPlus, MoreHorizontal, Pause, Play, Plus, RotateCcw, Send, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmDialog, EmptyState, ErrorState, NativeSelect, PageHeader, StatusBadge } from "@/components/shared/page-parts";
import { NewCampaignDialog } from "@/components/campaigns/new-campaign-dialog";
import { SendConfirmDialog } from "@/components/campaigns/send-confirm-dialog";
import { useCanWrite } from "@/components/layout/app-shell";
import { api, errorMessage } from "@/lib/api";
import { num, pct, relTime } from "@/lib/format";
import type { Campaign } from "@/lib/types";

type SortKey = "name" | "status" | "leads" | "sent" | "replied" | "reply_rate" | "emails" | "created";
type Sort = { key: SortKey; order: "asc" | "desc" };
const TEXT_KEYS: SortKey[] = ["name", "status"];

function sortValue(c: Campaign, key: SortKey): string | number {
  switch (key) {
    case "name": return c.name.toLowerCase();
    case "status": return c.status;
    case "leads": return c.stats.leads;
    case "sent": return c.stats.sent;
    case "replied": return c.stats.replied;
    case "reply_rate": return c.stats.reply_rate ?? 0;
    case "emails": return c.steps.length;
    case "created": return c.created_at;
  }
}

function sortCampaigns(items: Campaign[], sort: Sort): Campaign[] {
  const dir = sort.order === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    const x = sortValue(a, sort.key), y = sortValue(b, sort.key);
    const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    // ties (e.g. every Active campaign) keep newest first
    return cmp * dir || b.created_at.localeCompare(a.created_at);
  });
}

const SORT_LABELS: Record<SortKey, string> = {
  created: "Created", name: "Name", status: "Status", leads: "Prospects", sent: "Sent", replied: "Replies",
  reply_rate: "Reply rate", emails: "Emails in sequence",
};

/** Step 1 is the first email; the rest are follow-ups. */
function stepLabel(position: number) {
  return position === 1 ? "First email" : `Follow-up ${position - 1}`;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-sm font-semibold tabular-nums">{value}</div>
      <div className="truncate text-[11px] text-muted-foreground">{label}</div>
    </div>
  );
}

function CampaignCard({ c, actions }: { c: Campaign; actions?: React.ReactNode }) {
  const bySteps = c.stats.sent_by_step ?? {};
  const positions = c.steps.map((s, i) => s.position ?? i + 1).sort((a, b) => a - b);
  const router = useRouter();
  const href = `/campaigns/${c.id}`;
  return (
    <div
      onClick={(e) => {
        if (window.getSelection()?.toString()) return; // selecting text, not opening
        if (e.metaKey || e.ctrlKey) window.open(href, "_blank");
        else router.push(href);
      }}
      className="relative grid min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)] content-start gap-2 rounded-lg border bg-card p-3 text-sm shadow-xs transition-[border-color] focus-within:ring-2 focus-within:ring-ring hover:border-foreground/25"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {/* the whole card opens the campaign; the name stays a real link for the keyboard and "open in new tab" */}
          <Link href={href} onClick={(e) => e.stopPropagation()} className="block truncate font-medium outline-none" title={c.name}>
            {c.name}
          </Link>
          {c.last_error ? (
            <div className="truncate text-xs text-destructive" title={c.last_error}>{c.last_error}</div>
          ) : (
            <div className="truncate text-xs text-muted-foreground">{[c.industry, c.target_location].filter(Boolean).join(" · ") || "\u00a0"}</div>
          )}
        </div>
        {/* the actions menu opens in a popup, but its clicks still bubble here through React: keep them off the card */}
        <div className="-mr-1 -mt-1 flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
          <StatusBadge status={c.status} className="text-[11px]" />
          {actions}
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2 border-y py-2">
        <Stat label="Prospects" value={num(c.stats.leads)} />
        <Stat label="Sent" value={num(c.stats.sent)} />
        <Stat label="Replies" value={c.stats.replied ? `${num(c.stats.replied)} · ${pct(c.stats.reply_rate)}` : "0"} />
      </div>
      {positions.length > 0 && (
        <ul className="grid gap-0.5 text-xs" aria-label="Emails sent per step">
          {positions.map((p) => (
            <li key={p} className="flex items-center justify-between gap-2">
              <span className="truncate text-muted-foreground">{stepLabel(p)}</span>
              <span className="shrink-0 tabular-nums">{num(bySteps[String(p)] ?? 0)} sent</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <CalendarDays className="size-3 shrink-0" aria-hidden />
        <span title={new Date(c.created_at).toLocaleString()}>Created {relTime(c.created_at)}</span>
      </div>
    </div>
  );
}

const ACTION_DONE: Record<string, string> = { pause: "Campaign paused", resume: "Campaign resumed", archive: "Campaign archived", unarchive: "Campaign restored" };

function RowActions({ c, onAction, onRelaunch, onAddFollowUp, onDelete }: {
  c: Campaign; onAction: (c: Campaign, name: string) => void; onRelaunch: (c: Campaign) => void;
  onAddFollowUp: (c: Campaign) => void; onDelete: (c: Campaign) => void;
}) {
  const running = c.status === "active" || c.status === "scheduled";
  const finished = c.status === "completed" || c.status === "stopped";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${c.name}`} />}>
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {c.status === "completed" && !c.archived_at && (
          <DropdownMenuItem onClick={() => onAddFollowUp(c)}>
            <MailPlus /> Add follow-up
          </DropdownMenuItem>
        )}
        {finished && (
          <DropdownMenuItem onClick={() => onRelaunch(c)}>
            <RotateCcw /> Relaunch
          </DropdownMenuItem>
        )}
        {(c.status === "paused" || c.status === "error") && !c.archived_at && (
          <DropdownMenuItem onClick={() => onAction(c, "resume")}>
            <Play /> Resume
          </DropdownMenuItem>
        )}
        {running && (
          <DropdownMenuItem onClick={() => onAction(c, "pause")}>
            <Pause /> Pause
          </DropdownMenuItem>
        )}
        {c.archived_at ? (
          <DropdownMenuItem onClick={() => onAction(c, "unarchive")}>
            <ArchiveRestore /> Restore from archive
          </DropdownMenuItem>
        ) : (
          !running && (
            <DropdownMenuItem onClick={() => onAction(c, "archive")}>
              <Archive /> Archive
            </DropdownMenuItem>
          )
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => onDelete(c)}>
          <Trash2 /> Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function CampaignsList() {
  const params = useSearchParams();
  const router = useRouter();
  const qc = useQueryClient();
  const [deleting, setDeleting] = React.useState<Campaign | null>(null);
  const [relaunched, setRelaunched] = React.useState<Campaign | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["campaigns"] });
  const action = useMutation({
    mutationFn: ({ c, name }: { c: Campaign; name: string }) => api<Campaign>(`/api/campaigns/${c.id}/${name}`, { method: "POST" }),
    onSuccess: (_, { name }) => {
      toast.success(ACTION_DONE[name] ?? "Done");
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: (c: Campaign) => api(`/api/campaigns/${c.id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.success("Campaign deleted");
      setDeleting(null);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const relaunch = useMutation({
    mutationFn: (c: Campaign) => api<Campaign>(`/api/campaigns/${c.id}/relaunch`, { method: "POST" }),
    onSuccess: (copy) => {
      setRelaunched(copy);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const start = useMutation({
    mutationFn: (c: Campaign) => api<Campaign>(`/api/campaigns/${c.id}/start`, { method: "POST" }),
    onSuccess: (c) => {
      toast.success(c.status === "scheduled" ? "Campaign scheduled" : "Campaign relaunched");
      setRelaunched(null);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const canWrite = useCanWrite();
  const [sort, setSort] = React.useState<Sort>({ key: "created", order: "desc" });
  const [archived, setArchived] = React.useState(false);
  // ?new=1 (e.g. from Imported Lists) opens the new-campaign wizard
  const [creating, setCreating] = React.useState(params.get("new") === "1");

  const list = useQuery({
    queryKey: ["campaigns", "", archived],
    queryFn: () => api<Campaign[]>("/api/campaigns", { query: { archived } }),
  });

  const items = React.useMemo(() => sortCampaigns(list.data ?? [], sort), [list.data, sort]);
  return (
    <>
      <PageHeader
        title="Campaigns"
        description="Named groups of prospects, each with an initial email and follow-ups sent from your mailboxes."
        actions={
          canWrite && (
            <Button onClick={() => setCreating(true)}>
              <Plus /> New campaign
            </Button>
          )
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={archived} onChange={(e) => setArchived(e.target.checked)} />
          Show archived
        </label>
        <div className="ml-auto flex items-center gap-1.5">
          <NativeSelect aria-label="Sort by" value={sort.key}
            onChange={(e) => {
              const key = e.target.value as SortKey;
              setSort({ key, order: TEXT_KEYS.includes(key) ? "asc" : "desc" });
            }}>
            {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => <option key={k} value={k}>Sort: {SORT_LABELS[k]}</option>)}
          </NativeSelect>
          <Button variant="outline" size="icon-sm" aria-label={sort.order === "asc" ? "Ascending, click for descending" : "Descending, click for ascending"}
            onClick={() => setSort({ ...sort, order: sort.order === "asc" ? "desc" : "asc" })}>
            {sort.order === "asc" ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}
          </Button>
        </div>
      </div>

      {list.isError ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-40 rounded-lg" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          icon={Send}
          title={archived ? "No campaigns match" : "No campaigns yet"}
          description={archived ? "Try another filter." : "Create a campaign, write its sequence, enroll prospects and start sending."}
          action={
            canWrite && !archived && (
              <Button onClick={() => setCreating(true)}>
                <Plus /> New campaign
              </Button>
            )
          }
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {items.map((c) => (
            <CampaignCard key={c.id} c={c} actions={canWrite && (
              <RowActions c={c} onAction={(x, name) => action.mutate({ c: x, name })} onRelaunch={(x) => relaunch.mutate(x)}
                onAddFollowUp={(x) => router.push(`/campaigns/${x.id}?tab=sequence&add=1`)} onDelete={setDeleting} />
            )} />
          ))}
        </div>
      )}

      <NewCampaignDialog open={creating} onOpenChange={setCreating} />
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete “${deleting?.name}”?`}
        description="Sending stops immediately. Sent history and replies stay in the inbox and analytics."
        confirmLabel="Delete campaign"
        destructive
        pending={del.isPending}
        onConfirm={() => deleting && del.mutate(deleting)}
      />
      {relaunched && (
        <SendConfirmDialog
          campaign={relaunched}
          open
          onOpenChange={(o) => {
            if (!o) {
              toast.info(`“${relaunched.name}” is saved as a draft. Nothing was sent.`);
              setRelaunched(null);
            }
          }}
          pending={start.isPending}
          onConfirm={() => start.mutate(relaunched)}
          onFix={(tab) => router.push(`/campaigns/${relaunched.id}?tab=${tab}`)}
        />
      )}
    </>
  );
}

export default function CampaignsPage() {
  return (
    <React.Suspense fallback={<Skeleton className="h-64" />}>
      <CampaignsList />
    </React.Suspense>
  );
}
