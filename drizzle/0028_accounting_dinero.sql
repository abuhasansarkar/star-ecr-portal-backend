-- Dinero (Visma) as a second bookkeeping system. A merchant uses one of them at a time.
-- e-conomic rows keep working unchanged: every new column has a default or may be empty.

ALTER TABLE accounting_connections ADD COLUMN provider varchar(16) NOT NULL DEFAULT 'economic' CHECK (provider IN ('economic','dinero'));
--> statement-breakpoint
-- Dinero signs in with OAuth: grant_token_encrypted holds the refresh token (a year), these the access token (about an hour).
-- agreement_number holds Dinero's organization id.
ALTER TABLE accounting_connections ADD COLUMN access_token_encrypted text;
--> statement-breakpoint
ALTER TABLE accounting_connections ADD COLUMN access_token_expires_at timestamptz;
--> statement-breakpoint
ALTER TABLE accounting_connect_requests ADD COLUMN provider varchar(16) NOT NULL DEFAULT 'economic' CHECK (provider IN ('economic','dinero'));
--> statement-breakpoint
-- Dinero: the sha256 of the OAuth state, so the answer can be matched to the person who started.
ALTER TABLE accounting_connect_requests ADD COLUMN state_hash varchar(64);
--> statement-breakpoint
-- Dinero: one login can open several companies. Until one is chosen, the tokens (encrypted) and the list wait here.
ALTER TABLE accounting_connect_requests ADD COLUMN pending_tokens_encrypted text;
--> statement-breakpoint
ALTER TABLE accounting_connect_requests ADD COLUMN organizations jsonb;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN provider varchar(16) NOT NULL DEFAULT 'economic' CHECK (provider IN ('economic','dinero'));
--> statement-breakpoint
-- Dinero's id (guid) of the draft voucher.
ALTER TABLE accounting_deliveries ADD COLUMN external_id varchar(64);
--> statement-breakpoint
-- Dinero has no journals.
ALTER TABLE accounting_deliveries ALTER COLUMN journal_number DROP NOT NULL;
--> statement-breakpoint
-- "unknown": Dinero has no idempotency key and no way to search drafts, so when an answer is lost nobody can
-- tell whether the voucher exists. Such a report waits for a person to look in Dinero; it is never retried by itself.
ALTER TABLE accounting_deliveries DROP CONSTRAINT accounting_deliveries_status_check;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD CONSTRAINT accounting_deliveries_status_check CHECK (status IN ('sending','sent','retry','failed','unknown'));
--> statement-breakpoint
-- Still one delivery per report and set of books; an e-conomic agreement and a Dinero company may share a number.
ALTER TABLE accounting_deliveries DROP CONSTRAINT accounting_deliveries_z_report_id_agreement_number_key;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD CONSTRAINT accounting_deliveries_z_report_provider_agreement_key UNIQUE (z_report_id, provider, agreement_number);
