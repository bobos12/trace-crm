# Trace CRM

The private CRM and cold-outreach tool for Trace Studio: prospects, email campaigns, replies, website tracking and
the opportunities board.

It is two programs that work together:

| Folder | What it is | Live at | Vercel project |
| --- | --- | --- | --- |
| `apps/web` | **The website you click around in** (Next.js / React). Every screen, button and colour. | crm.trace-studio.tech | `trace-crm` |
| `apps/api` | **The server behind it** (Python / FastAPI). Sends the emails, reads replies, keeps the database. | trace-crm-api.vercel.app | `trace-crm-api` |
| `apps/sign` | **TRACE.SIGN**, the e-signature app (Next.js 14). Holds the PDFs, emails the signers, runs the signing pages. The CRM's **Trace Sign → Contracts** section sends through it. | sign.trace-studio.tech | its own project (not deployed from this repo yet) |

A push to `main` deploys both. Keep the folder names `apps/web` and `apps/api`: Vercel builds from those exact
paths, and renaming them stops deploys until the Root Directory is changed in Vercel too.

---

## Project map

```
Trace-Studio-Outreach/
├── README.md                  ← you are here
├── apps/
│   ├── web/                   THE WEBSITE (what you see)
│   │   └── src/
│   │       ├── app/           one folder per page: (app)/opportunities, (app)/prospects, login, …
│   │       │   └── globals.css    colours, the sky background and the glass look
│   │       ├── components/    the pieces the pages are built from (see below)
│   │       └── lib/           helpers: talking to the server, dates/money formatting, time of day
│   ├── sign/                  TRACE.SIGN (e-signatures): its own app; the CRM sends contracts through it (apps/sign/README.md)
│   └── api/                   THE SERVER (what does the work)
│       ├── app/
│       │   ├── api/routes/    the addresses the website calls (/api/opportunities, /api/campaigns, …)
│       │   ├── services/      the actual business rules (sending, replies, cooldowns, follow-ups, …)
│       │   ├── models/        the database tables
│       │   ├── schemas/       the shape of data going in and out
│       │   ├── providers/     how email is sent: Gmail, SMTP/IMAP, or a fake one for testing
│       │   ├── workers/       the background engine that sends and checks for replies
│       │   └── core/          sign-in, security, permissions, settings, logging
│       ├── alembic/versions/  database changes, one file per change, in date order
│       └── tests/             automatic checks (run with pytest)
├── docs/                      written guides, numbered in reading order
├── integrations/              code that lives on other sites but reports to the CRM
├── scripts/                   local tools: start a dev database, back up the database
└── var/                       local-only data (dev database, backups, logs). Never committed.
```

### The website's components (`apps/web/src/components`)

| Folder | What's in it |
| --- | --- |
| `layout/` | The frame around every page: sidebar and top bar (`app-shell`), the notification bell, the logo, the time-of-day sky (`sky-background`) and app-wide setup (`providers`). |
| `opportunities/` | The Opportunities board: the centered opportunity window (`opportunity-window`), its Overview / Tasks / Notes / Activity tabs, filters, the table view, stage manager, and the website-subscription window. |
| `prospects/` | Prospects: the add/edit form, spreadsheet import, "add to campaign" dialog and the engagement timeline (opens, clicks, site visits). |
| `campaigns/` | Building and running campaigns: sequence editor, audience picker, send confirmation, history, video section. |
| `companies/` | The company form. |
| `inbox/` | Checking mailboxes for new replies while the Inbox or Engaged page is open. |
| `settings/` | Settings pages: the settings tabs, two-step verification, website tracking setup. |
| `shared/` | Pieces used on many pages: page header, empty/error states, confirm dialog (`page-parts`), charts, email editor, email preview, sending-schedule editor, team member chips, the "coming soon" placeholder. |
| `ui/` | Basic building blocks: buttons, inputs, dialogs, tables, tabs. Change these and every page changes. |

### Where to change things

| I want to change… | Look in |
| --- | --- |
| Colours, the sky scenes, the glass | `apps/web/src/app/globals.css` (sections "Sky background" and "Glass") |
| When dawn / morning / night start | `apps/web/src/lib/time-of-day.ts` |
| The opportunity window (size, animation) | `apps/web/src/components/opportunities/opportunity-helpers.tsx` (`WINDOW_POPUP`) |
| The sidebar menu | `apps/web/src/components/layout/app-shell.tsx` (`NAV_GROUPS`) |
| A page | `apps/web/src/app/(app)/<page name>/page.tsx` |
| How emails are sent or scheduled | `apps/api/app/services/sending.py`, `scheduling.py` |
| The 3-business-day gap between campaigns | `apps/api/app/services/cooldown.py` |
| The end-of-day summary email | `apps/api/app/services/daily_summary.py` |
| Contracts (sending through TRACE.SIGN, status updates) | `apps/api/app/services/contracts.py`; screens in `apps/web/src/components/contracts/` |
| TRACE.SIGN's look (sky and glass, same as the CRM) | `apps/sign/src/app/globals.css` (end of file) and `apps/sign/src/lib/time-of-day.ts` |

### Docs (`docs/`)

1. `01-engineering-guide.md`: start here. How the whole system works today.
2. `02-architecture.md`: the original design and why.
3. `03-database.md`: the tables and how they connect.
4. `04-website-subscriptions-webhook.md`: how payments on trace-studio.tech reach the CRM.
- `history/`: the original build plan and the checklist kept while building it. Kept for reference only.

---

## Look and feel

- **Sky background.** Behind every page is a sky that follows the clock of the computer you are on: dawn (5–8 AM),
  morning (8–12), afternoon (12–5 PM), sunset (5–7 PM) and night (7 PM–5 AM, with stars). Scenes fade into each
  other.
- **Glass.** The sidebar, top bar, cards and tables are frosted glass over the sky.
- **Theme.** In the account menu (top right) → Theme: **Time of day** switches to dark at 6 PM and back to light at
  6 AM. Light, Dark and System still work. Under **Background**, "Plain" turns the sky and glass off.
- **Opportunity window.** Clicking an opportunity opens it in the middle of the screen over a blurred page.

## Running it on your computer

```bash
apps/api/.venv/Scripts/python scripts/dev_db.py          # start the local database
cd apps/api && .venv/Scripts/python -m uvicorn app.main:app --port 8001
cd apps/web && npm run dev                               # http://localhost:3000
```

Details, tests and deployment: `docs/01-engineering-guide.md`.
