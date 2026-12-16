"use client";

import * as React from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlarmClock, CalendarClock, CheckCircle2, ChevronDown, CircleDashed, Clock, FileSignature, Hand, Mail, MessageSquareReply,
  MonitorPlay, Phone, PhoneCall, PlayCircle, type LucideIcon,
} from "lucide-react";
import { cn } from "cn";
import { Button, buttonVariants } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState, PageHeader } from "@/components/shared/page-parts";
import { useCanWrite } from "@/components/layout/app-shell";
import { OpportunityWindow, type PanelTab } from "@/components/opportunities/opportunity-window";
import { api, errorMessage } from "@/lib/api";
import { dateTime, relTime } from "@/lib/format";
import type { Stage, TodayGroup, TodayItem, TodayList, TodayOutcome, TodayReasonKind } from "@/lib/types";

const REASON: Record<TodayReasonKind, { icon: LucideIcon; tone: string }> = {
  callback: { icon: PhoneCall, tone: "bg-destructive/15 text-destructive" },
  reply: { icon: MessageSquareReply, tone: "bg-sky-500/15 text-sky-600 dark:text-sky-400" },
  application_completed: { icon: FileSignature, tone: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
  application_started: { icon: FileSignature, tone: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  video_watched: { icon: PlayCircle, tone: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  contact_tap: { icon: Hand, tone: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  demo_opened: { icon: MonitorPlay, tone: "bg-primary/15 text-signal" },
  task_overdue: { icon: AlarmClock, tone: "bg-destructive/15 text-destructive" },
  task_today: { icon: CalendarClock, tone: "bg-primary/15 text-signal" },
  no_next_step: { icon: CircleDashed, tone: "bg-muted text-muted-foreground" },
};

const GROUPS: { key: TodayGroup | "all"; label: string }[] = [
  { key: "all", label: "All" },
  { key: "callbacks", label: "Call backs" },
  { key: "replies", label: "Replies" },
  { key: "hot", label: "Hot" },
  { key: "tasks", label: "Tasks" },
  { key: "no_next_step", label: "No next step" },
];

function groupOf(kind: TodayReasonKind): TodayGroup {
  if (kind === "callback") return "callbacks";
  if (kind === "reply") return "replies";
  if (kind === "task_overdue" || kind === "task_today") return "tasks";
  if (kind === "no_next_step") return "no_next_step";
  return "hot";
}

/** The panel tab that explains why someone is on the list. */
function tabFor(i: TodayItem): PanelTab {
  if (i.top === "reply") return "activity";
  if (i.top === "task_overdue" || i.top === "task_today" || i.top === "no_next_step") return "tasks";
  return "engagement";
}

const OUTCOMES: { value: TodayOutcome; label: string; hint?: string }[] = [
  { value: "talked", label: "Talked to them" },
  { value: "no_answer", label: "No answer", hint: "try again in 2 business days" },
  { value: "voicemail", label: "Left a voicemail", hint: "try again in 2 business days" },
  { value: "emailed", label: "Emailed them", hint: "follow up in 3 business days" },
  { value: "booked", label: "Meeting booked", hint: "stops their campaign emails" },
  { value: "not_interested", label: "Not interested", hint: "stops their campaign emails" },
  { value: "done", label: "Done for now" },
];

function Row({ i, canWrite, onOpen, onOutcome, pending }: {
  i: TodayItem; canWrite: boolean; onOpen: (tab?: PanelTab) => void;
  onOutcome: (outcome: TodayOutcome, days?: number) => void; pending: boolean;
}) {
  const { icon: Icon, tone } = REASON[i.top];
  return (
    <li className="flex flex-col gap-3 rounded-lg border bg-card p-3 text-sm shadow-xs sm:flex-row sm:items-start">
      <div className="flex min-w-0 flex-1 gap-3">
        <span className={cn("mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full", tone)} aria-hidden>
          <Icon className="size-4" />
        </span>
        <div className="grid min-w-0 flex-1 gap-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <button type="button" onClick={() => onOpen()} className="truncate text-left font-medium hover:underline">{i.name}</button>
            <span className="truncate text-xs text-muted-foreground">
              {[i.company_name, i.state, i.owner && `Assigned to ${i.owner}`].filter(Boolean).join(" · ")}
            </span>
            {i.stage && (
              <span className="inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[11px]">
                <span className="size-1.5 rounded-full" style={{ background: i.stage.color }} aria-hidden />{i.stage.name}
              </span>
            )}
          </div>
          <ul className="grid gap-0.5">
            {i.reasons.map((r, n) => (
              <li key={n} className={cn("flex min-w-0 items-baseline gap-1.5 text-xs", n === 0 ? "text-foreground" : "text-muted-foreground")}>
                <span className="shrink-0">{r.label}</span>
                {r.detail && r.detail !== r.label && <span className="truncate text-muted-foreground">“{r.detail}”</span>}
                {r.at && (
                  <span className="shrink-0 text-muted-foreground" title={dateTime(r.at)}>
                    · {r.kind === "task_today" || r.kind === "task_overdue" ? `due ${dateTime(r.at)}` : relTime(r.at)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
        {i.phone && (
          <a href={`tel:${i.phone.replace(/[^\d+]/g, "")}`} className={buttonVariants({ size: "sm", variant: i.top === "callback" ? "default" : "outline" })}>
            <Phone /> {i.phone}
          </a>
        )}
        {i.conversation_id ? (
          <Link href={`/inbox?c=${i.conversation_id}`} className={buttonVariants({ size: "sm", variant: i.top === "reply" ? "default" : "outline" })}>
            <MessageSquareReply /> Reply
          </Link>
        ) : (
          <a href={`mailto:${i.email}`} className={buttonVariants({ size: "sm", variant: "outline" })} title={i.email}>
            <Mail /> Email
          </a>
        )}
        {canWrite && (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="outline" disabled={pending} />}>
                <CheckCircle2 /> Log <ChevronDown className="size-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                {OUTCOMES.map((o) => (
                  <DropdownMenuItem key={o.value} onClick={() => onOutcome(o.value)} className="flex-col items-start gap-0">
                    <span>{o.label}</span>
                    {o.hint && <span className="text-xs text-muted-foreground">{o.hint}</span>}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => onOpen("notes")}>Add a note…</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={pending} aria-label="Snooze" />}>
                <Clock /> Snooze
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => onOutcome("snooze", 1)}>Until tomorrow</DropdownMenuItem>
                <DropdownMenuItem onClick={() => onOutcome("snooze", 3)}>For 3 days</DropdownMenuItem>
                <DropdownMenuItem onClick={() => onOutcome("snooze", 7)}>For a week</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </div>
    </li>
  );
}

export default function TodayPage() {
  const qc = useQueryClient();
  const canWrite = useCanWrite();
  const [group, setGroup] = React.useState<TodayGroup | "all">("all");
  const [mine, setMine] = React.useState(false);
  const [panel, setPanel] = React.useState<{ id: string; tab: PanelTab } | null>(null);
  // computed when opened (and when you come back to the tab); no background polling, so the database can sleep
  const list = useQuery({ queryKey: ["today", mine], queryFn: () => api<TodayList>("/api/today", { query: { mine } }) });
  const stages = useQuery({ queryKey: ["opportunity-stages"], queryFn: () => api<Stage[]>("/api/opportunities/stages") });
  const outcome = useMutation({
    mutationFn: ({ i, value, days }: { i: TodayItem; value: TodayOutcome; days?: number }) =>
      api<{ summary: string; next_task_due: string | null }>(`/api/today/${i.contact_id}/outcome`, { body: { outcome: value, days } }),
    onSuccess: (r, { i }) => {
      toast.success(`${i.name}: ${r.summary}`, { description: r.next_task_due ? `Next follow-up ${dateTime(r.next_task_due)}` : undefined });
      qc.invalidateQueries({ queryKey: ["today"] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const items = (list.data?.items ?? []).filter((i) => group === "all" || groupOf(i.top) === group);
  const counts = list.data?.counts ?? {};
  const total = list.data?.items.length ?? 0;
  return (
    <>
      <PageHeader
        title="Today"
        description="Everyone to follow up with now, most urgent first: call-back requests, replies waiting on you, hot website visits, tasks due today and open deals with no next step."
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Show" className="flex flex-wrap gap-1">
          {GROUPS.map((g) => {
            const n = g.key === "all" ? total : counts[g.key] ?? 0;
            return (
              <button key={g.key} type="button" role="tab" aria-selected={group === g.key} onClick={() => setGroup(g.key)}
                className={cn("rounded-full border px-2.5 py-1 text-xs transition-colors",
                  group === g.key ? "border-foreground/40 bg-foreground/[0.06] font-medium" : "text-muted-foreground hover:text-foreground")}>
                {g.label} <span className="tabular-nums">{n}</span>
              </button>
            );
          })}
        </div>
        <label className="ml-auto flex items-center gap-2 text-sm text-muted-foreground">
          <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={mine} onChange={(e) => setMine(e.target.checked)} />
          Only mine and unassigned
        </label>
      </div>

      {list.isError ? (
        <ErrorState error={list.error} onRetry={() => list.refetch()} />
      ) : list.isPending ? (
        <div className="grid gap-2">{Array.from({ length: 5 }).map((_, n) => <Skeleton key={n} className="h-20 rounded-lg" />)}</div>
      ) : items.length === 0 ? (
        <EmptyState icon={CheckCircle2} title={total ? "Nothing here" : "You’re all caught up"}
          description={total ? "Try another filter." : "New call-back requests, replies and hot visits show up here (and in your email) as they happen."} />
      ) : (
        <ul className="grid gap-2">
          {items.map((i) => (
            <Row key={i.contact_id} i={i} canWrite={canWrite} pending={outcome.isPending && outcome.variables?.i.contact_id === i.contact_id}
              onOpen={(tab) => setPanel({ id: i.contact_id, tab: tab ?? tabFor(i) })}
              onOutcome={(value, days) => outcome.mutate({ i, value, days })} />
          ))}
        </ul>
      )}

      <OpportunityWindow
        contactId={panel?.id ?? null}
        tab={panel?.tab ?? "engagement"}
        stages={stages.data ?? []}
        canWrite={canWrite}
        onTab={(t) => panel && setPanel({ ...panel, tab: t })}
        onClose={() => { setPanel(null); qc.invalidateQueries({ queryKey: ["today"] }); }}
      />
    </>
  );
}
