"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CreditCard, KanbanSquare } from "lucide-react";
import { cn } from "cn";

const SECTIONS = [
  { href: "/opportunities", label: "Pipeline", icon: KanbanSquare },
  { href: "/opportunities/subscriptions", label: "Website subscriptions", icon: CreditCard },
] as const;

/** Opportunities has two separate sections: the sales pipeline and paying customers from the website. */
export function OpportunitySections() {
  const pathname = usePathname();
  return (
    <nav aria-label="Opportunities sections" className="mb-5 flex gap-5 border-b">
      {SECTIONS.map(({ href, label, icon: Icon }) => {
        const active = href === "/opportunities" ? pathname === href : pathname.startsWith(href);
        return (
          <Link key={href} href={href} aria-current={active ? "page" : undefined}
            className={cn("-mb-px inline-flex items-center gap-1.5 border-b-2 border-transparent px-0.5 pb-2.5 text-sm text-muted-foreground transition-colors hover:text-foreground",
              active && "border-primary font-medium text-foreground")}>
            <Icon className="size-4" aria-hidden />{label}
          </Link>
        );
      })}
    </nav>
  );
}
