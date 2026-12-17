-- Accounting integrations (e-conomic): Z-reports sent as draft vouchers. Additive only.

-- One connection per merchant. The grant token opens the merchant's books, so only its encrypted form is stored.
CREATE TABLE accounting_connections (
 merchant_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
 status varchar(16) NOT NULL CHECK (status IN ('active','revoked','disconnected')),
 agreement_number integer NOT NULL,
 company_name varchar(255) NOT NULL DEFAULT '',
 company_cvr varchar(32),
 grant_token_encrypted text,
 mapping jsonb,
 connected_by text,
 connected_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 -- "revoked" keeps the token: e-conomic gives the same answer when StarPay's own app token is wrong, and then
 -- every merchant would otherwise have to connect again.
 CHECK ((status = 'disconnected') = (grant_token_encrypted IS NULL))
);
--> statement-breakpoint
-- Who pressed "Connect" and until when the answer from e-conomic is accepted. Without a row the token
-- that arrives on the callback address is ignored, so nobody can attach their own books to a merchant.
CREATE TABLE accounting_connect_requests (
 actor_user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
 merchant_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 expires_at timestamptz NOT NULL
);
--> statement-breakpoint
-- One row per Z-report and e-conomic agreement: the unique key is what stops a report being booked twice.
CREATE TABLE accounting_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 merchant_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
 z_report_id uuid NOT NULL REFERENCES z_reports(id) ON DELETE RESTRICT,
 agreement_number integer NOT NULL,
 status varchar(16) NOT NULL CHECK (status IN ('sending','sent','retry','failed')),
 reference varchar(40) NOT NULL,
 journal_number integer NOT NULL,
 payload jsonb NOT NULL,
 idempotency_key uuid NOT NULL,
 key_created_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 1,
 claimed_at timestamptz NOT NULL DEFAULT now(),
 next_attempt_at timestamptz,
 voucher_number integer,
 last_error text,
 sent_by text,
 sent_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (z_report_id, agreement_number)
);
--> statement-breakpoint
CREATE INDEX accounting_deliveries_merchant ON accounting_deliveries(merchant_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX accounting_deliveries_due ON accounting_deliveries(next_attempt_at) WHERE status IN ('retry','sending');
