import { adminRoute } from "@/esign/lib/api";
import { testImapConnection } from "@/esign/lib/mail/imap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = adminRoute(async () => testImapConnection());
