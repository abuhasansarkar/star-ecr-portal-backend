-- Bookkeeping, second step: more financial events, a Bilag (PDF) on every voucher, booking and checking the booking,
-- automatic sending, closed periods, and corrections. Shared by every bookkeeping system (e-conomic first).
-- Rows that exist keep working: every new column has a default or may be empty, and old rows count as finished drafts.

-- { autoSend, autoSendFrom, bookingMode: 'draft' | 'book', inventory, inventoryFrom }
ALTER TABLE accounting_connections ADD COLUMN settings jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint

-- What a voucher is made from: a Z-report, or one day of stock adjustments (waste, counts) when the portal manages stock.
ALTER TABLE accounting_deliveries ADD COLUMN source_type varchar(20) NOT NULL DEFAULT 'z_report' CHECK (source_type IN ('z_report','inventory_day'));
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN source_key varchar(64);
--> statement-breakpoint
ALTER TABLE accounting_deliveries ALTER COLUMN z_report_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD CONSTRAINT accounting_deliveries_source_check
  CHECK ((source_type = 'z_report') = (z_report_id IS NOT NULL) AND (source_type = 'z_report' OR source_key IS NOT NULL));
--> statement-breakpoint

-- How far a voucher has come: created, Bilag attached, booked, booking checked. 'done' with status 'sent' is finished.
ALTER TABLE accounting_deliveries ADD COLUMN stage varchar(10) NOT NULL DEFAULT 'done' CHECK (stage IN ('create','attach','book','verify','done'));
--> statement-breakpoint
-- Rows that were not finished start again from the voucher itself (it is looked up first); new rows start there too.
UPDATE accounting_deliveries SET stage = 'create' WHERE status <> 'sent';
--> statement-breakpoint
ALTER TABLE accounting_deliveries ALTER COLUMN stage SET DEFAULT 'create';
--> statement-breakpoint
-- 'draft': the accountant books it in the bookkeeping system. 'book': StarPay books it and checks the booking.
ALTER TABLE accounting_deliveries ADD COLUMN booking_mode varchar(8) NOT NULL DEFAULT 'draft' CHECK (booking_mode IN ('draft','book'));
--> statement-breakpoint

-- Corrections. A booked voucher is never changed: a reversal (its lines with the opposite sign) cancels it, and the
-- report is then sent again as a correction with the next revision. A draft is deleted instead and sent again.
ALTER TABLE accounting_deliveries ADD COLUMN kind varchar(12) NOT NULL DEFAULT 'original' CHECK (kind IN ('original','reversal','correction'));
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0);
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN reverses_delivery_id uuid REFERENCES accounting_deliveries(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD CONSTRAINT accounting_deliveries_reversal_check CHECK ((kind = 'reversal') = (reverses_delivery_id IS NOT NULL));
--> statement-breakpoint
-- Set when a later voucher replaced this one (draft deleted, or booked voucher reversed).
ALTER TABLE accounting_deliveries ADD COLUMN superseded_at timestamptz;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN correction_reason text;
--> statement-breakpoint

-- The voucher lines as StarPay made them (the same for every system), so the Bilag shows exactly what was sent.
ALTER TABLE accounting_deliveries ADD COLUMN lines jsonb;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN accounting_year varchar(16);
--> statement-breakpoint
-- entry_date: the date booked. original_date: the day of the sales, when a closed period made the two differ.
ALTER TABLE accounting_deliveries ADD COLUMN entry_date date;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN original_date date;
--> statement-breakpoint
-- The system's own address of the voucher, followed instead of building one.
ALTER TABLE accounting_deliveries ADD COLUMN voucher_link text;
--> statement-breakpoint
-- The system's ids of the voucher's entries (e-conomic: draft entry numbers) and of the uploaded Bilag (Dinero: FileGuid).
ALTER TABLE accounting_deliveries ADD COLUMN external_entry_ids jsonb;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN external_file_id varchar(64);
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN attachment_sha256 varchar(64);
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN attached_at timestamptz;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN booked_at timestamptz;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN verified_at timestamptz;
--> statement-breakpoint
-- What the check of the booked entries found, account by account.
ALTER TABLE accounting_deliveries ADD COLUMN verification jsonb;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD COLUMN book_idempotency_key uuid;
--> statement-breakpoint

-- 'blocked': the period of the sales is closed in the bookkeeping system. A person chooses an open date.
ALTER TABLE accounting_deliveries DROP CONSTRAINT accounting_deliveries_status_check;
--> statement-breakpoint
ALTER TABLE accounting_deliveries ADD CONSTRAINT accounting_deliveries_status_check CHECK (status IN ('sending','sent','retry','failed','unknown','blocked'));
--> statement-breakpoint

-- Still never twice: one row per source, set of books, kind and revision, and only one voucher in force per source.
ALTER TABLE accounting_deliveries DROP CONSTRAINT accounting_deliveries_z_report_provider_agreement_key;
--> statement-breakpoint
CREATE UNIQUE INDEX accounting_deliveries_revision_key
  ON accounting_deliveries (merchant_id, provider, agreement_number, source_type, (COALESCE(z_report_id::text, source_key)), kind, revision);
--> statement-breakpoint
CREATE UNIQUE INDEX accounting_deliveries_current_key
  ON accounting_deliveries (merchant_id, provider, agreement_number, source_type, (COALESCE(z_report_id::text, source_key)))
  WHERE kind <> 'reversal' AND superseded_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX accounting_deliveries_reverses_key ON accounting_deliveries (reverses_delivery_id) WHERE reverses_delivery_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX accounting_deliveries_z_report ON accounting_deliveries (z_report_id) WHERE z_report_id IS NOT NULL;
--> statement-breakpoint

-- Stock movements remember the buy price of the moment, so the cost of goods sold stays right when the price changes.
CREATE INDEX stock_movements_transaction_idx ON stock_movements (transaction_id) WHERE transaction_id IS NOT NULL;
