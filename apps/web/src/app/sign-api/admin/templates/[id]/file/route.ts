import { userRoute } from "@/esign/lib/api";
import { getTemplate } from "@/esign/lib/templates";
import { openBlob } from "@/esign/lib/crypto";
import { fileNameFor, pdfResponse } from "@/esign/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = userRoute(async (_req, { params }, user) => {
  const tpl = await getTemplate(params.id, user.orgId);
  return pdfResponse(openBlob(tpl.fileData)!, fileNameFor(tpl.name));
});
