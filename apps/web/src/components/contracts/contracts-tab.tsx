"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Signature } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState } from "@/components/shared/page-parts";
import { useIsAdmin } from "@/components/layout/app-shell";
import { api } from "@/lib/api";
import { relTime } from "@/lib/format";
import type { ContractList } from "@/lib/types";
import { ContractStatusBadge } from "./contract-status";
import { ContractWindow } from "./contract-window";
import { SendContractDialog, type ContractPerson } from "./send-contract-dialog";

/** The opportunity window's Contracts tab: this prospect's contracts, and sending a new one. */
export function ContractsTab({ contact, canWrite }: { contact: ContractPerson; canWrite: boolean }) {
  const isAdmin = useIsAdmin();
  const [sending, setSending] = React.useState(false);
  const [openId, setOpenId] = React.useState<string | null>(null);
  const list = useQuery({
    queryKey: ["contracts", "contact", contact.id],
    queryFn: () => api<ContractList>("/api/contracts", { query: { contact_id: contact.id, page_size: 100 } }),
  });
  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Contracts sent through TRACE.SIGN. Status updates arrive on their own.</p>
        {canWrite && <Button onClick={() => setSending(true)}><Signature /> Send contract</Button>}
      </div>
      {list.isError ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : list.isPending ? (
        <div className="grid gap-2"><Skeleton className="h-14" /><Skeleton className="h-14" /></div>
      ) : list.data.items.length === 0 ? (
        <EmptyState icon={Signature} title="No contracts yet"
          description={canWrite ? "Send one from a TRACE.SIGN template, or upload a PDF." : "Contracts sent to this prospect appear here."} />
      ) : (
        <ul className="divide-y rounded-xl border">
          {list.data.items.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => setOpenId(c.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{c.title}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {c.recipient_count ? `${c.signed_count} of ${c.recipient_count} signed · ` : ""}
                    {relTime(c.last_event_at ?? c.created_at)}
                    {c.sent_by ? ` · by ${c.sent_by.name}` : ""}
                  </div>
                </div>
                <ContractStatusBadge status={c.status} />
                <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <SendContractDialog open={sending} onOpenChange={setSending} contact={contact} onSent={(c) => { if (c.status === "sent") setOpenId(c.id); }} />
      <ContractWindow id={openId} canWrite={canWrite} isAdmin={isAdmin} onClose={() => setOpenId(null)} />
    </div>
  );
}
