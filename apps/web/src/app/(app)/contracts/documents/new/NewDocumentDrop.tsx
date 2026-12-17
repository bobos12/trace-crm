"use client";
import { useRouter } from "next/navigation";
import { PdfDrop } from "@/esign/components/Upload";

export function NewDocumentDrop() {
  const router = useRouter();
  return <PdfDrop url="/sign-api/admin/documents" onDone={(id) => router.push(`/contracts/documents/${id}/edit`)} />;
}
