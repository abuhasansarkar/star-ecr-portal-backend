# StarPay Backend API

StarPay Backend API built with **Express 5**, **Better Auth**, **PostgreSQL**, and the official Danish Business Authority (**Erhvervsstyrelsen Virk**) CVR API.

---

## 🚀 Features

- **Authentication via Better Auth**:
  - Google OAuth sign-in (`/api/auth/sign-in/social`)
  - Email & Password sign-in (`/api/auth/sign-in/email`)
  - Email OTP Verification (`/api/auth/email-otp/verify-email` & `/api/v1/auth/otp/verify`)
  - Forgot Password with OTP (`/api/auth/email-otp/reset-password` & `/api/v1/auth/password/reset-with-otp`)
  - Session verification (`/api/auth/get-session` & `/api/v1/auth/me`)
- **Official Danish CVR Lookup (`/api/v1/cvr/lookup`)**:
  - Powered by official Erhvervsstyrelsen Virk API: `http://distribution.virk.dk/cvr-permanent/virksomhed/_search`
  - Authenticated via official system-to-system credentials.
  - Auto-fetches Company Name, Address Street, Number, Postal Code, and City.
- **Crypto-Only Merchant Flow (CVR `00000000`)**:
  - When CVR is `00000000`, the company registry lookup is bypassed.
  - Only pre-approved emails on the `crypto_whitelist` table in PostgreSQL are permitted to register.
  - Generates and dispatches a 6-digit OTP to the registrant's email.
- **Email Delivery (Google Gmail SMTP)**:
  - Native Gmail SMTP support with Google App Passwords.
  - Dev console logging of OTP codes when running without email credentials.
- **Database Engine**:
  - Dedicated **PostgreSQL** database connection via `pg.Pool`.
- **Security & Reliability**:
  - Layered controller-service architecture.
  - Strict CORS with credentials for Next.js frontend (`http://localhost:3000`).
  - Request stream protection: Better Auth catch-all mounted before `express.json()`.
  - Rate limiting on sensitive endpoints.
  - Zod validation and centralized error handling.

---

## 🛠️ Getting Started

### 1. Requirements
- Node.js 18+ (tested on Node 20+)
- PostgreSQL 14+ (running locally on port 5432)

### 2. Environment Variables
Configure your `.env` file based on `.env.example`:

```env
PORT=5000
NODE_ENV=development
CLIENT_URL=http://localhost:3000

# PostgreSQL Database Connection
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/starpay

BETTER_AUTH_SECRET=your_32_character_secret_key
BETTER_AUTH_URL=http://localhost:5000

# Official Danish Virk CVR API
CVR_API_BASE_URL=http://distribution.virk.dk
CVR_API_USER=your_virk_username
CVR_API_PASSWORD=your_virk_password
CVR_API_TOKEN=

# Google Gmail SMTP
GMAIL_USER=your_gmail@gmail.com
GMAIL_APP_PASSWORD=your_16_char_google_app_password
EMAIL_FROM=noreply@starpay.com
```

### 3. Database Management & Drizzle Schema Migrations
The database schema is fully managed via **Drizzle ORM** with PostgreSQL.

```bash
# Push schema directly to database
npm run db:push

# Generate migration SQL files
npm run db:generate

# Launch Drizzle Studio web GUI
npm run db:studio

# Check schema sync status
npm run db:introspect
```

> **Migrations are required.** The API refuses to start until `npm run db:migrate` has applied
> every migration (including `0006_audit_hardening`, which adds append-only triggers on fiscal
> tables). Schema changes are no longer made at app startup.

### 4. Start Development Server
```bash
npm run dev
```

### 5. 🐳 Running with Docker (Recommended)
You can start both PostgreSQL and the StarPay API in isolated containers with a single command:

```bash
# Build and start all services (PostgreSQL + StarPay API)
npm run docker:up

# Run Better Auth database migrations inside container
npm run docker:migrate

# Follow API logs
npm run docker:logs

# Stop all containers
npm run docker:down
```

### 6. Run Verification Tests
```bash
npm test
```

---

## 📡 Key API Endpoints

### 1. CVR Lookup
- **`GET /api/v1/cvr/lookup?cvr={8-digit-cvr}`**
  - Standard CVR: Queries `http://distribution.virk.dk/cvr-permanent/virksomhed/_search` and returns:
    ```json
    {
      "isCryptoOnly": false,
      "cvr": "37990485",
      "companyName": "Worksome ApS",
      "addressStreet": "Dampfærgevej",
      "addressNumber": "9",
      "postCode": "2100",
      "city": "København Ø",
      "registeredEmail": "accounting@worksome.com"
    }
    ```
  - Crypto CVR (`00000000`): Returns `{ isCryptoOnly: true, cvr: "00000000", message: "Crypto-only bypass active" }`

### 2. Merchant Registration
- **`POST /api/v1/auth/signup-merchant`**
  - Body:
    ```json
    {
      "email": "merchant@domain.com",
      "password": "StrongPassword123!",
      "name": "Contact Name",
      "cvr": "37990485",
      "companyName": "Worksome ApS",
      "addressStreet": "Dampfærgevej",
      "addressNumber": "9",
      "postCode": "2100",
      "city": "København Ø"
    }
    ```
  - For Crypto-Only (`cvr: "00000000"`):
    ```json
    {
      "email": "crypto@starpay.com",
      "password": "StrongPassword123!",
      "name": "Crypto Merchant Lead",
      "cvr": "00000000"
    }
    ```
    *(Email must exist in the PostgreSQL `crypto_whitelist` table, otherwise returns 403 Forbidden).*

### 3. OTP Verification & Password Reset
- **`POST /api/v1/auth/otp/send`**
  - Body: `{ "email": "user@example.com", "type": "email-verification" | "forget-password" | "sign-in" }`
- **`POST /api/v1/auth/otp/verify`**
  - Body: `{ "email": "user@example.com", "otp": "123456" }`
- **`POST /api/v1/auth/password/reset-with-otp`**
  - Body: `{ "email": "user@example.com", "otp": "123456", "password": "NewSecurePassword!" }`

### 4. Crypto Whitelist Management
- **`GET /api/v1/auth/crypto-whitelist/check?email={email}`**
- **`GET /api/v1/auth/crypto-whitelist`**
- **`POST /api/v1/auth/crypto-whitelist`**
  - Body: `{ "email": "merchant@crypto.com", "merchantName": "Crypto Merchant Ltd", "notes": "Approved" }`

### 5. Better Auth Native Routes
All standard Better Auth endpoints are mounted at `/api/auth/*`:
- `POST /api/auth/sign-in/email`
- `POST /api/auth/sign-in/social`
- `POST /api/auth/sign-out`
- `GET /api/auth/get-session`

---

## 🔒 Integrity & Security Rules

- **Merchant identity fields are server-controlled.** `cvr`, company/address fields and `isCryptoOnly`
  are `input: false` in Better Auth, so they can't be set or changed via `/api/auth/*`. Better Auth's raw
  `POST /api/auth/sign-up/email` is disabled; use `POST /api/v1/auth/signup-merchant`.
- **Idempotent sales.** Send a client-generated `clientTransactionId` (body) or `Idempotency-Key`
  (header) with `POST /api/v1/transactions`. A retry with the same key returns the original sale with
  HTTP 200 instead of creating a duplicate.
- **Catalog VAT is authoritative.** Sale lines that reference a `productId` cannot override `vatRate` /
  `isTaxInclusive`. Changing a tax record's rate updates every linked product (and syncs it to POS).
- **Danish cash rounding.** All-cash sales are rounded to the nearest 50 øre; the difference is stored in
  `rounding` and `amountDue = grossAmount + rounding`.
- **Training receipts** have their own receipt sequence, separate from real receipts.
- **POS staff permissions are deny-by-default.** A role must explicitly grant `sale`, `refund`,
  `discount` or `shiftClose` (`true`). Staff without a role are refused. Failed-PIN lockout is stored in
  the database (5 attempts → 15 minutes).
- **Fiscal records are append-only.** Database triggers block UPDATE/DELETE on sales, lines, payments
  and the electronic journal (only `completed → refunded` is allowed). Merchants, branches and registers
  with fiscal history cannot be deleted; deactivate them instead.
- **Hash-chained electronic journal.** Every event stores `chain_seq`, `prev_hash` and a SHA-256 `hash`.
  Check integrity with `GET /api/v1/compliance/journal/verify`.
- **Configuration audit log** covers products, categories, taxes, revenue accounts, branches, POS
  roles, staff accounts, payment methods and registers (password hashes are never logged).

### New environment variables
| Variable | Default | Purpose |
|---|---|---|
| `NODE_ENV` | `production` when unset | Fail-safe: development behaviour must be opted into |
| `TRUST_PROXY` | `0` | Reverse-proxy hops to trust for client IPs (set `1` behind one LB/Nginx) |
| `SAFT_STORAGE_DIR` | `./storage/saft-exports` | Persistent, writable directory for SAF-T XML files |

