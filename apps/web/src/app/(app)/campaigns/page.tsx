"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, MailPlus, MoreHorizontal, Pause, Play, Plus, RotateCcw, Send, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmDialog, EmptyState, ErrorState, PageHeader, StatusBadge } from "@/components/common";
import { NewCampaignDialog } from "@/components/campaign/new-campaign-dialog";
import { SendConfirmDialog } from "@/components/campaign/send-confirm-dialog";
import { useCanWrite } from "@/components/app-shell";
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

/** A column header you click to sort by it; clicking again flips the order. Words start A→Z, numbers and dates biggest/newest first. */
function SortHead({ label, k, sort, onSort, className }: { label: string; k: SortKey; sort: Sort; onSort: (s: Sort) => void; className?: string }) {
  const active = sort.key === k;
  return (
    <TableHead className={className} aria-sort={active ? (sort.order === "asc" ? "ascending" : "descending") : undefined}>
      <button type="button" className="inline-flex items-center gap-1 hover:text-foreground"
        onClick={() => onSort({ key: k, order: active ? (sort.order === "asc" ? "desc" : "asc") : TEXT_KEYS.includes(k) ? "asc" : "desc" })}>
        {label}
        {active && (sort.order === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </button>
    </TableHead>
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
      </div>

      {list.isError ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <div className="grid gap-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-12" />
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
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <SortHead label="Campaign" k="name" sort={sort} onSort={setSort} />
                <SortHead label="Status" k="status" sort={sort} onSort={setSort} />
                <SortHead label="Prospects" k="leads" sort={sort} onSort={setSort} className="text-right" />
                <SortHead label="Sent" k="sent" sort={sort} onSort={setSort} className="hidden text-right sm:table-cell" />
                <SortHead label="Replies" k="replied" sort={sort} onSort={setSort} className="hidden text-right md:table-cell" />
                <SortHead label="Reply rate" k="reply_rate" sort={sort} onSort={setSort} className="hidden text-right md:table-cell" />
                <SortHead label="Emails" k="emails" sort={sort} onSort={setSort} className="hidden lg:table-cell" />
                <SortHead label="Created" k="created" sort={sort} onSort={setSort} className="hidden lg:table-cell" />
                {canWrite && <TableHead><span className="sr-only">Actions</span></TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="max-w-72">
                    <Link href={`/campaigns/${c.id}`} className="block truncate font-medium hover:underline">
                      {c.name}
                    </Link>
                    {c.last_error ? (
                      <div className="truncate text-xs text-destructive">{c.last_error}</div>
                    ) : (c.target_location || c.industry) && (
                      <div className="truncate text-xs text-muted-foreground">{[c.industry, c.target_location].filter(Boolean).join(" · ")}</div>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={c.status} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{num(c.stats.leads)}</TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">{num(c.stats.sent)}</TableCell>
                  <TableCell className="hidden text-right tabular-nums md:table-cell">{num(c.stats.replied)}</TableCell>
                  <TableCell className="hidden text-right tabular-nums md:table-cell">{pct(c.stats.reply_rate)}</TableCell>
                  <TableCell className="hidden lg:table-cell">{c.steps.length}</TableCell>
                  <TableCell className="hidden text-muted-foreground lg:table-cell">{relTime(c.created_at)}</TableCell>
                  {canWrite && (
                    <TableCell className="w-10 text-right">
                      <RowActions c={c} onAction={(x, name) => action.mutate({ c: x, name })} onRelaunch={(x) => relaunch.mutate(x)}
                        onAddFollowUp={(x) => router.push(`/campaigns/${x.id}?tab=sequence&add=1`)} onDelete={setDeleting} />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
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
