# Trace Studio Outreach — Architecture

Private internal cold-outreach platform for Trace Studio. Target volume: 100–500 emails/day across a
handful of connected Gmail / Microsoft 365 mailboxes.

## 1. Topology

```
                 ┌──────────────── Caddy (HTTPS, :443) ────────────────┐
 browser ───────►│  /api/*, /u/*  → api:8000      everything else → web:3000 │
                 └──────────────────────────────────────────────────────┘
                          │                                   │
                 ┌────────▼────────┐                 ┌────────▼────────┐
                 │ FastAPI (api)   │                 │ Next.js (web)   │
                 │ REST + OpenAPI  │                 │ App Router UI   │
                 └───┬────────┬────┘                 └─────────────────┘
                     │        │ enqueue
               ┌─────▼──┐  ┌──▼────┐   ┌──────────────┐   ┌──────────────┐
               │Postgres│  │ Redis │◄──┤ celery worker│   │ celery beat  │
               └─────▲──┘  └───────┘   └──────┬───────┘   └──────┬───────┘
                     └────────────────────────┴── shared app code ┘
                                              │
                         Gmail API / Microsoft Graph / OpenAI / websites
```

* Postgres and Redis are only on the internal Docker network — never published.
* In local development the Next.js dev server proxies `/api/*` to FastAPI (rewrites), so the browser
  always talks same-origin and session cookies work without CORS.

## 2. Repository layout

```
apps/api/            FastAPI app, SQLAlchemy models, Alembic, Celery workers (one Python package)
  app/core/          config, security (argon2, sessions, CSRF), crypto (Fernet), logging
  app/models/        SQLAlchemy 2 ORM models
  app/schemas/       Pydantic request/response models
  app/api/routes/    REST routers (/api/auth, /api/contacts, ...)
  app/services/      domain logic (imports, campaigns state machine, rendering, scheduling, ...)
  app/providers/     mail provider adapters (gmail, microsoft, sandbox), AI adapters
  app/workers/       Celery app + tasks (dispatcher, sender, reconciler, sync, audits)
  alembic/           migrations
  tests/             pytest suite (real Postgres, mocked providers)
apps/web/            Next.js App Router frontend
infrastructure/      Caddyfile, Dockerfiles, compose overrides
scripts/             backup/restore, dev helpers
docs/                architecture, database, deployment, troubleshooting
```

**Deviation from the suggested structure:** Celery workers live in `apps/api/app/workers` instead of a
top-level `workers/` folder. Workers share every model, service, and provider adapter with the API; a
separate package would need either a duplicated codebase or a shared library with its own packaging.
The worker *containers* are still separate services built from the same image.

## 3. Key engineering decisions

| Decision | Rationale |
|---|---|
| **Synchronous SQLAlchemy** everywhere | Celery tasks are sync; one code path for API + workers. FastAPI runs sync endpoints in a threadpool, plenty for an internal tool. |
| **Server-side sessions** in Postgres, HttpOnly cookie, SHA-256 hashed token | Revocable, no JWTs in the browser. |
| **CSRF**: double-submit token stored on the session, sent as `X-CSRF-Token` | Required for every unsafe method on cookie-authenticated routes. |
| **Argon2id** (argon2-cffi defaults) | Spec requirement. |
| **Fernet (MultiFernet)** for OAuth tokens | Authenticated encryption, supports key rotation via comma-separated keys. |
| **Provider adapter** interface (`MailProvider`) | Gmail, Microsoft Graph, and a dev-only **Sandbox** provider that writes `.eml` files locally. |
| **Polling sync** for replies (Gmail `history.list`, Graph `delta`) | Push requires public endpoints + GCP Pub/Sub; polling every 2 min is supported, robust, and self-healing (cursor reset on expiry). |
| **Own RFC 5322 Message-ID** on every send | Enables threading (`In-Reply-To`/`References`), reply matching, and reconciliation after ambiguous timeouts (search provider by Message-ID). |
| **Row locks (`FOR UPDATE`) for send reservation** | Mailbox row lock serialises rate-limit accounting; campaign-contact row lock serialises with reply processing → no follow-up after a processed reply. |
| **Unique `(campaign_contact_id, sequence_step_id)`** on scheduled messages | Database-level duplicate-send prevention. |
| Celery broker: Redis (prod) / `sqla+postgresql` (dev fallback) | Lets the whole stack run on a dev machine without Redis/Docker. |

## 4. Sending pipeline

1. **Beat → `dispatch_due`** (every 60 s): selects active campaign-contacts with `next_send_at <= now`
   (`FOR UPDATE SKIP LOCKED`), inserts a `scheduled_messages` row (`ON CONFLICT DO NOTHING`), enqueues `send_message`.
2. **`send_message(id)`**, phase 1 (reservation transaction):
   lock scheduled message → lock campaign-contact → re-check campaign status, contact eligibility,
   global suppression, reply status, **cross-campaign cooldown**, mailbox status/circuit breaker, sending window,
   mailbox + campaign daily limits, minimum spacing → render template (blocks on unresolved variables) → status
   `sending`, commit. The cooldown (`campaigns.cross_campaign_cooldown_days`, default 14, 0 = off) defers the
   message until N days after another campaign's last sequence email to the prospect; it runs under a per-prospect
   advisory lock (`pg_advisory_xact_lock`), so two campaigns reserving the same prospect at once see each other
   (the second finds the first `sending` and re-checks in 15 minutes).
3. Phase 2: just-in-time thread check (follow-ups only) → provider `send`.
4. Phase 3 (result transaction): success → `sent_messages` row, email event, advance step & compute
   next `next_send_at` (business days, recipient time zone, window). Temporary error → exponential backoff,
   mailbox failure counter / circuit breaker. Permanent error → failed. Auth error → mailbox `auth_error`,
   message re-queued. **Ambiguous timeout** → status `unknown`, the reconciler later searches the
   provider for our Message-ID before deciding to mark sent or re-queue.

## 5. Reply sync

`sync_mailbox` pulls new inbound messages, fetches raw MIME, parses with the
stdlib `email` package, dedupes on `(email_account_id, provider_message_id)`, classifies (bounce DSN,
auto-reply, unsubscribe request, human reply), matches to a campaign-contact by provider thread id →
`In-Reply-To/References` → sender address, then under a row lock marks the campaign-contact replied and
cancels pending scheduled messages. Bounces suppress the address; unsubscribe replies suppress globally.

**When mailboxes are checked.**
- **Open page (main path):** Unified Inbox and Engaged Prospects call `POST /api/inbox/sync` on load and every
  60 s while the tab is visible and someone is active. It stops after 10 idle minutes (`providers.tsx`), so an
  unattended tab never keeps Neon awake. The "Sync now" button sends `force=true`.
  Members and admins trigger it. Viewers
  can't, like any other POST, but they still see replies that other users' checks or the engine bring in.
- **Fallback:** the engine pass (`GET /api/cron/engine`, cron-job.org every 10 min 6:00–13:00 LA on weekdays, hourly
  otherwise, plus Vercel's daily cron) syncs any mailbox not checked in 2 min. That catches replies that arrive
  while nobody has the app open.
- **No push.** Hostinger IMAP can't push to a serverless host: IMAP IDLE needs a connection held open all the
  time. Gmail push (Pub/Sub) was left out: it needs a billing account, and every incoming email would wake Neon.

**Incremental and safe to run often.**
- Each IMAP sync opens only INBOX, read-only. It fetches UIDs above the `UIDVALIDITY:UID` cursor (at most 100 per
  pass), then logs out. A new UIDVALIDITY restarts from "now".
- Before checking a mailbox, a sync claims it (atomic `UPDATE … sync_started_at`). The claim expires after 6 min,
  longer than the 300 s function limit, so a crashed run never leaves a mailbox locked.
- Mailboxes are checked one at a time, least recently synced first, 1 s apart.
- `/api/inbox/sync` checks at most 5 mailboxes and starts none after 20 s. The rest wait for the next call.
- A mailbox checked in the last 45 s is skipped (15 s for Sync now). Any number of open tabs costs at most one
  IMAP login per mailbox per interval.
- **Failures back off:** a failed sync waits 15 min, then 30, 60, … up to 4 h. A rejected login marks the mailbox
  `auth_error`, which stops all attempts and alerts admins until someone reconnects it. Repeated failed logins can
  get a Hostinger account blocked. Reconnect and Resume clear the backoff.
- Every run logs `mailbox_sync` (fetched, processed, ms) or the error and retry time.

"Engaged" is not stored. Engaged Prospects computes it from replies, clicks and site events when the page
loads, so a reply counts as soon as it is synced.

**Free-tier impact.** One open tab costs about 60 small function calls an hour on Vercel Hobby (1M a month).
Each call takes about 1–2 s per mailbox. While a tab is open, Neon is already awake for the inbox list, so this
adds next to nothing to the 100 CU-hour month. With no tab open, nothing changes compared to before.

**Testing.** Run `pytest tests/test_mailbox_sync.py`. Live: open the Unified Inbox, reply to a campaign email
from another address, and the reply appears within about a minute ("Replies synced …" in the header). Sync
now checks immediately.

**Setup.** No new env vars or external services. Run migration `c3f7a9d14e62`
(`DATABASE_URL=<DATABASE_URL_UNPOOLED> python -m alembic upgrade head` from `apps/api`) **before** deploying
this API version.

## 6. Engagement tracking

`services/tracking.py` (write side) and `services/engagement.py` (read side); see `integrations/ellison-reyes/` for the
demo site.

1. At send reservation each eligible `href` in a campaign email becomes `{TRACKING_BASE_URL}/t/<random token>` (one
   per link per recipient). Unsubscribe, mailto/tel and auth-style links are never rewritten; test sends, previews and
   inbox replies are never tracked. The open pixel is opt-in (Settings → Tracking).
2. `GET /t/<token>` records the click, flags likely scanners (scanner UA, no UA, HEAD, seconds after delivery, several
   links at once, a signed-in CRM user) and 302s to the stored destination only (no open redirect). A demo link also
   opens a `demo_sessions` row and appends `trc=<session token>`.
3. The demo posts step events to `POST /api/track/demo` (allowed origins only; unknown tokens ignored; always 204).
   An interaction proves the click was human (`verified_human`).
4. Deduplicated timeline lines go to `crm_activities`; raw events are purged after `retention_days`.
5. Website tracking (`services/site_tracking.py`): campaign demo links carry `rid=<contacts.id>` (`{{recipient_id}}`, or
   added automatically to any Demo link). trace-studio.tech records each step in the browser and its server forwards
   batches to `POST /api/track/site-events` with `Authorization: Bearer <TRACKING_WEBHOOK_SECRET>` (401 otherwise; 503
   while unset). Batches match a prospect by `rid`, an earlier match of the same `vid`, or an `identify` email/phone;
   unmatched ones wait under the visitor. Only spec-listed keys are kept, events with payment/password content are
   dropped, a content hash dedupes retries. Engaged Prospects counts website demo visits, completed applications and
   watched video; a `callback_request` makes the prospect High, lists them first and notifies admins and the owner.
6. A person's first human click on a Demo link, or on a video preview (thumbnail/bar → a video asset's `link_url`),
   adds a `demo_click` bell notice for admins and the opportunity owner (once per link; scanner clicks only count if
   later verified human).

Website subscriptions (`services/subscriptions.py`, spec `docs/04-website-subscriptions-webhook.md`): the website's
server posts payment events to `POST /api/subscriptions/webhook` with `Authorization: Bearer
<SUBSCRIPTION_WEBHOOK_SECRET>`. Customers are matched by email; `event_id` dedupes retries; stale events don't
overwrite newer state. A new subscriber becomes Won, leaves every campaign and notifies admins + owner. They are listed
in Opportunities → Website subscriptions (`subscriptions`, `subscription_events`), never on the pipeline board.

`/t/*` must reach the API: Next rewrites it in development and on Vercel; a reverse proxy in front of both must route
`/t/*` like `/api/*` and `/u/*`.

## 7. Security summary

See `docs/SECURITY.md` for the full list. Highlights: no credentials in logs (log filter), OAuth tokens
never serialised to API responses, OAuth `state` + PKCE stored server-side with 10-minute expiry, SSRF-safe
fetcher (DNS resolved and validated, connection pinned to the validated IP, re-validated on every redirect,
size/time caps), inbound HTML sanitised with `nh3` and rendered in a sandboxed iframe, strict security headers.
