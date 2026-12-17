// Contracts (formerly the separate TRACE.SIGN app) use the CRM's own login: the CRM API checks the
// session cookie, and this file turns the answer into the signing code's SessionUser.
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { appHost } from "./env";
import { DEFAULT_ORG } from "./org";

export type Role = "owner" | "admin" | "member";

export interface SessionUser {
  userId: string;
  email: string;
  name: string;
  orgId: string;
  role: Role;
  /** CRM viewers can look but not change anything. */
  readOnly?: boolean;
}

const API_URL = (process.env.API_URL ?? "http://127.0.0.1:8000").replace(/\/+$/, "");
const SESSION_COOKIE = "ts_session";

interface MeOut {
  user: { id: string; email: string; full_name: string; role: string; is_active: boolean };
}

/** The signed-in CRM user, confirmed by the CRM API (once per request). */
export const currentUser = cache(async (): Promise<SessionUser | null> => {
  const jar = await cookies();
  const session = jar.get(SESSION_COOKIE)?.value;
  if (!session) return null;
  try {
    const res = await fetch(`${API_URL}/api/auth/me`, {
      headers: { Cookie: `${SESSION_COOKIE}=${session}`, Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const me = (await res.json()) as MeOut;
    if (!me.user?.is_active) return null;
    const crmRole = me.user.role;
    return {
      userId: me.user.id,
      email: me.user.email.toLowerCase(),
      name: me.user.full_name || me.user.email,
      orgId: DEFAULT_ORG,
      role: crmRole === "admin" ? "owner" : "member",
      readOnly: crmRole === "viewer",
    };
  } catch (e) {
    console.error("CRM session check failed:", (e as Error).message);
    return null;
  }
});

/** Kept for existing callers. */
export async function currentSession(): Promise<SessionUser | null> {
  return currentUser();
}

/** For server-rendered contract pages. */
export async function requireUserPage(): Promise<SessionUser> {
  const u = await currentUser();
  if (!u) redirect("/login?next=/contracts");
  return u;
}

export function canManage(u: SessionUser) {
  return u.role === "owner" || u.role === "admin";
}

/**
 * For contract API routes. Returns a 401/403 response to send back, or null when allowed.
 * Mutating requests must come from this site (CSRF protection) and not from a read-only viewer.
 */
export async function guardAdminApi(req: Request): Promise<NextResponse | null> {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (user.readOnly) return NextResponse.json({ error: "Your CRM role can view contracts but not change them." }, { status: 403 });
    const origin = req.headers.get("origin");
    const host = (await headers()).get("host");
    let configured = "";
    try {
      configured = appHost();
    } catch {
      configured = "";
    }
    const allowed = new Set([configured, host].filter(Boolean));
    let originHost = "";
    try {
      originHost = origin ? new URL(origin).host : "";
    } catch {
      originHost = "";
    }
    if (!originHost || !allowed.has(originHost)) {
      return NextResponse.json({ error: "Cross-origin request blocked." }, { status: 403 });
    }
  }
  return null;
}

export function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for")?.split(",")[0] || req.headers.get("x-real-ip") || "unknown").trim();
}
