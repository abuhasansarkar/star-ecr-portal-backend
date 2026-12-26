# StarPay Backend API

Express 5 API behind the StarPay merchant portal and POS tills. It handles sign-in, the catalog, shop set-up, sales and refunds, fiscal compliance (hash-chained journal, Z-reports, SAF-T), reports, inventory, loyalty, notifications and subscription billing.

Stack: Node 22, Express 5, Better Auth, PostgreSQL 16, Drizzle ORM and migrations, Zod.

- Feature list and use cases: [`../docs/PRODUCTION_READINESS.md`](../docs/PRODUCTION_READINESS.md)
- Deploying and running it: [`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md)

---

## Quick start (development)

```bash
cp .env.example .env          # set DATABASE_URL; NODE_ENV=development
npm ci
npm run db:migrate            # apply every migration in ./drizzle
npm run db:seed               # optional: demo merchant and catalog
npm run dev                   # http://localhost:5000, restarts on change
```

- Without SMTP settings in development, emails are not sent. Sign-in codes are printed in the console instead.
- `ENABLE_MOCK_CVR=true` uses built-in test companies instead of the Virk register. This works only outside production.

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Production server (`node server.js`) |
| `npm run dev` | Development server with restart on change |
| `npm test` | All 13 integration suites against a real PostgreSQL (set `DATABASE_URL` to a **test** database) |
| `npm run test:<suite>` | One suite: `catalog`, `ecr`, `contract`, `phase2`, `devices`, `refunds`, `2fa`, `analytics`, `team`, `payments`, `saas`, `production` |
| `npm run db:generate` | Create a migration from changes in `src/db/schema.js` |
| `npm run db:migrate` | Apply pending migrations |
| `npm run jobs:run` | Run one pass of the background jobs and print a summary |
| `npm run db:backup` | `pg_dump` backup with verification and retention (`scripts/backup-db.sh`) |
| `npm run test:skat` | Till signing: format checks (no database), then the HTTP suite |
| `npm run test:till` | Cash in/out and till logs |
| `npm run saft:validate` | Check generated SAF-T files against the XSD in `compliance/saft/` |
| `npm run demo:catalog -- --email <merchant>` | Demo products with scannable barcodes, for testing a scanner on any server. Preview by default; `--commit` imports and links the pant, `--reset` restores the demo values, `--pause` pauses them again. Without a server shell, upload `scripts/demo/barcode-demo-products.csv` in the portal (Products → Import). Print `scripts/demo/barcode-sheet.html` to scan (regenerate it with `-- --sheet`) |
| `npm run test:barcode` / `test:demo` | Barcode look-up (`GET /products/barcode/:code`) and the demo catalog |

## Layout

```
server.js                start-up: config check, schema check, HTTP server, jobs, graceful shutdown
src/app.js               middleware order: request id/log → helmet → CORS → rate limits → Better Auth → JSON → /api/v1
src/config/              env (fail-safe defaults), db, auth (Better Auth), mailer, productionCheck
src/routes/              one router per resource (150 endpoints under /api/v1)
src/controllers/         HTTP in/out only
src/services/            business rules (transactions, reports, billing, inventory, ...)
src/services/payments/   card terminal providers (simulator today)
src/services/billing/    subscription billing providers (manual bank transfer, simulator)
src/jobs/scheduler.js    background jobs (renewals, overdue, offline registers, alert emails)
src/middlewares/         auth, device tokens, validation, request log, errors
drizzle/                 SQL migrations (0000–0027)
tests/                   integration suites (each starts the app on its own port)
scripts/                 backup, job runner, SAF-T validation
compliance/saft/         put the official SAF-T Cash Register XSD here
```

## How requests are authorised

1. **Portal users** sign in through Better Auth (`/api/auth/*`, session cookie). The owner has full access.
   - Team members are deny-by-default (`src/services/team.service.js`).
   - **Administrators** can do everything except billing changes and account identity (CVR, Google onboarding, owner profile). They manage Team & Access, but cannot make anyone an administrator or change, suspend or remove an administrator (only the owner can).
   - **Managers** run the shop (catalog, sales, staff, devices, reports); no team, billing or identity.
   - **Supervisors** record stock movements but cannot change stock settings or a product's purchase price.
   - Portal sign-ins last 12 hours and are renewed while used (`session` in `src/config/auth.js`).
   - The owner (or an administrator) can require two-factor sign-in for the team (`requireTeam2fa` in `PATCH /settings/merchant`). A member without it then gets `403 TEAM_2FA_REQUIRED` everywhere except `GET /auth/me`, which reports `twoFactorSetupRequired: true`.
   - **Supervisors** handle operations (sales, shifts, refunds, stock movements, customers and points, X/Z) plus all reads.
   - **Accountants** can only read, except creating a SAF-T export.
   - Only the owner and administrators can see Team & Access at all.
   - **Google sign-in** returns to `BETTER_AUTH_URL/api/auth/callback/google`. A failed sign-in (state cookie expired after 5 minutes, double click, two tabs, cancelled consent) lands on the portal's `/login?error=<code>` with a plain message. With a localhost `BETTER_AUTH_URL`, open the portal at `localhost` (not `127.0.0.1` or a LAN IP): the portal refuses to start Google sign-in from another host, and the server logs a `[config] WARNING` at start-up and on the first request from a non-localhost host.
2. **POS devices** send `Authorization: Bearer <device token>` from pairing (`/api/v1/devices/pair`).
   - A device can reach only an allow-list of till endpoints (`src/middlewares/device.middleware.js`).
3. **StarPay staff** (`user.role = 'admin'` plus an active row in `platform_members`) use `/api/v1/admin/*`, and by role `/auth/admin/*` and `/auth/crypto-whitelist*`. They cannot use the merchant API. Roles, first Super Admin and rollback: `docs/PLATFORM_ADMIN.md`.
4. **Cashiers** do not log in to the API themselves. A device starts a staff PIN session (`/staff/sessions/login`; at most 60 attempts per 15 minutes per IP address, and 5 wrong PINs lock that account for 15 minutes; refusals carry a reason code in `errors[0].code`). POS role permissions are deny-by-default: `sale`, `refund`, `discount`, `shiftClose`, `cashInOut` and `customerBalance` are enforced by the API; `catalogEdit` and `systemSettings` by the till; `fullControl` grants all. Staff accounts can have an end date (`expiresAt`) and allowed login days/hours (`loginDays` bitmask, `loginFrom`/`loginTo`, Danish time).
   - **A till must send `staffSessionId`** with shift open, sales, refunds, cash in/out, shift close, Z-reports and points (`POST /shifts/open`, `/transactions`, `/transactions/:id/refund`, `/shifts/:id/cash-movements`, `/shifts/:id/close`, `/reports/z`, `/customers/:id/points`). The session must be open, started on that register and at most 12 hours old. The staff member is taken from the session, so any `staffUserId` the till sends is ignored. The account's end date and allowed hours are checked again on every call. Cashier PINs such as `0000`, `1234` or `4321` are refused. With `blockOtherBranchLogin` on, a cashier cannot log in on another branch's register (`STAFF_OTHER_BRANCH`). Logins from the portal's tester are marked `source: "portal"` in the journal. Refusal codes: `STAFF_SESSION_REQUIRED`, `STAFF_SESSION_NOT_FOUND`, `STAFF_SESSION_ENDED`, `STAFF_SESSION_OTHER_REGISTER`, `STAFF_SESSION_EXPIRED` (sign in again), `STAFF_INACTIVE`, `STAFF_EXPIRED`, `STAFF_OUTSIDE_HOURS`.
   - **A till's drawer follows its own shift.** A sale or refund from a till is booked on that register's open shift, also when `shiftId` is left out; another register's shift is refused (409). Cash sales, cash refunds and cash in/out need an open shift on the register (`409 SHIFT_REQUIRED_FOR_CASH`); card-only sales work without one. Training sales are exempt.
   - **Refunds go back the way the money came.** A refund to a card or another digital method is allowed only if the sale was paid with it, and only up to what is left to refund on it (400). Quantities have at most 3 decimals (400 otherwise), so a line can never round to 0 kr.
5. **VAT rates and revenue accounts are create-only.** After creation only `isDefault` and `isActive` can change; DELETE returns 405. Inactive ones stay on existing products but cannot be picked for new ones.

## Integrity rules

- **Money** is stored as whole øre (integers), and VAT rates as basis points. Danish cash rounding goes to the nearest 50 øre, and the difference is stored in `rounding`.
- **Fiscal records are append-only.** Database triggers block UPDATE and DELETE on sales, lines, payments, the journal, stock movements and the loyalty ledger. A receipt may only change status: `completed → partially_refunded → refunded`.
- **Hash-chained journal.** Every event stores `chain_seq`, `prev_hash` and a SHA-256 `hash`. Check it with `GET /api/v1/compliance/journal/verify`. Z-reports have their own chain (`GET /api/v1/reports/z/verify`).
- **Records signed on the till.** A paired register can sign its own receipts, journal events and Z-reports (`/api/v1/skat/*`, tables `skat_*`). The API verifies each signature and reports chain gaps. They are separate from `pos_transactions` and are not in the SAF-T export. See `docs/SKAT-TILL-SIGNING.md`.
- **Idempotent sales.** A retry with the same `clientTransactionId` or `Idempotency-Key` returns the original sale.
- **Cash in / cash out.** `POST /api/v1/shifts/:id/cash-movements` (`type` `cash_in` or `cash_out`, `amount`, `reason`, optional `clientMovementId` for safe resends and `occurredAt`) on an open shift; `GET` lists them with totals. Append-only (`cash_movements`), numbered without gaps, journaled as `CASH_IN` / `CASH_OUT`, and counted in the shift's expected cash (float + cash sales + cash in − cash out) and in X/Z-reports (`cashIn`, `cashOut`, `cashMovementCount`; Z-reports made before migration 0027 show `null` and keep their original hash). Cash movements are not sent to e-conomic: they are not sales.
- **Till logs.** A till sends diagnostic lines with `POST /api/v1/devices/logs` (1–200 per request, deduplicated by `clientLogId`, at most 20,000 per till per 24 hours); the portal reads them with `GET /api/v1/devices/:id/logs`. Kept 30 days. Not fiscal: signed register events go to `/api/v1/skat/journal-events`.
- **Catalog VAT is authoritative.** Lines that reference a product cannot override its VAT.
- **Training receipts** have their own numbering and are left out of SAF-T and totals.
- **Z-reports to bookkeeping.** A merchant connects e-conomic or Dinero (one at a time) under Taxes & accounts and sends each Z-report as a draft for the accountant to book (`/api/v1/accounting/e-conomic/*`, `/api/v1/accounting/dinero/*`). A report is never booked twice: e-conomic uses an idempotency key and looks the voucher up before a second attempt. Dinero has neither, so when its answer is lost the report is marked `unknown` and waits for a person to look in Dinero (`POST /dinero/z-reports/:id/confirm`, or send again with `confirmUnknown: true`).
- **Billing never blocks sales.** An expired trial or an overdue invoice only blocks adding registers, branches, staff or team members.
- **GDPR.** No customer personal data is written to the journal. Erasing a customer removes the personal data and keeps the receipts.
- **Merchant identity fields** (CVR, company, address) cannot be changed through `/api/auth/*`. Raw Better Auth sign-up is disabled; new merchants go through `POST /api/v1/auth/signup-merchant`.
- **No Danish CVR (00000000)** is allowed only for businesses a StarPay admin has approved. The approval stores the country, registration number, approving admin and time.

## Operations built in

- **Request ids.** Every response has `X-Request-Id`; error bodies include `requestId`. A safe id from the load balancer is kept.
- **Access log.** One line per request; JSON in production. Query strings are never logged, and health probes are skipped.
- **Health.** `GET /api/v1/health` checks PostgreSQL (503 when it is down). Docker `HEALTHCHECK` uses it.
- **Background jobs** run every `JOBS_INTERVAL_SECONDS` (default 300). A PostgreSQL advisory lock means only one instance works when several run. Each pass:
  - brings subscriptions up to date (trial end, monthly renewal and invoice, overdue, cancel at period end);
  - checks for offline registers and trials about to end;
  - deletes till logs older than 30 days;
  - emails the owner about critical alerts, offline registers, trial reminders and new invoices.
- **Start-up checks.**
  - The server refuses to start if the database schema is behind the code.
  - In production it lists every missing setting.
  - With `REQUIRE_COMPLETE_CONFIG=true` it refuses to start while required settings are missing.
- **Graceful shutdown.** On SIGTERM the server stops accepting requests, finishes a running job pass, then closes the database pool.

## Environment

All settings are documented in [`.env.example`](.env.example). Required in production:

| Setting | Why |
|---|---|
| `DATABASE_URL` (or `DB_*`), `BETTER_AUTH_SECRET` (32+ chars) | The server refuses to start without them |
| `BETTER_AUTH_URL`, `CLIENT_URL` (https) | Session cookies are `SameSite=None; Secure` |
| `GMAIL_*` or `SMTP_*`, `EMAIL_FROM` | Sign-up codes, password reset, receipts, alerts |
| `CVR_API_USER`/`CVR_API_PASSWORD` or `CVR_API_TOKEN` | Company check against Virk |
| `BILLING_SELLER_NAME`, `BILLING_SELLER_CVR`, `BILLING_SELLER_ADDRESS`, `BILLING_BANK_ACCOUNT` | Legal Danish invoices |
| `BILLING_PRICE_STARTER`, `BILLING_PRICE_BUSINESS`, `BILLING_PRICE_PRO` | Monthly plan prices in DKK excl. VAT (defaults 149 / 349 / 799 are placeholders) |
| `ECONOMIC_APP_SECRET_TOKEN`, `ECONOMIC_INSTALLATION_URL`, `ACCOUNTING_ENCRYPTION_KEY` | Only for sending Z-reports to e-conomic; leave empty to switch it off |
| `DINERO_CLIENT_ID`, `DINERO_CLIENT_SECRET` (+ `ACCOUNTING_ENCRYPTION_KEY`, optional `DINERO_REDIRECT_URI`) | Only for sending Z-reports to Dinero (Visma Connect app); leave empty to switch it off |
| `TRUST_PROXY` | Number of proxies in front of the API (per-IP rate limits) |

`NODE_ENV` defaults to **production** when unset. Development behaviour has to be switched on explicitly.

## Not included yet

- **Real card payments:** `PAYMENT_PROVIDER` has only the simulator. In production it allows training card sales only.
- **The official SAF-T Cash Register XSD:** add it to `compliance/saft/`.
- **A till (POS) app:** it would use the device API.
