"use client";

import * as React from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArrowDown, ArrowUp, Eye, EyeOff, Flame, ListPlus, MoreHorizontal, NotebookPen, PhoneCall, Search, ThumbsDown, ThumbsUp } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, NativeSelect, PageHeader, Pagination } from "@/components/shared/page-parts";
import { useCanWrite, useMe } from "@/components/layout/app-shell";
import { OwnerSelect, useTeam, memberName } from "@/components/shared/team-members";
import { LEVEL_HELP, LevelBadge, TEAM_TZ, teamTime, tzLabel } from "@/components/prospects/engagement-timeline";
import { OpportunityWindow, type PanelTab } from "@/components/opportunities/opportunity-window";
import { ReplySyncControl } from "@/components/inbox/check-for-replies";
import { api, errorMessage } from "@/lib/api";
import { num } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Campaign, ClickedEmail, EngagedPage, EngagedProspect, EngagementLevel, QuickMarkResult, Stage } from "@/lib/types";

const PAGE_SIZE = 50;
const OUTCOMES: [string, string][] = [
  ["", "Any outcome"], ["no_application", "Clicked or visited, no application"],
  ["no_reply", "Clicked or visited, no reply"], ["no_application_no_reply", "Clicked or visited, no application or reply"],
  ["completed", "Completed an application"], ["replied", "Replied"],
];
type SortKey = "name" | "level" | "demo_clicks" | "demo_visits" | "demo_completed" | "watched_video" | "replies" | "last_engagement";
type Sort = { key: SortKey; order: "asc" | "desc" };

/** A column header you click to sort by it; clicking again flips the order. Names start A→Z, numbers and dates
 * biggest/newest first. Anyone who asked for a call back stays on top either way. */
function SortHead({ label, k, sort, onSort, className, title }: {
  label: string; k: SortKey; sort: Sort; onSort: (s: Sort) => void; className?: string; title?: string;
}) {
  const active = sort.key === k;
  return (
    <TableHead className={cn("whitespace-normal leading-tight", className)} title={title} aria-sort={active ? (sort.order === "asc" ? "ascending" : "descending") : undefined}>
      <button type="button" className={cn("inline-flex items-center gap-1 hover:text-foreground", active && "text-foreground")}
        onClick={() => onSort({ key: k, order: active ? (sort.order === "asc" ? "desc" : "asc") : k === "name" ? "asc" : "desc" })}>
        {label}
        {active && (sort.order === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </button>
    </TableHead>
  );
}

const MARKS = {
  interested: { label: "Interested", icon: ThumbsUp, on: "bg-signal/15 text-signal hover:bg-signal/25" },
  not_interested: { label: "Not interested", icon: ThumbsDown, on: "bg-destructive/15 text-destructive hover:bg-destructive/25" },
} as const;
type Mark = keyof typeof MARKS;

function Count({ n, strong }: { n: number; strong?: boolean }) {
  return <span className={cn("tabular-nums", n === 0 ? "text-muted-foreground" : strong && "font-semibold text-signal")}>{num(n)}</span>;
}

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: TEAM_TZ, month: "short", day: "numeric" });
const DAY_YEAR = new Intl.DateTimeFormat("en-US", { timeZone: TEAM_TZ, month: "short", day: "numeric", year: "numeric" });
const TIME = new Intl.DateTimeFormat("en-US", { timeZone: TEAM_TZ, hour: "numeric", minute: "2-digit" });

/** "Nov 24" over "7:51 AM PST" (the year only when it isn't this year): keeps the column narrow. */
function When({ iso }: { iso: string | null }) {
  if (!iso) return <span className="text-muted-foreground">—</span>;
  const d = new Date(iso);
  const day = (d.getFullYear() === new Date().getFullYear() ? DAY : DAY_YEAR).format(d);
  return (
    <div title={teamTime(iso)} className="leading-tight">
      <div>{day}</div>
      <div className="text-xs text-muted-foreground">{TIME.format(d)} {tzLabel(d)}</div>
    </div>
  );
}

const emailLabel = (e: ClickedEmail) => (e.step ? (e.step === 1 ? "First email" : `Follow-up ${e.step - 1}`) : "Email");

/** Which email they clicked and the mailbox it came from; the rest (if any) on hover. */
function ClickedEmailCell({ p }: { p: EngagedProspect }) {
  const [top, ...rest] = p.clicked_emails;
  if (!top) return <span className="text-muted-foreground">{p.campaigns.map((c) => c.name).join(", ") || "—"}</span>;
  const line = (e: ClickedEmail) =>
    `${e.campaign ?? "No campaign"} · ${emailLabel(e)} “${e.subject}” from ${e.from_email}` +
    (e.sent_at ? `, sent ${teamTime(e.sent_at)}` : "") + ` · ${num(e.clicks)} click${e.clicks === 1 ? "" : "s"}`;
  return (
    <div title={p.clicked_emails.map(line).join("\n")}>
      <div className="truncate text-foreground">{top.campaign ?? "No campaign"} · {emailLabel(top)}</div>
      <div className="truncate text-xs">from {top.from_email}{rest.length > 0 && ` · +${rest.length} more`}</div>
    </div>
  );
}

export default function EngagedProspectsPage() {
  const qc = useQueryClient();
  const canWrite = useCanWrite();
  const me = useMe();
  const team = useTeam();
  const [search, setSearch] = React.useState("");
  const [q, setQ] = React.useState("");
  const [level, setLevel] = React.useState<"" | EngagementLevel>("");
  const [showHidden, setShowHidden] = React.useState(false);
  const [outcome, setOutcome] = React.useState("");
  const [campaign, setCampaign] = React.useState("");
  const [owner, setOwner] = React.useState("");
  const [sort, setSort] = React.useState<Sort>({ key: "last_engagement", order: "desc" });
  const [page, setPage] = React.useState(1);
  const [panel, setPanel] = React.useState<{ id: string; tab: PanelTab } | null>(null);
  React.useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  const resetKey = [q, level, campaign, owner, sort.key, sort.order, showHidden, outcome].join("|");
  const [prevKey, setPrevKey] = React.useState(resetKey);
  if (prevKey !== resetKey) {
    setPrevKey(resetKey);
    setPage(1);
  }

  const campaigns = useQuery({ queryKey: ["campaigns", "", false], queryFn: () => api<Campaign[]>("/api/campaigns") });
  const stages = useQuery({ queryKey: ["opportunity-stages"], queryFn: () => api<Stage[]>("/api/opportunities/stages") });
  const list = useQuery({
    queryKey: ["engaged", resetKey, page],
    queryFn: () => api<EngagedPage>("/api/tracking/engaged", {
      query: { q, level, campaign_id: campaign, owner, sort: sort.key, order: sort.order, page, page_size: PAGE_SIZE, hidden: showHidden || undefined, outcome },
    }),
    placeholderData: keepPreviousData,
  });
  const assign = useMutation({
    mutationFn: ({ id, ownerId }: { id: string; ownerId: string | null }) =>
      api(`/api/opportunities/${id}`, { method: "PATCH", body: { owner_id: ownerId } }),
    onSuccess: () => {
      toast.success("Assignment saved");
      qc.invalidateQueries({ queryKey: ["engaged"] });
      qc.invalidateQueries({ queryKey: ["opportunities"] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  // hiding keeps the history; a prospect who engages again comes back on their own
  const setHidden = useMutation({
    mutationFn: ({ p, hide }: { p: EngagedProspect; hide: boolean }) =>
      api(`/api/tracking/engaged/${p.contact_id}/hidden`, { method: hide ? "POST" : "DELETE" }),
    onSuccess: (_d, { p, hide }) => {
      qc.invalidateQueries({ queryKey: ["engaged"] });
      const who = p.name || p.email;
      if (hide) {
        toast.success(`${who} hidden`, {
          description: "Back on the list if they engage again. See them under Hidden.",
          action: { label: "Undo", onClick: () => setHidden.mutate({ p, hide: false }) },
        });
      } else {
        toast.success(`${who} is back on the list`);
      }
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["engaged"] });
    qc.invalidateQueries({ queryKey: ["opportunities"] });
  };
  // one click: into Opportunities (or move their card) as Interested / Not interested, with Undo
  const undoMark = useMutation({
    mutationFn: ({ p, previous }: { p: EngagedProspect; previous: QuickMarkResult["previous"] }) =>
      api(`/api/tracking/engaged/${p.contact_id}/opportunity/undo`, { method: "POST", body: previous }),
    onSuccess: (_d, { p }) => { refresh(); toast.success(`${p.name || p.email} put back`); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const mark = useMutation({
    mutationFn: ({ p, status }: { p: EngagedProspect; status: Mark }) =>
      api<QuickMarkResult>(`/api/tracking/engaged/${p.contact_id}/opportunity`, { method: "POST", body: { lead_status: status } }),
    onSuccess: (r, { p, status }) => {
      refresh();
      const who = p.name || p.email;
      toast.success(r.added ? `${who} added to Opportunities as ${MARKS[status].label}` : `${who} moved to ${MARKS[status].label}`, {
        description: status === "not_interested" ? "Their campaigns are stopped (Undo won't restart them)." : undefined,
        action: { label: "Undo", onClick: () => undoMark.mutate({ p, previous: r.previous }) },
      });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const data = list.data;
  const open = (p: EngagedProspect, tab: PanelTab = "engagement") => setPanel({ id: p.contact_id, tab });
  const filtered = !!(q || level || campaign || owner || outcome);
  return (
    <>
      <PageHeader title="Engaged Prospects"
        description="Prospects who did something measurable after your emails or on trace-studio.tech. Anyone who asked for a call back is listed first. These are engagement signals, not proof of buying intent."
        actions={<ReplySyncControl />} />

      <div role="tablist" aria-label="Engagement level" className="mb-3 flex flex-wrap gap-1.5">
        {(["", "high", "medium", "low"] as const).map((lv) => {
          const count = lv ? data?.levels[lv] : data ? Object.values(data.levels).reduce((a, b) => a + b, 0) : undefined;
          return (
            <button key={lv || "all"} type="button" role="tab" aria-selected={!showHidden && level === lv}
              onClick={() => { setLevel(lv); setShowHidden(false); }}
              title={lv ? LEVEL_HELP[lv] : undefined}
              className={cn("rounded-full border px-3 py-1 text-sm transition-colors",
                !showHidden && level === lv ? "border-foreground bg-foreground text-background" : "hover:bg-muted")}>
              {lv ? `${lv[0].toUpperCase()}${lv.slice(1)}` : "All"}
              {count != null && <span className="ml-1.5 tabular-nums opacity-70">{num(count)}</span>}
            </button>
          );
        })}
        {(showHidden || (data?.hidden ?? 0) > 0) && (
          <button type="button" role="tab" aria-selected={showHidden} onClick={() => { setShowHidden(true); setLevel(""); }}
            title="Prospects you hid. They come back on their own if they engage again."
            className={cn("inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm transition-colors",
              showHidden ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:bg-muted")}>
            <EyeOff className="size-3.5" aria-hidden />Hidden
            {data && <span className="tabular-nums opacity-70">{num(data.hidden)}</span>}
          </button>
        )}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" placeholder="Prospect or company…" aria-label="Search prospects" className="pl-8"
            value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <NativeSelect aria-label="Campaign" value={campaign} onChange={(e) => setCampaign(e.target.value)}>
          <option value="">All campaigns</option>
          {(campaigns.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </NativeSelect>
        <NativeSelect aria-label="Outcome" value={outcome} onChange={(e) => setOutcome(e.target.value)}>
          {OUTCOMES.map(([v, label]) => <option key={v || "any"} value={v}>{label}</option>)}
        </NativeSelect>
        <NativeSelect aria-label="Assigned to" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Anyone</option>
          <option value="me">Assigned to me</option>
          <option value="unassigned">Unassigned</option>
          {(team.data ?? []).filter((m) => m.is_active).map((m) => <option key={m.id} value={m.id}>{memberName(m)}</option>)}
        </NativeSelect>
      </div>

      {list.isError ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <Skeleton className="h-64" />
      ) : data!.items.length === 0 ? (
        <EmptyState icon={showHidden ? EyeOff : Flame}
          title={showHidden ? "Nothing hidden" : filtered ? "No matches" : "No engaged prospects yet"}
          description={showHidden || filtered ? undefined : "Prospects appear here when they click a tracked link, visit or use the demo on trace-studio.tech, or reply. Emails sent before click tracking started can't show clicks."} />
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortHead label="Prospect" k="name" sort={sort} onSort={setSort} />
                  <SortHead label="Level" k="level" sort={sort} onSort={setSort} />
                  <SortHead label="Demo clicks" k="demo_clicks" sort={sort} onSort={setSort} className="text-right" />
                  <SortHead label="Demo visits" k="demo_visits" sort={sort} onSort={setSort} className="hidden sm:table-cell text-right" />
                  <SortHead label="Completed" k="demo_completed" sort={sort} onSort={setSort} className="text-right" />
                  <SortHead label="Watched video" k="watched_video" sort={sort} onSort={setSort} className="hidden sm:table-cell text-right"
                    title="Watched at least half of the demo video" />
                  <SortHead label="Replies" k="replies" sort={sort} onSort={setSort} className="hidden md:table-cell text-right" />
                  <SortHead label="Latest" k="last_engagement" sort={sort} onSort={setSort} className="hidden lg:table-cell" title="Latest engagement" />
                  <TableHead className="hidden xl:table-cell" title="The email they clicked and the mailbox that sent it (hover for all)">Clicked email</TableHead>
                  <TableHead className="hidden md:table-cell">Assigned to</TableHead>
                  <TableHead className="w-24"><span className="sr-only">Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className={list.isPlaceholderData ? "opacity-60" : undefined}>
                {data!.items.map((p) => (
                  <TableRow key={p.contact_id}>
                    <TableCell className="max-w-48">
                      <button type="button" onClick={() => open(p)} className="block max-w-full truncate text-left font-medium hover:underline">
                        {p.name || p.email}
                      </button>
                      <div className="truncate text-xs text-muted-foreground">{p.name ? p.email : null}{p.company && ` · ${p.company}`}</div>
                      {p.callback_requested_at && (
                        <div className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-signal/15 px-2 py-0.5 text-xs font-medium text-signal"
                          title={`Asked for a call back ${teamTime(p.callback_requested_at)}`}>
                          <PhoneCall className="size-3" aria-hidden /> Call back requested
                        </div>
                      )}
                      {p.opportunity && (
                        <div className="mt-0.5 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs"
                          title="On the Opportunities board">
                          <span className="size-2 rounded-full" style={{ backgroundColor: p.opportunity.color }} aria-hidden />
                          Opportunity · {p.opportunity.stage}
                        </div>
                      )}
                    </TableCell>
                    <TableCell><LevelBadge level={p.level} /></TableCell>
                    <TableCell className="text-right"><Count n={p.demo_clicks} /></TableCell>
                    <TableCell className="hidden text-right sm:table-cell"><Count n={p.demo_visits} /></TableCell>
                    <TableCell className="text-right"><Count n={p.demo_completed} strong /></TableCell>
                    <TableCell className="hidden text-right sm:table-cell"><Count n={p.watched_video} /></TableCell>
                    <TableCell className="hidden text-right md:table-cell"><Count n={p.replies} /></TableCell>
                    <TableCell className="hidden text-sm lg:table-cell"><When iso={p.last_engagement_at} /></TableCell>
                    <TableCell className="hidden max-w-52 text-sm text-muted-foreground xl:table-cell">
                      <ClickedEmailCell p={p} />
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      {canWrite ? (
                        <OwnerSelect aria-label={`Assign ${p.name || p.email}`} value={p.owner?.id ?? null} meId={me.data?.user.id}
                          current={p.owner ? { ...p.owner, is_active: true } : null}
                          onChange={(ownerId) => assign.mutate({ id: p.contact_id, ownerId })} className="h-8 w-32" />
                      ) : <span className="text-sm">{p.owner?.name ?? "Unassigned"}</span>}
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-0.5">
                        {canWrite && (Object.keys(MARKS) as Mark[]).map((status) => {
                          const m = MARKS[status];
                          const current = p.opportunity?.lead_status === status;
                          const Icon = m.icon;
                          return (
                            <Button key={status} variant="ghost" size="icon-sm" disabled={current || mark.isPending}
                              aria-pressed={current} aria-label={`${m.label}: ${p.name || p.email}`}
                              title={current ? `In Opportunities as ${m.label}` : `${m.label}: add to Opportunities in one click`}
                              className={cn(current && m.on, current && "disabled:opacity-100")}
                              onClick={() => mark.mutate({ p, status })}>
                              <Icon />
                            </Button>
                          );
                        })}
                        <DropdownMenu>
                          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`More for ${p.name || p.email}`} title="Tasks, notes, hide" />}>
                            <MoreHorizontal />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => open(p, "tasks")}>
                              <ListPlus />Tasks{p.open_tasks > 0 && ` (${p.open_tasks} open)`}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => open(p, "notes")}><NotebookPen />Notes</DropdownMenuItem>
                            {canWrite && (
                              <DropdownMenuItem disabled={setHidden.isPending} onClick={() => setHidden.mutate({ p, hide: !showHidden })}>
                                {showHidden ? <><Eye />Show on the list again</> : <><EyeOff />Hide from this list</>}
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={data!.total} onPage={setPage} />
        </>
      )}

      <OpportunityWindow
        contactId={panel?.id ?? null}
        tab={panel?.tab ?? "engagement"}
        stages={stages.data ?? []}
        canWrite={canWrite}
        onTab={(t) => panel && setPanel({ ...panel, tab: t })}
        onClose={() => { setPanel(null); qc.invalidateQueries({ queryKey: ["engaged"] }); }}
      />
    </>
  );
}
