"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCanWrite, useIsAdmin } from "@/components/layout/app-shell";
import { ContractWindow } from "@/components/contracts/contract-window";

/** Opens the CRM's contract window for ?open=<contract id> (links from notifications), on any Contracts page. */
export function ContractOpener() {
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const canWrite = useCanWrite();
  const isAdmin = useIsAdmin();
  const id = params.get("open");
  if (!id) return null;
  const close = () => {
    const next = new URLSearchParams(params);
    next.delete("open");
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  return <ContractWindow id={id} canWrite={canWrite} isAdmin={isAdmin} onClose={close} />;
}
