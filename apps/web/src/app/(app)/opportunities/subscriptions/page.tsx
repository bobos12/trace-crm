"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, CheckCircle2, CircleAlert, CreditCard, Eye, EyeOff, Plug, Search } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState, ErrorState, PageHeader, Pagination } from "@/components/shared/page-parts";
import { useCanWrite, useIsAdmin } from "@/components/layout/app-shell";
import { CopyRow } from "@/components/settings/website-tracking-setup";
import { OpportunitySections } from "@/components/opportunities/section-tabs";
import { SUB_TABS, SubStatusBadge, SubscriptionWindow, priceLabel, subMoney, type SubTab } from "@/components/opportunities/subscription-window";
import { api } from "@/lib/api";
import { dateTime, fullName, num, relTime, shortDate } from "@/lib/format";
import type { SubscriptionConnection, SubscriptionList } from "@/lib/types";

const PAGE_SIZE = 50;
const FILTERS = [
  ["live", "Current"], ["active", "Active"], ["past_due", "Past due"], ["canceled", "Canceled"], ["all", "All"],
] as const;
type Sort = { key: string; order: "asc" | "desc" };

function SortHead({ label, k, sort, onSort, className }: { label: string; k: string; sort: Sort; onSort: (s: Sort) => void; className?: string }) {
  const active = sort.key === k;
  return (
    <TableHead className={className} aria-sort={active ? (sort.order === "asc" ? "ascending" : "descending") : undefined}>
      <button type="button" className="inline-flex items-center gap-1 hover:text-foreground"
        onClick={() => onSort({ key: k, order: active && sort.order === "desc" ? "asc" : active ? "desc" : k === "name" ? "asc" : "desc" })}>
        {label}
        {active && (sort.order === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </button>
    </TableHead>
  );
}

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

/** Admins: the two values the website's developer needs, and whether events are arriving. */
function ConnectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [reveal, setReveal] = React.useState(false);
  const q = useQuery({
    queryKey: ["subscriptions", "connection"],
    queryFn: () => api<SubscriptionConnection>("/api/subscriptions/connection"),
    enabled: open,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Connect the website</DialogTitle>
          <DialogDescription>
            Give these to the website&apos;s developer. When someone pays, the website sends the event here and the customer
            appears in this tab. The full spec is in <code>docs/04-website-subscriptions-webhook.md</code>.
          </DialogDescription>
        </DialogHeader>
        {q.isError ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : q.isPending ? <Skeleton className="h-40" /> : (
          <div className="grid gap-4">
            <CopyRow label="SUBSCRIPTION_WEBHOOK_URL" value={q.data.endpoint} hint="The website POSTs one JSON event per payment event to this address." />
            {!q.data.configured ? (
              <p className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
                <span>Not receiving yet: set <code>SUBSCRIPTION_WEBHOOK_SECRET</code> (a random value, at least 32 characters) on the API&apos;s Vercel project and the same value on the website&apos;s, then redeploy both. Until then the address answers 503.</span>
              </p>
            ) : q.data.secret ? (
              <div className="grid gap-1">
                <CopyRow label="SUBSCRIPTION_WEBHOOK_SECRET" value={q.data.secret}
                  shown={reveal ? q.data.secret : "•".repeat(Math.min(q.data.secret.length, 48))}
                  hint="Sent as Authorization: Bearer <secret>. Keep it server-side only." />
                <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => setReveal((r) => !r)}>
                  {reveal ? <EyeOff /> : <Eye />}{reveal ? "Hide" : "Show"} secret
                </Button>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">The secret is set. Only administrators can see it.</p>
            )}
            <span className="flex items-center gap-1.5 text-sm font-medium">
              {q.data.last_received_at ? <CheckCircle2 className="size-4 text-emerald-600" aria-hidden /> : <CircleAlert className="size-4 text-muted-foreground" aria-hidden />}
              {q.data.last_received_at ? `Last event received ${relTime(q.data.last_received_at)} (${num(q.data.events)} in total)` : "No event received yet"}
            </span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Subscriptions() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const canWrite = useCanWrite();
  const isAdmin = useIsAdmin();
  const [connecting, setConnecting] = React.useState(false);

  const replace = React.useCallback((mutate: (p: URLSearchParams) => void) => {
    const next = new URLSearchParams(params.toString());
    mutate(next);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [params, pathname, router]);

  const status = params.get("status") || "live";
  const q = params.get("q") || "";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const sort: Sort = { key: params.get("sort") || "started", order: params.get("order") === "asc" ? "asc" : "desc" };
  const openId = params.get("open");
  const tabParam = params.get("tab");
  const tab: SubTab = SUB_TABS.includes(tabParam as SubTab) ? (tabParam as SubTab) : "overview";

  const [search, setSearch] = React.useState(q);
  const [seenQ, setSeenQ] = React.useState(q);
  if (q !== seenQ) {
    setSeenQ(q);
    setSearch(q);
  }
  React.useEffect(() => {
    const t = setTimeout(() => {
      if (search.trim() !== q) replace((p) => { if (search.trim()) p.set("q", search.trim()); else p.delete("q"); p.delete("page"); });
    }, 250);
    return () => clearTimeout(t);
  }, [search, q, replace]);

  const list = useQuery({
    queryKey: ["subscriptions", "list", status, q, sort, page],
    queryFn: ({ signal }) => api<SubscriptionList>("/api/subscriptions", {
      query: { status: status === "all" ? undefined : status, q: q || undefined, sort: sort.key, order: sort.order, page, page_size: PAGE_SIZE },
      signal,
    }),
    placeholderData: keepPreviousData,
  });
  const setPanel = (id: string | null, t?: SubTab) => replace((p) => {
    if (id) {
      p.set("open", id);
      p.set("tab", t ?? "overview");
    } else {
      p.delete("open");
      p.delete("tab");
    }
  });
  const s = list.data?.summary;

  return (
    <>
      <OpportunitySections />
      <PageHeader
        title="Website subscriptions"
        description="Customers who paid on trace-studio.tech. They arrive here on their own and stay separate from the sales pipeline."
        actions={isAdmin ? <Button variant="outline" onClick={() => setConnecting(true)}><Plug /> Connect website</Button> : undefined}
      />
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {s ? (
          <>
            <Stat label="Active subscribers" value={num(s.counts.active + s.counts.trialing)} hint={s.counts.trialing ? `${num(s.counts.trialing)} on trial` : undefined} />
            <Stat label="Monthly recurring revenue" value={subMoney(s.mrr_cents)} hint="Active and past-due subscriptions" />
            <Stat label="Past due" value={num(s.counts.past_due)} hint="Payment failed; worth a call" />
            <Stat label="Last 30 days" value={`+${num(s.new_30d)} / −${num(s.canceled_30d)}`} hint="New / canceled" />
          </>
        ) : [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[74px]" />)}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Status" className="inline-flex flex-wrap rounded-lg border p-0.5">
          {FILTERS.map(([v, label]) => (
            <button key={v} type="button" role="tab" aria-selected={status === v}
              onClick={() => replace((p) => { if (v === "live") p.delete("status"); else p.set("status", v); p.delete("page"); })}
              className={cn("rounded-md px-2.5 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground",
                status === v && "bg-muted font-medium text-foreground")}>
              {label}
            </button>
          ))}
        </div>
        <div className="relative min-w-56 flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-8"
            placeholder="Search name, business, email, plan…" aria-label="Search subscriptions" />
        </div>
      </div>
      {list.isError ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : list.isPending ? (
        <div className="grid gap-2">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-11" />)}</div>
      ) : list.data.items.length === 0 ? (
        <EmptyState icon={CreditCard}
          title={q || status !== "live" ? "No subscriptions match" : "No subscribers yet"}
          description={q || status !== "live" ? "Try a different search or status." : "When someone pays on the website they appear here automatically."} />
      ) : (
        <>
          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortHead label="Customer" k="name" sort={sort} onSort={(x) => replace((p) => { p.set("sort", x.key); p.set("order", x.order); p.delete("page"); })} />
                  <TableHead className="hidden md:table-cell">Plan</TableHead>
                  <SortHead label="Price" k="amount" sort={sort} onSort={(x) => replace((p) => { p.set("sort", x.key); p.set("order", x.order); p.delete("page"); })} />
                  <SortHead label="Status" k="status" sort={sort} onSort={(x) => replace((p) => { p.set("sort", x.key); p.set("order", x.order); p.delete("page"); })} />
                  <SortHead label="Started" k="started" sort={sort} onSort={(x) => replace((p) => { p.set("sort", x.key); p.set("order", x.order); p.delete("page"); })} className="hidden lg:table-cell" />
                  <SortHead label="Renews / ends" k="renews" sort={sort} onSort={(x) => replace((p) => { p.set("sort", x.key); p.set("order", x.order); p.delete("page"); })} className="hidden lg:table-cell" />
                  <SortHead label="Last payment" k="last_payment" sort={sort} onSort={(x) => replace((p) => { p.set("sort", x.key); p.set("order", x.order); p.delete("page"); })} className="hidden xl:table-cell" />
                </TableRow>
              </TableHeader>
              <TableBody className={list.isPlaceholderData ? "opacity-60" : undefined}>
                {list.data.items.map((r) => (
                  <TableRow key={r.id} data-state={r.id === openId ? "selected" : undefined} className="cursor-pointer" onClick={() => setPanel(r.id)}>
                    <TableCell className="max-w-72">
                      <button type="button" className="block max-w-full truncate text-left font-medium outline-none hover:underline focus-visible:underline"
                        onClick={(e) => { e.stopPropagation(); setPanel(r.id); }}>
                        {fullName(r)}
                      </button>
                      <div className="truncate text-xs text-muted-foreground">{r.company_name || r.email}</div>
                    </TableCell>
                    <TableCell className="hidden max-w-48 truncate md:table-cell">{r.plan_name || "—"}</TableCell>
                    <TableCell className="whitespace-nowrap tabular-nums">{priceLabel(r)}</TableCell>
                    <TableCell>
                      <span className="inline-flex items-center gap-1.5">
                        <SubStatusBadge status={r.status} />
                        {r.cancel_at_period_end && r.status !== "canceled" && <span className="text-xs text-muted-foreground">ending</span>}
                      </span>
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground lg:table-cell" title={dateTime(r.started_at)}>{shortDate(r.started_at) || "—"}</TableCell>
                    <TableCell className="hidden text-muted-foreground lg:table-cell">
                      {r.status === "canceled" ? shortDate(r.canceled_at) || "—" : shortDate(r.current_period_end) || "—"}
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground xl:table-cell" title={dateTime(r.last_payment_at)}>
                      {r.last_payment_at ? `${subMoney(r.last_payment_cents, r.currency)} · ${relTime(r.last_payment_at)}` : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={list.data.total}
            onPage={(p) => replace((x) => (p > 1 ? x.set("page", String(p)) : x.delete("page")))} />
        </>
      )}
      <SubscriptionWindow id={openId} tab={tab} canWrite={canWrite} isAdmin={isAdmin} onTab={(t) => setPanel(openId, t)} onClose={() => setPanel(null)} />
      {isAdmin && <ConnectDialog open={connecting} onOpenChange={setConnecting} />}
    </>
  );
}

export default function SubscriptionsPage() {
  return (
    <React.Suspense fallback={<Skeleton className="h-96" />}>
      <Subscriptions />
    </React.Suspense>
  );
}
