"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, ExternalLink, Plug, Search, Signature } from "lucide-react";
import { cn } from "cn";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState, ErrorState, PageHeader, Pagination } from "@/components/shared/page-parts";
import { useCanWrite, useIsAdmin } from "@/components/layout/app-shell";
import { CopyRow } from "@/components/settings/website-tracking-setup";
import { ContractStatusBadge } from "@/components/contracts/contract-status";
import { ContractWindow } from "@/components/contracts/contract-window";
import { SendContractDialog } from "@/components/contracts/send-contract-dialog";
import { api } from "@/lib/api";
import { dateTime, fullName, num, relTime, shortDate } from "@/lib/format";
import type { ContractConnection, ContractList } from "@/lib/types";

const PAGE_SIZE = 50;
const FILTERS = [
  ["open", "In progress"], ["sent", "Waiting"], ["completed", "Signed"], ["draft", "Drafts"], ["closed", "Declined / expired"], ["all", "All"],
] as const;

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-signal">{n}</span>
      <div className="min-w-0 flex-1 text-sm">{children}</div>
    </li>
  );
}

function Check({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5 text-sm">
      {ok ? <CheckCircle2 className="size-4 text-emerald-600" aria-hidden /> : <CircleAlert className="size-4 text-amber-600" aria-hidden />}
      {children}
    </span>
  );
}

/** Admins: what's connected, and the steps to connect TRACE.SIGN. */
function ConnectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const q = useQuery({
    queryKey: ["contracts", "connection"],
    queryFn: () => api<ContractConnection>("/api/contracts/connection"),
    enabled: open,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Connect TRACE.SIGN</DialogTitle>
          <DialogDescription>Two values link the CRM and TRACE.SIGN: a key so the CRM can send contracts, and a webhook so signing updates come back.</DialogDescription>
        </DialogHeader>
        {q.isError ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : q.isPending ? <Skeleton className="h-48" /> : (
          <div className="grid gap-4">
            <div className="grid gap-1.5 rounded-xl border p-4">
              <Check ok={q.data.api_key_set}>{q.data.api_key_set ? "API key set: the CRM can send contracts" : "No API key yet"}</Check>
              <Check ok={q.data.webhook_secret_set}>{q.data.webhook_secret_set ? "Webhook secret set" : "No webhook secret yet"}</Check>
              <Check ok={!!q.data.last_event_at}>
                {q.data.last_event_at ? `Last update from TRACE.SIGN ${relTime(q.data.last_event_at)} (${num(q.data.events)} in total)` : "No update received from TRACE.SIGN yet"}
              </Check>
            </div>
            <ol className="grid gap-3">
              <Step n={1}>
                In <a href={`${q.data.sign_url}/admin/settings`} target="_blank" rel="noopener noreferrer" className="font-medium underline">TRACE.SIGN → Settings → API &amp; webhooks</a>, create an API key. Put it on the API&apos;s Vercel project as <code>TRACE_SIGN_API_KEY</code>.
              </Step>
              <Step n={2}>
                On the same page, add a webhook with this address and all events:
                <div className="mt-2"><CopyRow label="Webhook URL" value={q.data.webhook_url} /></div>
              </Step>
              <Step n={3}>TRACE.SIGN shows the webhook&apos;s secret once (it starts with <code>whsec_</code>). Put it on the API&apos;s Vercel project as <code>TRACE_SIGN_WEBHOOK_SECRET</code>, then redeploy.</Step>
            </ol>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Contracts() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const canWrite = useCanWrite();
  const isAdmin = useIsAdmin();
  const [sending, setSending] = React.useState(false);
  const [connecting, setConnecting] = React.useState(false);

  const replace = React.useCallback((mutate: (p: URLSearchParams) => void) => {
    const next = new URLSearchParams(params.toString());
    mutate(next);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [params, pathname, router]);

  const status = params.get("status") || "open";
  const q = params.get("q") || "";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const openId = params.get("open");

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
    queryKey: ["contracts", "list", status, q, page],
    queryFn: ({ signal }) => api<ContractList>("/api/contracts", {
      query: { status: status === "all" ? undefined : status, q: q || undefined, page, page_size: PAGE_SIZE },
      signal,
    }),
    placeholderData: keepPreviousData,
  });
  const setOpen = (id: string | null) => replace((p) => { if (id) p.set("open", id); else p.delete("open"); });
  const s = list.data?.summary;

  return (
    <>
      <PageHeader
        title="Contracts"
        description="Contracts sent for signature through TRACE.SIGN. Every view, signature and decline shows up here and on the prospect."
        actions={
          <div className="flex flex-wrap gap-2">
            {isAdmin && <Button variant="outline" onClick={() => setConnecting(true)}><Plug /> Connect TRACE.SIGN</Button>}
            <a href={`${list.data?.sign_url ?? "https://sign.trace-studio.tech"}/admin/templates`} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: "outline" }))}>
              Templates <ExternalLink />
            </a>
            {canWrite && <Button onClick={() => setSending(true)}><Signature /> Send contract</Button>}
          </div>
        }
      />
      {list.data && !list.data.configured && (
        <p className="mb-4 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
          <span>TRACE.SIGN isn&apos;t connected yet, so contracts can&apos;t be sent from here. {isAdmin ? "Use Connect TRACE.SIGN above." : "Ask an administrator to connect it."}</span>
        </p>
      )}
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {s ? (
          <>
            <Stat label="Waiting for signature" value={num(s.waiting)} hint="Sent, not everyone has signed" />
            <Stat label="Signed" value={num(s.signed_30d)} hint="Last 30 days" />
            <Stat label="Drafts" value={num(s.drafts)} hint="Not sent yet" />
            <Stat label="Declined or expired" value={num(s.closed_30d)} hint="Last 30 days; worth a call" />
          </>
        ) : [0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[74px]" />)}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Status" className="inline-flex flex-wrap rounded-lg border p-0.5">
          {FILTERS.map(([v, label]) => (
            <button key={v} type="button" role="tab" aria-selected={status === v}
              onClick={() => replace((p) => { if (v === "open") p.delete("status"); else p.set("status", v); p.delete("page"); })}
              className={cn("rounded-md px-2.5 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground",
                status === v && "bg-muted font-medium text-foreground")}>
              {label}
            </button>
          ))}
        </div>
        <div className="relative min-w-56 flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-8"
            placeholder="Search contract, prospect, business, email…" aria-label="Search contracts" />
        </div>
      </div>
      {list.isError ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : list.isPending ? (
        <div className="grid gap-2">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-11" />)}</div>
      ) : list.data.items.length === 0 ? (
        <EmptyState icon={Signature}
          title={q || status !== "open" ? "No contracts match" : "No contracts in progress"}
          description={q || status !== "open" ? "Try a different search or status." : "Send one with Send contract, or from an opportunity's Contracts tab."} />
      ) : (
        <>
          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Contract</TableHead>
                  <TableHead>Prospect</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden md:table-cell">Signed</TableHead>
                  <TableHead className="hidden lg:table-cell">Sent</TableHead>
                  <TableHead className="hidden lg:table-cell">Last update</TableHead>
                  <TableHead className="hidden xl:table-cell">Sent by</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className={list.isPlaceholderData ? "opacity-60" : undefined}>
                {list.data.items.map((r) => (
                  <TableRow key={r.id} data-state={r.id === openId ? "selected" : undefined} className="cursor-pointer" onClick={() => setOpen(r.id)}>
                    <TableCell className="max-w-72">
                      <button type="button" className="block max-w-full truncate text-left font-medium outline-none hover:underline focus-visible:underline"
                        onClick={(e) => { e.stopPropagation(); setOpen(r.id); }}>
                        {r.title}
                      </button>
                      <div className="truncate text-xs text-muted-foreground">{r.template_name || "Uploaded PDF"}</div>
                    </TableCell>
                    <TableCell className="max-w-56">
                      <div className="truncate">{fullName(r)}</div>
                      <div className="truncate text-xs text-muted-foreground">{r.company_name || r.email}</div>
                    </TableCell>
                    <TableCell><ContractStatusBadge status={r.status} /></TableCell>
                    <TableCell className="hidden tabular-nums md:table-cell">{r.recipient_count ? `${r.signed_count} / ${r.recipient_count}` : "—"}</TableCell>
                    <TableCell className="hidden text-muted-foreground lg:table-cell" title={dateTime(r.sent_at)}>{shortDate(r.sent_at) || "—"}</TableCell>
                    <TableCell className="hidden text-muted-foreground lg:table-cell" title={dateTime(r.last_event_at ?? r.created_at)}>{relTime(r.last_event_at ?? r.created_at)}</TableCell>
                    <TableCell className="hidden text-muted-foreground xl:table-cell">{r.sent_by?.name || "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={list.data.total}
            onPage={(p) => replace((x) => (p > 1 ? x.set("page", String(p)) : x.delete("page")))} />
        </>
      )}
      <SendContractDialog open={sending} onOpenChange={setSending} onSent={(c) => { if (c.status === "sent") setOpen(c.id); }} />
      <ContractWindow id={openId} canWrite={canWrite} isAdmin={isAdmin} onClose={() => setOpen(null)} />
      {isAdmin && <ConnectDialog open={connecting} onOpenChange={setConnecting} />}
    </>
  );
}

export default function ContractsPage() {
  return (
    <React.Suspense fallback={<Skeleton className="h-96" />}>
      <Contracts />
    </React.Suspense>
  );
}
