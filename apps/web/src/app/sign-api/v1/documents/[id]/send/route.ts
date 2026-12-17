import { apiKeyRoute, kickOutbox } from "@/esign/lib/api";
import { getDocument, sendDocument } from "@/esign/lib/documents";
import { documentJson } from "@/esign/lib/v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = apiKeyRoute(async (req, { params }, c) => {
  await sendDocument(params.id, c.orgId, { label: `api:${c.prefix}`, ip: req.headers.get("x-forwarded-for"), userAgent: req.headers.get("user-agent") });
  await kickOutbox();
  return documentJson(await getDocument(params.id, c.orgId));
});
