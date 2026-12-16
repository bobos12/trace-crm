"use client";

import { CircleCheck, CircleDashed, CircleX, Eye, Mail } from "lucide-react";
import { cn } from "cn";
import { relTime, dateTime } from "@/lib/format";
import type { ContractRecipient, ContractStatus } from "@/lib/types";

export const CONTRACT_STATUS: Record<ContractStatus, { label: string; className: string }> = {
  draft: { label: "Draft", className: "bg-muted text-muted-foreground" },
  sent: { label: "Waiting for signature", className: "bg-amber-500/15 text-amber-700 dark:text-amber-400" },
  completed: { label: "Signed", className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
  declined: { label: "Declined", className: "bg-red-500/12 text-red-700 dark:text-red-400" },
  expired: { label: "Expired", className: "bg-zinc-500/15 text-zinc-500" },
  voided: { label: "Canceled", className: "bg-zinc-500/15 text-zinc-500" },
};

export function ContractStatusBadge({ status, className }: { status: ContractStatus; className?: string }) {
  const s = CONTRACT_STATUS[status] ?? CONTRACT_STATUS.draft;
  return <span className={cn("whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium", s.className, className)}>{s.label}</span>;
}

const SIGNER: Record<ContractRecipient["status"], { label: string; icon: typeof Mail; className: string }> = {
  pending: { label: "Not sent yet", icon: CircleDashed, className: "text-muted-foreground" },
  sent: { label: "Emailed", icon: Mail, className: "text-muted-foreground" },
  opened: { label: "Opened", icon: Eye, className: "text-sky-600 dark:text-sky-400" },
  signed: { label: "Signed", icon: CircleCheck, className: "text-emerald-600 dark:text-emerald-400" },
  declined: { label: "Declined", icon: CircleX, className: "text-destructive" },
};

/** Who has to sign, in signing order, and how far each one got. */
export function SignerList({ recipients }: { recipients: ContractRecipient[] }) {
  if (!recipients.length) return <p className="text-sm text-muted-foreground">No signers yet.</p>;
  const sorted = [...recipients].sort((a, b) => (a.order ?? 1) - (b.order ?? 1));
  return (
    <ul className="divide-y rounded-xl border">
      {sorted.map((r, i) => {
        const s = SIGNER[r.status] ?? SIGNER.pending;
        const when = r.status === "signed" ? r.signed_at : r.status === "declined" ? r.declined_at : r.status === "opened" ? r.viewed_at : null;
        return (
          <li key={r.id ?? i} className="flex items-center gap-3 px-4 py-3">
            <s.icon className={cn("size-4 shrink-0", s.className)} aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">
                {r.name || r.email}
                {r.role && <span className="ml-2 text-xs font-normal text-muted-foreground">{r.role}</span>}
              </div>
              <div className="truncate text-xs text-muted-foreground">{r.email}</div>
            </div>
            <div className="text-right text-xs">
              <div className={cn("font-medium", s.className)}>{s.label}</div>
              {when && <div className="text-muted-foreground" title={dateTime(when)}>{relTime(when)}</div>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
