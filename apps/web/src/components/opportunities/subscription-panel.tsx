"use client";

import * as React from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { Building2, CircleAlert, CircleCheck, CircleX, CreditCard, ExternalLink, Mail, Phone, RefreshCw, Trash2, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConfirmDialog, ErrorState } from "@/components/common";
import { api, errorMessage } from "@/lib/api";
import { dateTime, fullName, shortDate } from "@/lib/format";
import type { SubscriptionDetail, SubscriptionRow, SubscriptionStatus } from "@/lib/types";
import { ActivityTab } from "./activity-tab";
import { NotesTab } from "./notes-tab";
import { TasksTab } from "./tasks-tab";
import { DirtyContext } from "./shared";

export const SUB_TABS = ["overview", "tasks", "notes", "activity"] as const;
export type SubTab = (typeof SUB_TABS)[number];

export const SUB_STATUS: Record<SubscriptionStatus, { label: string; className: string }> = {
  active: { label: "Active", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
  trialing: { label: "Trial", className: "bg-sky-500/15 text-sky-700 dark:text-sky-400" },
  past_due: { label: "Past due", className: "bg-amber-500/15 text-amber-700 dark:text-amber-400" },
  paused: { label: "Paused", className: "bg-muted text-muted-foreground" },
  canceled: { label: "Canceled", className: "bg-zinc-500/15 text-zinc-500" },
};

export function SubStatusBadge({ status }: { status: SubscriptionStatus }) {
  const s = SUB_STATUS[status];
  return <span className={cn("whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium", s.className)}>{s.label}</span>;
}

/** "$299.00" in the subscription's currency. */
export function subMoney(cents: number | null | undefined, currency = "usd") {
  if (cents === null || cents === undefined) return "—";
  try {
    return (cents / 100).toLocaleString(undefined, { style: "currency", currency: currency.toUpperCase() });
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

const PER: Record<string, string> = { day: "/day", week: "/wk", month: "/mo", year: "/yr", one_time: " once" };

export function priceLabel(r: Pick<SubscriptionRow, "amount_cents" | "currency" | "interval">) {
  if (r.amount_cents === null) return "—";
  return `${subMoney(r.amount_cents, r.currency)}${PER[r.interval ?? ""] ?? ""}`;
}

const EVENT_LABEL: Record<string, [string, LucideIcon, string]> = {
  "subscription.created": ["Subscribed", CreditCard, "text-signal"],
  "subscription.updated": ["Subscription updated", RefreshCw, "text-muted-foreground"],
  "subscription.canceled": ["Canceled", CircleX, "text-muted-foreground"],
  "payment.succeeded": ["Payment received", CircleCheck, "text-emerald-600"],
  "payment.failed": ["Payment failed", CircleAlert, "text-destructive"],
};

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

function Overview({ d }: { d: SubscriptionDetail }) {
  const renewLabel = d.status === "canceled" ? "Ended" : d.cancel_at_period_end ? "Ends" : "Renews";
  return (
    <div className="grid gap-6">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 rounded-xl border p-4 sm:grid-cols-3">
        <Fact label="Plan">{d.plan_name || "—"}</Fact>
        <Fact label="Price"><span className="tabular-nums">{priceLabel(d)}</span></Fact>
        <Fact label="Status"><SubStatusBadge status={d.status} /></Fact>
        <Fact label="Started">{shortDate(d.started_at) || "—"}</Fact>
        <Fact label={renewLabel}>{d.status === "canceled" ? shortDate(d.canceled_at) || "—" : shortDate(d.current_period_end) || "—"}</Fact>
        <Fact label="Paid to date"><span className="tabular-nums">{subMoney(d.paid_total_cents, d.currency)}</span></Fact>
        <Fact label="Last payment">{d.last_payment_at ? <span className="tabular-nums">{subMoney(d.last_payment_cents, d.currency)} · {shortDate(d.last_payment_at)}</span> : "—"}</Fact>
        <Fact label="Payment provider"><span className="capitalize">{d.provider}</span></Fact>
        <Fact label="Provider ids"><span className="break-all font-mono text-xs">{d.external_id}{d.customer_ref ? ` · ${d.customer_ref}` : ""}</span></Fact>
      </dl>
      {d.cancel_at_period_end && d.status !== "canceled" && (
        <p className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
          Set to cancel at the end of the current period ({shortDate(d.current_period_end)}).
        </p>
      )}
      <section className="grid gap-2">
        <h3 className="text-sm font-semibold">Payment history</h3>
        {d.events.length === 0 ? <p className="text-sm text-muted-foreground">Nothing received yet.</p> : (
          <ol className="grid rounded-xl border">
            {d.events.map((e) => {
              const [label, Icon, color] = EVENT_LABEL[e.type] ?? [e.type, RefreshCw, "text-muted-foreground"];
              return (
                <li key={e.id} className="flex items-center gap-3 border-b px-3 py-2.5 text-sm last:border-b-0">
                  <Icon className={cn("size-4 shrink-0", color)} aria-hidden />
                  <span className="min-w-0 flex-1">
                    {label}{e.amount_cents !== null && <span className="tabular-nums"> · {subMoney(e.amount_cents, d.currency)}</span>}
                    {e.failure_reason && <span className="text-muted-foreground"> · {e.failure_reason.replaceAll("_", " ")}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">{dateTime(e.occurred_at)}</span>
                </li>
              );
            })}
          </ol>
        )}
      </section>
      {d.other_subscriptions.length > 0 && (
        <section className="grid gap-2">
          <h3 className="text-sm font-semibold">Other subscriptions for this customer</h3>
          <ul className="grid gap-1 text-sm">
            {d.other_subscriptions.map((o) => (
              <li key={o.id}>
                <Link href={`/opportunities/subscriptions?open=${o.id}`} className="inline-flex items-center gap-2 hover:underline">
                  {o.plan_name || "Subscription"} <SubStatusBadge status={o.status} /> <span className="text-xs text-muted-foreground">{shortDate(o.started_at)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

export function SubscriptionPanel({ id, tab, canWrite, isAdmin, onTab, onClose }: {
  id: string | null;
  tab: SubTab;
  canWrite: boolean;
  isAdmin: boolean;
  onTab: (t: SubTab) => void;
  onClose: () => void;
}) {
  const dirty = React.useRef(new Set<string>());
  const [confirmClose, setConfirmClose] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const qc = useQueryClient();
  const dirtyCtx = React.useMemo(() => ({
    set: (key: string, d: boolean) => {
      if (d) dirty.current.add(key);
      else dirty.current.delete(key);
    },
  }), []);
  const requestClose = () => {
    if (dirty.current.size) setConfirmClose(true);
    else onClose();
  };
  const detail = useQuery({
    queryKey: ["subscription", id],
    queryFn: () => api<SubscriptionDetail>(`/api/subscriptions/${id}`),
    enabled: !!id,
  });
  const remove = useMutation({
    mutationFn: () => api(`/api/subscriptions/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.success("Subscription removed", { description: "The customer and their history are kept." });
      setRemoving(false);
      qc.invalidateQueries({ queryKey: ["subscriptions"] });
      onClose();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const d = detail.data;
  return (
    <SheetPrimitive.Root open={!!id} onOpenChange={(o) => { if (!o) requestClose(); }}>
      <SheetPrimitive.Portal>
        <SheetPrimitive.Backdrop className="fixed inset-0 z-50 bg-black/40 transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <SheetPrimitive.Popup
          aria-label={d ? `Subscription: ${fullName(d)}` : "Subscription"}
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex w-full flex-col bg-popover text-popover-foreground shadow-2xl outline-none sm:border-l",
            "sm:w-[60vw] sm:max-w-[1000px] sm:min-w-[600px]",
            "transition-[transform,opacity] duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)]",
            "data-ending-style:translate-x-8 data-ending-style:opacity-0 data-starting-style:translate-x-8 data-starting-style:opacity-0",
          )}
        >
          <DirtyContext.Provider value={dirtyCtx}>
            <header className="flex items-start gap-4 border-b px-5 py-4 sm:px-7 sm:py-5">
              <div className="min-w-0 flex-1">
                {d ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <SheetPrimitive.Title className="truncate text-xl font-semibold tracking-tight">{fullName(d)}</SheetPrimitive.Title>
                      <SubStatusBadge status={d.status} />
                      <span className="text-sm tabular-nums text-muted-foreground">{d.plan_name ? `${d.plan_name} · ` : ""}{priceLabel(d)}</span>
                    </div>
                    <SheetPrimitive.Description className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
                      {d.company_name && <span className="inline-flex items-center gap-1.5"><Building2 className="size-3.5" aria-hidden />{d.company_name}</span>}
                      <a href={`mailto:${d.email}`} className="inline-flex items-center gap-1.5 hover:text-foreground"><Mail className="size-3.5" aria-hidden />{d.email}</a>
                      {d.phone && <a href={`tel:${d.phone}`} className="inline-flex items-center gap-1.5 hover:text-foreground"><Phone className="size-3.5" aria-hidden />{d.phone}</a>}
                    </SheetPrimitive.Description>
                  </>
                ) : (
                  <div className="grid gap-2"><Skeleton className="h-7 w-64" /><Skeleton className="h-4 w-80" /></div>
                )}
              </div>
              {d && (
                <Link href={`/prospects/${d.contact_id}`} className="hidden items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground sm:inline-flex">
                  Customer record <ExternalLink className="size-3" aria-hidden />
                </Link>
              )}
              {d && isAdmin && (
                <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setRemoving(true)}>
                  <Trash2 /> <span className="hidden sm:inline">Remove</span>
                </Button>
              )}
              <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={requestClose}><X /></Button>
            </header>
            {detail.isError ? (
              <div className="p-6"><ErrorState error={detail.error} onRetry={() => detail.refetch()} /></div>
            ) : (
              <Tabs value={tab} onValueChange={(v) => onTab(v as SubTab)} className="flex min-h-0 flex-1 flex-col">
                <div className="border-b px-5 sm:px-7">
                  <TabsList variant="line" className="h-11 gap-4">
                    <TabsTrigger value="overview">Subscription</TabsTrigger>
                    <TabsTrigger value="tasks">Tasks</TabsTrigger>
                    <TabsTrigger value="notes">Notes</TabsTrigger>
                    <TabsTrigger value="activity">History</TabsTrigger>
                  </TabsList>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-7">
                  {!d ? (
                    <div className="grid gap-3"><Skeleton className="h-10" /><Skeleton className="h-40" /></div>
                  ) : (
                    <>
                      <TabsContent value="overview" className="animate-page-in"><Overview d={d} /></TabsContent>
                      <TabsContent value="tasks" className="animate-page-in"><TasksTab contactId={d.contact_id} canWrite={canWrite} /></TabsContent>
                      <TabsContent value="notes" className="animate-page-in"><NotesTab contactId={d.contact_id} canWrite={canWrite} /></TabsContent>
                      <TabsContent value="activity" className="animate-page-in"><ActivityTab contactId={d.contact_id} /></TabsContent>
                    </>
                  )}
                </div>
              </Tabs>
            )}
          </DirtyContext.Provider>
        </SheetPrimitive.Popup>
      </SheetPrimitive.Portal>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove this subscription?"
        description="Use this for test payments. Only the subscription record and its payment history are deleted. The customer, their tasks, notes and history stay. Nothing changes at the payment provider."
        confirmLabel="Remove"
        destructive
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
      <ConfirmDialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        title="Discard unsaved changes?"
        description="You have edits that haven’t been saved. Closing will lose them."
        confirmLabel="Discard and close"
        destructive
        onConfirm={() => {
          setConfirmClose(false);
          dirty.current.clear();
          onClose();
        }}
      />
    </SheetPrimitive.Root>
  );
}
