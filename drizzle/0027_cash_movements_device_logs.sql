-- Cash in / cash out at the till, and diagnostic logs sent by tills. Additive only.

-- Money put into or taken out of a drawer outside a sale (float top-up, bank drop, small purchase).
-- Fiscal: append-only like receipts, and numbered without gaps per merchant under the receipt lock,
-- so a Z-report can say exactly which movements it covers (z_reports.cash_movement_watermark).
CREATE TABLE cash_movements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 merchant_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
 movement_number integer NOT NULL,
 shift_id uuid NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
 branch_id uuid REFERENCES branches(id) ON DELETE RESTRICT,
 device_id uuid REFERENCES pos_registers(id) ON DELETE RESTRICT,
 staff_user_id uuid REFERENCES pos_staff_accounts(id) ON DELETE RESTRICT,
 staff_session_id uuid,
 -- The portal user who recorded it (owner or team member); null when a till did.
 actor_user_id text,
 type varchar(10) NOT NULL CHECK (type IN ('cash_in', 'cash_out')),
 amount_ore integer NOT NULL CHECK (amount_ore > 0),
 reason varchar(200) NOT NULL,
 -- Set by the till when it creates the movement, so a resend after a lost answer is not booked twice.
 client_movement_id varchar(64),
 -- When it happened on the till (it may be sent later, after being offline).
 occurred_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX cash_movements_merchant_number_idx ON cash_movements (merchant_id, movement_number);
--> statement-breakpoint
CREATE UNIQUE INDEX cash_movements_merchant_client_idx ON cash_movements (merchant_id, client_movement_id) WHERE client_movement_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX cash_movements_shift_idx ON cash_movements (shift_id);
--> statement-breakpoint
CREATE TRIGGER cash_movements_append_only BEFORE UPDATE OR DELETE ON cash_movements
  FOR EACH ROW EXECUTE FUNCTION starpay_append_only_guard();
--> statement-breakpoint
-- What a Z-report counted. Null on reports made before this migration; those keep their original hash.
ALTER TABLE z_reports
  ADD COLUMN cash_movement_watermark integer,
  ADD COLUMN cash_movement_count integer,
  ADD COLUMN cash_in_ore bigint,
  ADD COLUMN cash_out_ore bigint;
--> statement-breakpoint
-- Diagnostic logs from tills (errors, warnings, app events), for support. Not fiscal: the signed
-- journal is skat_journal_events. Kept 30 days (background job).
CREATE TABLE device_logs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 merchant_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 register_id uuid NOT NULL REFERENCES pos_registers(id) ON DELETE CASCADE,
 device_token_id uuid REFERENCES pos_device_tokens(id) ON DELETE SET NULL,
 client_log_id varchar(64),
 level varchar(8) NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
 tag varchar(60),
 message varchar(2000) NOT NULL,
 context jsonb,
 app_version varchar(50),
 logged_at timestamptz NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX device_logs_register_client_idx ON device_logs (register_id, client_log_id) WHERE client_log_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX device_logs_register_logged_idx ON device_logs (register_id, logged_at DESC);
--> statement-breakpoint
CREATE INDEX device_logs_received_idx ON device_logs (received_at);
