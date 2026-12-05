ALTER TABLE "electronic_journal_events" DROP CONSTRAINT "electronic_journal_events_merchant_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "electronic_journal_events" DROP CONSTRAINT "electronic_journal_events_branch_id_branches_id_fk";
--> statement-breakpoint
ALTER TABLE "electronic_journal_events" DROP CONSTRAINT "electronic_journal_events_device_id_pos_registers_id_fk";
--> statement-breakpoint
ALTER TABLE "electronic_journal_events" DROP CONSTRAINT "electronic_journal_events_staff_user_id_pos_staff_accounts_id_fk";
--> statement-breakpoint
ALTER TABLE "electronic_journal_events" DROP CONSTRAINT "electronic_journal_events_staff_session_id_pos_staff_sessions_id_fk";
--> statement-breakpoint
ALTER TABLE "electronic_journal_events" DROP CONSTRAINT "electronic_journal_events_transaction_id_pos_transactions_id_fk";
--> statement-breakpoint
ALTER TABLE "pos_transactions" DROP CONSTRAINT "pos_transactions_merchant_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "saft_exports" DROP CONSTRAINT "saft_exports_merchant_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "transaction_lines" DROP CONSTRAINT "transaction_lines_merchant_id_user_id_fk";
--> statement-breakpoint
DROP INDEX "pos_transactions_merchant_receipt_idx";--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD COLUMN "chain_seq" integer;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD COLUMN "prev_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD COLUMN "hash" varchar(64);--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD COLUMN "failed_login_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "rounding_ore" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "client_transaction_id" varchar(64);--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_device_id_pos_registers_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."pos_registers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_staff_user_id_pos_staff_accounts_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."pos_staff_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_staff_session_id_pos_staff_sessions_id_fk" FOREIGN KEY ("staff_session_id") REFERENCES "public"."pos_staff_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_transaction_id_pos_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."pos_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD CONSTRAINT "pos_transactions_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saft_exports" ADD CONSTRAINT "saft_exports_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_lines" ADD CONSTRAINT "transaction_lines_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ej_events_merchant_chain_idx" ON "electronic_journal_events" USING btree ("merchant_id","chain_seq") WHERE chain_seq IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pos_transactions_merchant_client_tx_idx" ON "pos_transactions" USING btree ("merchant_id","client_transaction_id") WHERE client_transaction_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pos_transactions_merchant_receipt_idx" ON "pos_transactions" USING btree ("merchant_id","is_training","receipt_number");--> statement-breakpoint
-- Fiscal immutability: sales, lines, payments and the electronic journal are append-only.
-- The only permitted change is flagging a completed sale as refunded (the refund itself is a new row).
CREATE OR REPLACE FUNCTION starpay_pos_transactions_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'append-only: fiscal table % cannot be deleted from', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'completed' AND NEW.status = 'refunded'
     AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'append-only: fiscal table % only allows completed -> refunded status changes', TG_TABLE_NAME USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION starpay_append_only_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: fiscal table % cannot be modified', TG_TABLE_NAME USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS pos_transactions_append_only ON "pos_transactions";
--> statement-breakpoint
CREATE TRIGGER pos_transactions_append_only BEFORE UPDATE OR DELETE ON "pos_transactions"
  FOR EACH ROW EXECUTE FUNCTION starpay_pos_transactions_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS transaction_lines_append_only ON "transaction_lines";
--> statement-breakpoint
CREATE TRIGGER transaction_lines_append_only BEFORE UPDATE OR DELETE ON "transaction_lines"
  FOR EACH ROW EXECUTE FUNCTION starpay_append_only_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS transaction_payments_append_only ON "transaction_payments";
--> statement-breakpoint
CREATE TRIGGER transaction_payments_append_only BEFORE UPDATE OR DELETE ON "transaction_payments"
  FOR EACH ROW EXECUTE FUNCTION starpay_append_only_guard();
--> statement-breakpoint
DROP TRIGGER IF EXISTS electronic_journal_events_append_only ON "electronic_journal_events";
--> statement-breakpoint
CREATE TRIGGER electronic_journal_events_append_only BEFORE UPDATE OR DELETE ON "electronic_journal_events"
  FOR EACH ROW EXECUTE FUNCTION starpay_append_only_guard();
--> statement-breakpoint
-- Remove whitelist entries that older builds auto-seeded at startup (incl. an address on a third-party domain).
DELETE FROM "crypto_whitelist"
WHERE (email = 'merchant@binance.com' AND notes = 'Pre-approved crypto merchant')
   OR (email = 'crypto@starpay.com' AND notes = 'Default authorized crypto merchant');
