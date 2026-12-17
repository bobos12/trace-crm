import { Suspense } from "react";
import { requireUserPage } from "@/esign/lib/auth";
import { listDocumentRows, viewCounts } from "@/esign/lib/queries";
import { AdminNav } from "@/esign/components/AdminNav";
import { ToastProvider } from "@/esign/components/ui";
import { ContractOpener } from "@/components/contracts/contract-opener";
import "@/esign/esign.css";

export const dynamic = "force-dynamic";

// Contracts: electronic signatures built into the CRM (formerly the separate TRACE.SIGN site).
export default async function ContractsLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUserPage();
  const rows = await listDocumentRows(user.orgId, user.email);
  return (
    <>
    <div className="esign esign-in-crm">
      <ToastProvider>
        <Suspense>
          <AdminNav counts={viewCounts(rows)} />
        </Suspense>
        <div className="esign-page">{children}</div>
      </ToastProvider>
    </div>
    {/* outside .esign: the contract window uses the CRM's own components and styles */}
    <Suspense>
      <ContractOpener />
    </Suspense>
    </>
  );
}
