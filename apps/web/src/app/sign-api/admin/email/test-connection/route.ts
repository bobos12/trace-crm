import { adminRoute } from "@/esign/lib/api";
import { testSmtpConnection } from "@/esign/lib/mail/smtp-tests";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = adminRoute(async () => testSmtpConnection());
