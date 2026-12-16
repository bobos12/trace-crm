"use client";

import * as React from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Dialog as WindowPrimitive } from "@base-ui/react/dialog";
import {
  Ban, Building2, CircleAlert, CircleCheck, CircleX, Clock, Download, ExternalLink, Eye, FileCheck2, FilePen, Mail,
  RefreshCw, Send, Trash2, X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "cn";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmDialog, ErrorState, Spinner } from "@/components/shared/page-parts";
import { WINDOW_BACKDROP, WINDOW_POPUP } from "@/components/opportunities/opportunity-helpers";
import { api, download, errorMessage } from "@/lib/api";
import { dateTime, fullName, shortDate } from "@/lib/format";
import type { ContractDetail } from "@/lib/types";
import { ContractStatusBadge, SignerList } from "./contract-status";

const EVENT: Record<string, [string, LucideIcon, string]> = {
  "document.sent": ["Sent for signature", Send, "text-signal"],
  "recipient.viewed": ["Opened", Eye, "text-sky-600 dark:text-sky-400"],
  "recipient.signed": ["Signed", CircleCheck, "text-emerald-600 dark:text-emerald-400"],
  "recipient.declined": ["Declined", CircleX, "text-destructive"],
  "document.completed": ["Signed by everyone, sealed and emailed to all parties", FileCheck2, "text-emerald-600 dark:text-emerald-400"],
  "document.declined": ["Contract declined", CircleX, "text-destructive"],
  "document.expired": ["Expired before everyone signed", Clock, "text-muted-foreground"],
  "document.voided": ["Canceled", Ban, "text-muted-foreground"],
};

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

export function ContractWindow({ id, canWrite, isAdmin, onClose }: {
  id: string | null;
  canWrite: boolean;
  isAdmin: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [voiding, setVoiding] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const detail = useQuery({
    queryKey: ["contracts", "detail", id],
    queryFn: () => api<ContractDetail>(`/api/contracts/${id}`),
    enabled: !!id,
  });
  const d = detail.data;
  const changed = (c: ContractDetail) => {
    qc.setQueryData(["contracts", "detail", id], c);
    qc.invalidateQueries({ queryKey: ["contracts"] });
    qc.invalidateQueries({ queryKey: ["activity", c.contact_id] });
  };
  const refresh = useMutation({
    mutationFn: () => api<ContractDetail>(`/api/contracts/${id}/refresh`, { method: "POST" }),
    onSuccess: (c) => { changed(c); toast.success("Up to date with TRACE.SIGN"); },
    onError: (e) => toast.error("Couldn’t refresh", { description: errorMessage(e) }),
  });
  const cancel = useMutation({
    mutationFn: () => api<ContractDetail>(`/api/contracts/${id}/void`, { body: {} }),
    onSuccess: (c) => { changed(c); setVoiding(false); toast.success("Contract canceled", { description: "The signing links no longer work." }); },
    onError: (e) => toast.error("Couldn’t cancel", { description: errorMessage(e) }),
  });
  const remove = useMutation({
    mutationFn: () => api(`/api/contracts/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setRemoving(false);
      qc.invalidateQueries({ queryKey: ["contracts"] });
      toast.success("Removed from the CRM", { description: "TRACE.SIGN keeps its copy." });
      onClose();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const get = (which: "completed" | "audit" | "original") =>
    download(`/api/contracts/${id}/pdf`, { which }, `${d?.title ?? "contract"}.pdf`).catch((e) => toast.error("Download failed", { description: errorMessage(e) }));
  const open = d && (d.status === "draft" || d.status === "sent");

  return (
    <WindowPrimitive.Root open={!!id} onOpenChange={(o) => { if (!o) onClose(); }}>
      <WindowPrimitive.Portal>
        <WindowPrimitive.Backdrop className={WINDOW_BACKDROP} />
        <WindowPrimitive.Popup aria-label={d ? `Contract: ${d.title}` : "Contract"} className={WINDOW_POPUP}>
          <header className="flex items-start gap-4 border-b px-5 py-4 sm:px-7 sm:py-5">
            <div className="min-w-0 flex-1">
              {d ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <WindowPrimitive.Title className="truncate text-xl font-semibold tracking-tight">{d.title}</WindowPrimitive.Title>
                    <ContractStatusBadge status={d.status} />
                    {d.recipient_count > 0 && <span className="text-sm tabular-nums text-muted-foreground">{d.signed_count} of {d.recipient_count} signed</span>}
                  </div>
                  <WindowPrimitive.Description className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
                    <Link href={`/opportunities?open=${d.contact_id}`} className="font-medium text-foreground hover:underline">{fullName(d)}</Link>
                    {d.company_name && <span className="inline-flex items-center gap-1.5"><Building2 className="size-3.5" aria-hidden />{d.company_name}</span>}
                    {d.email && <a href={`mailto:${d.email}`} className="inline-flex items-center gap-1.5 hover:text-foreground"><Mail className="size-3.5" aria-hidden />{d.email}</a>}
                  </WindowPrimitive.Description>
                </>
              ) : (
                <div className="grid gap-2"><Skeleton className="h-7 w-64" /><Skeleton className="h-4 w-80" /></div>
              )}
            </div>
            {d && isAdmin && (
              <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setRemoving(true)}>
                <Trash2 /> <span className="hidden sm:inline">Remove</span>
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}><X /></Button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-7">
            {detail.isError ? <ErrorState error={detail.error} onRetry={() => detail.refetch()} /> : !d ? (
              <div className="grid gap-3"><Skeleton className="h-10" /><Skeleton className="h-40" /></div>
            ) : (
              <div className="mx-auto grid max-w-3xl gap-6 animate-page-in">
                <div className="flex flex-wrap gap-2">
                  {d.status === "completed" && (
                    <>
                      <Button onClick={() => get("completed")}><Download /> Signed PDF</Button>
                      <Button variant="outline" onClick={() => get("audit")}><Download /> Audit trail</Button>
                    </>
                  )}
                  {d.links.edit_in_sign && canWrite && (
                    <a href={d.links.edit_in_sign} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants())}>
                      <FilePen /> Place fields and send in TRACE.SIGN
                    </a>
                  )}
                  <Button variant="outline" onClick={() => get("original")}><Download /> Original</Button>
                  <a href={d.links.open_in_sign} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: "outline" }))}>
                    Open in TRACE.SIGN <ExternalLink />
                  </a>
                  <Button variant="ghost" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
                    {refresh.isPending ? <Spinner /> : <RefreshCw />} Refresh
                  </Button>
                  {open && canWrite && (
                    <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setVoiding(true)}><Ban /> Cancel contract</Button>
                  )}
                </div>

                {d.status === "declined" && d.decline_reason && (
                  <p className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
                    <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
                    Declined: “{d.decline_reason}”
                  </p>
                )}

                <dl className="grid grid-cols-2 gap-x-6 gap-y-4 rounded-xl border p-4 sm:grid-cols-3">
                  <Fact label="Template">{d.template_name || "Uploaded PDF"}</Fact>
                  <Fact label="Sent by">{d.sent_by?.name || "TRACE.SIGN"}</Fact>
                  <Fact label="Created">{shortDate(d.created_at) || "—"}</Fact>
                  <Fact label="Sent">{d.sent_at ? dateTime(d.sent_at) : "Not yet"}</Fact>
                  <Fact label={d.status === "completed" ? "Signed" : d.closed_at ? "Closed" : "Expires"}>
                    {d.status === "completed" ? dateTime(d.completed_at) : d.closed_at ? dateTime(d.closed_at) : shortDate(d.expires_at) || "—"}
                  </Fact>
                </dl>

                <section className="grid gap-2">
                  <h3 className="text-sm font-semibold">Signers</h3>
                  <SignerList recipients={d.recipients} />
                </section>

                <section className="grid gap-2">
                  <h3 className="text-sm font-semibold">Timeline</h3>
                  {d.events.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{d.status === "draft" ? "Nothing yet: it hasn’t been sent." : "No updates received yet. Refresh asks TRACE.SIGN directly."}</p>
                  ) : (
                    <ol className="grid rounded-xl border">
                      {d.events.map((e, i) => {
                        const [label, Icon, color] = EVENT[e.type] ?? [e.type, RefreshCw, "text-muted-foreground"];
                        const who = e.recipient?.name || e.recipient?.email;
                        return (
                          <li key={i} className="flex items-center gap-3 border-b px-3 py-2.5 text-sm last:border-b-0">
                            <Icon className={cn("size-4 shrink-0", color)} aria-hidden />
                            <span className="min-w-0 flex-1">
                              {who && e.type.startsWith("recipient.") ? <><span className="font-medium">{who}</span> {label.toLowerCase()}</> : label}
                              {e.reason && <span className="text-muted-foreground"> · “{e.reason}”</span>}
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground">{dateTime(e.at)}</span>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </section>
              </div>
            )}
          </div>
        </WindowPrimitive.Popup>
      </WindowPrimitive.Portal>
      <ConfirmDialog
        open={voiding}
        onOpenChange={setVoiding}
        title="Cancel this contract?"
        description="The signing links stop working and nobody else can sign it. Signers are told it was canceled. This can’t be undone; send a new one if needed."
        confirmLabel="Cancel contract"
        destructive
        pending={cancel.isPending}
        onConfirm={() => cancel.mutate()}
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove from the CRM?"
        description="Use this for drafts and tests. Only the CRM’s record is deleted; the document stays in TRACE.SIGN, and nothing is sent to anyone."
        confirmLabel="Remove"
        destructive
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </WindowPrimitive.Root>
  );
}
