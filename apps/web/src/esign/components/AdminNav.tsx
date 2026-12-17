"use client";
// The Contracts menu: a row of tabs under the CRM's own sidebar (Trace Sign → Contracts).
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import {
  type LucideIcon, Archive, CheckCircle2, Clock, FileStack, FileText, Inbox, LayoutGrid, Mail, PenLine, Plus, Settings, Users,
} from "lucide-react";

type Counts = Record<string, number>;

interface Item {
  href: string;
  label: string;
  icon: LucideIcon;
  view?: string;
  count?: string;
  hot?: boolean;
}

const MAIN: Item[] = [
  { href: "/contracts", label: "Overview", icon: LayoutGrid },
  { href: "/contracts/documents", label: "All documents", icon: FileText, view: "all", count: "all" },
  { href: "/contracts/documents?view=waiting_me", label: "Waiting for me", icon: Inbox, view: "waiting_me", count: "waiting_me", hot: true },
  { href: "/contracts/documents?view=waiting_others", label: "Out for signature", icon: Clock, view: "waiting_others", count: "waiting_others" },
  { href: "/contracts/documents?view=completed", label: "Completed", icon: CheckCircle2, view: "completed", count: "completed" },
  { href: "/contracts/documents?view=drafts", label: "Drafts", icon: PenLine, view: "drafts", count: "drafts" },
  { href: "/contracts/templates", label: "Templates", icon: FileStack },
  { href: "/contracts/contacts", label: "Signers", icon: Users },
  { href: "/contracts/email", label: "Email", icon: Mail },
  { href: "/contracts/email/outbox", label: "Delivery log", icon: Archive },
  { href: "/contracts/settings", label: "Settings", icon: Settings },
];

export function AdminNav({ counts }: { counts: Counts }) {
  const path = usePathname();
  const sp = useSearchParams();

  const isActive = (i: Item) => {
    if (i.view) return path === "/contracts/documents" && (sp.get("view") ?? "all") === i.view;
    if (i.href === "/contracts") return path === "/contracts";
    if (i.href === "/contracts/email") return path === "/contracts/email" || path.startsWith("/contracts/email/inbox");
    return path === i.href || path.startsWith(i.href + "/");
  };

  return (
    <div className="contracts-bar">
      <nav className="tabs contracts-tabs" aria-label="Contracts">
        {MAIN.map((i) => {
          const n = i.count ? counts[i.count] ?? 0 : 0;
          const Icon = i.icon;
          const active = isActive(i);
          return (
            <Link key={i.href} href={i.href} className={active ? "on" : ""} aria-current={active ? "page" : undefined}>
              <Icon size={14} />
              {i.label}
              {i.count && n > 0 && <span className={`count ${i.hot ? "hot" : ""}`}>{n}</span>}
            </Link>
          );
        })}
      </nav>
      <Link href="/contracts/documents/new" className="btn primary sm">
        <Plus size={14} /> New document
      </Link>
    </div>
  );
}
