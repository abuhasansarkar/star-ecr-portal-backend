CREATE EXTENSION IF NOT EXISTS "pgcrypto";--> statement-breakpoint
CREATE TABLE "skat_electronic_journal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_event_id" uuid NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"staff_user_id" uuid,
	"event_sequence_number" bigint NOT NULL,
	"event_number_formatted" varchar(36) NOT NULL,
	"event_type" varchar(40) NOT NULL,
	"ecr_event_at" timestamp with time zone NOT NULL,
	"synced_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"event_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"signature" text NOT NULL,
	"previous_signature" text NOT NULL,
	"certificate_serial_number" varchar(128) NOT NULL,
	"software_version" varchar(50) NOT NULL,
	CONSTRAINT "skat_electronic_journal_client_event_id_key" UNIQUE("client_event_id"),
	CONSTRAINT "uq_skat_ej_device_seq" UNIQUE("device_id","event_sequence_number"),
	CONSTRAINT "skat_electronic_journal_event_type_check" CHECK (event_type IN ('NO_SALE_DRAWER_OPEN', 'VOID_TRANSACTION', 'PRICE_OVERRIDE', 'MANUAL_DISCOUNT', 'RECEIPT_REPRINT', 'X_REPORT', 'TRAINING_MODE_ON', 'TRAINING_MODE_OFF', 'OFFLINE_MODE_START', 'OFFLINE_MODE_END', 'SYSTEM_CLOCK_CHANGE', 'REGISTER_STARTUP', 'REGISTER_SHUTDOWN'))
);
--> statement-breakpoint
CREATE TABLE "skat_fiscal_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"device_id" uuid,
	"actor_user_id" text,
	"audit_category" varchar(40) NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"certificate_serial_number" varchar(128),
	"certificate_public_key_pem" text,
	"certificate_valid_from" timestamp with time zone,
	"certificate_valid_to" timestamp with time zone,
	"merchant_cvr" varchar(20),
	"merchant_company_name" varchar(255),
	"branch_address_snapshot" jsonb,
	"audit_details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "skat_fiscal_audit_logs_audit_category_check" CHECK (audit_category IN ('CERTIFICATE_REGISTERED', 'CERTIFICATE_ROTATED', 'MERCHANT_CVR_SNAPSHOT', 'REGISTER_INITIALIZED', 'SOFTWARE_VERSION_UPDATE', 'TAX_RATE_CONFIG_CHANGE', 'SIGNATURE_CHAIN_GAP_ALERT'))
);
--> statement-breakpoint
CREATE TABLE "skat_transaction_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transaction_id" uuid NOT NULL,
	"line_number" integer NOT NULL,
	"line_type" varchar(20) NOT NULL,
	"product_id" uuid,
	"product_code" varchar(64) NOT NULL,
	"product_name" varchar(255) NOT NULL,
	"revenue_account_code" varchar(32) NOT NULL,
	"quantity" numeric(14, 4) NOT NULL,
	"unit_price" numeric(14, 4) NOT NULL,
	"is_tax_inclusive" boolean DEFAULT true NOT NULL,
	"tax_code" varchar(10) NOT NULL,
	"vat_rate" numeric(6, 4) NOT NULL,
	"discount_amount" numeric(14, 4) DEFAULT '0.0000' NOT NULL,
	"line_net_amount" numeric(14, 4) NOT NULL,
	"line_vat_amount" numeric(14, 4) NOT NULL,
	"line_gross_amount" numeric(14, 4) NOT NULL,
	CONSTRAINT "uq_skat_line_tx_num" UNIQUE("transaction_id","line_number"),
	CONSTRAINT "skat_transaction_lines_line_type_check" CHECK (line_type IN ('SALE', 'RETURN', 'DISCOUNT', 'DEPOSIT'))
);
--> statement-breakpoint
CREATE TABLE "skat_transaction_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transaction_id" uuid NOT NULL,
	"payment_sequence" integer DEFAULT 1 NOT NULL,
	"payment_method_id" uuid,
	"payment_method_code" varchar(50) NOT NULL,
	"payment_type_saft_code" varchar(20) NOT NULL,
	"currency_code" char(3) DEFAULT 'DKK' NOT NULL,
	"amount" numeric(14, 4) NOT NULL,
	"tendered_amount" numeric(14, 4) NOT NULL,
	"change_amount" numeric(14, 4) DEFAULT '0.0000' NOT NULL,
	"rounding_amount" numeric(14, 4) DEFAULT '0.0000' NOT NULL,
	"external_reference" varchar(128),
	"payment_intent_id" varchar(128),
	CONSTRAINT "uq_skat_pay_tx_seq" UNIQUE("transaction_id","payment_sequence"),
	CONSTRAINT "skat_transaction_payments_payment_type_saft_code_check" CHECK (payment_type_saft_code IN ('CASH', 'CARD', 'MOBILE', 'VOUCHER', 'OTHER'))
);
--> statement-breakpoint
CREATE TABLE "skat_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_transaction_id" uuid NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"staff_user_id" uuid,
	"shift_id" uuid,
	"staff_session_id" uuid,
	"customer_id" uuid,
	"customer_reference" varchar(100),
	"sequence_number" bigint NOT NULL,
	"receipt_number" varchar(36) NOT NULL,
	"z_report_number" bigint NOT NULL,
	"transaction_type" varchar(20) NOT NULL,
	"is_training" boolean DEFAULT false NOT NULL,
	"ecr_transaction_at" timestamp with time zone NOT NULL,
	"synced_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"currency_code" char(3) DEFAULT 'DKK' NOT NULL,
	"total_net_amount" numeric(14, 4) NOT NULL,
	"total_vat_amount" numeric(14, 4) NOT NULL,
	"total_gross_amount" numeric(14, 4) NOT NULL,
	"signature" text NOT NULL,
	"previous_signature" text NOT NULL,
	"signature_algorithm" varchar(50) DEFAULT 'SHA256withRSA' NOT NULL,
	"certificate_serial_number" varchar(128) NOT NULL,
	"software_version" varchar(50) NOT NULL,
	CONSTRAINT "skat_transactions_client_transaction_id_key" UNIQUE("client_transaction_id"),
	CONSTRAINT "uq_skat_tx_device_seq" UNIQUE("device_id","sequence_number"),
	CONSTRAINT "uq_skat_tx_device_receipt" UNIQUE("device_id","receipt_number"),
	CONSTRAINT "skat_transactions_transaction_type_check" CHECK (transaction_type IN ('SALE', 'RETURN', 'TRAINING', 'COPY'))
);
--> statement-breakpoint
CREATE TABLE "skat_z_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_z_report_id" uuid NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"staff_user_id" uuid,
	"z_report_number" bigint NOT NULL,
	"z_report_formatted" varchar(36) NOT NULL,
	"period_start_at" timestamp with time zone NOT NULL,
	"period_end_at" timestamp with time zone NOT NULL,
	"ecr_generated_at" timestamp with time zone NOT NULL,
	"synced_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"start_transaction_seq" bigint,
	"end_transaction_seq" bigint,
	"transaction_count" integer DEFAULT 0 NOT NULL,
	"return_count" integer DEFAULT 0 NOT NULL,
	"void_count" integer DEFAULT 0 NOT NULL,
	"drawer_open_count" integer DEFAULT 0 NOT NULL,
	"period_net_sales" numeric(14, 4) NOT NULL,
	"period_vat_sales" numeric(14, 4) NOT NULL,
	"period_gross_sales" numeric(14, 4) NOT NULL,
	"period_gross_returns" numeric(14, 4) DEFAULT '0.0000' NOT NULL,
	"period_rounding_total" numeric(14, 4) DEFAULT '0.0000' NOT NULL,
	"grand_total_gross_sales" numeric(16, 4) NOT NULL,
	"grand_total_gross_returns" numeric(16, 4) NOT NULL,
	"grand_total_net_cumulative" numeric(16, 4) NOT NULL,
	"vat_breakdown" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"payment_breakdown" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cash_drawer_summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"signature" text NOT NULL,
	"previous_signature" text NOT NULL,
	"certificate_serial_number" varchar(128) NOT NULL,
	"software_version" varchar(50) NOT NULL,
	CONSTRAINT "skat_z_reports_client_z_report_id_key" UNIQUE("client_z_report_id"),
	CONSTRAINT "uq_skat_z_device_num" UNIQUE("device_id","z_report_number")
);
--> statement-breakpoint
ALTER TABLE "pos_registers" ADD COLUMN "register_prefix" varchar(20);--> statement-breakpoint
ALTER TABLE "skat_transaction_lines" ADD CONSTRAINT "skat_transaction_lines_transaction_id_skat_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."skat_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skat_transaction_payments" ADD CONSTRAINT "skat_transaction_payments_transaction_id_skat_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."skat_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_skat_ej_branch_date" ON "skat_electronic_journal" USING btree ("branch_id","ecr_event_at");--> statement-breakpoint
CREATE INDEX "idx_skat_audit_merchant_date" ON "skat_fiscal_audit_logs" USING btree ("merchant_id","recorded_at");--> statement-breakpoint
CREATE INDEX "idx_skat_lines_tx_id" ON "skat_transaction_lines" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "idx_skat_payments_tx_id" ON "skat_transaction_payments" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "idx_skat_tx_branch_date" ON "skat_transactions" USING btree ("branch_id","ecr_transaction_at");--> statement-breakpoint
CREATE INDEX "idx_skat_tx_device_z" ON "skat_transactions" USING btree ("device_id","z_report_number");--> statement-breakpoint
CREATE INDEX "idx_skat_z_branch_date" ON "skat_z_reports" USING btree ("branch_id","ecr_generated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_registers_merchant_prefix_idx" ON "pos_registers" USING btree ("merchant_id","register_prefix");--> statement-breakpoint
-- Existing registers get a receipt prefix (ECR1, ECR2, ... per merchant, oldest first).
UPDATE "pos_registers" r
SET "register_prefix" = 'ECR' || n.rn
FROM (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY merchant_id ORDER BY created_at, id) AS rn FROM "pos_registers"
) n
WHERE n.id = r.id;--> statement-breakpoint
-- SKAT append-only requirement: no UPDATE or DELETE on any of the six fiscal tables.
CREATE OR REPLACE FUNCTION enforce_skat_immutability() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SKAT Compliance Violation: Table % is strictly append-only. UPDATE and DELETE operations are prohibited.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_immutable_skat_transactions BEFORE UPDATE OR DELETE ON "skat_transactions"
  FOR EACH ROW EXECUTE FUNCTION enforce_skat_immutability();--> statement-breakpoint
CREATE TRIGGER trg_immutable_skat_transaction_lines BEFORE UPDATE OR DELETE ON "skat_transaction_lines"
  FOR EACH ROW EXECUTE FUNCTION enforce_skat_immutability();--> statement-breakpoint
CREATE TRIGGER trg_immutable_skat_transaction_payments BEFORE UPDATE OR DELETE ON "skat_transaction_payments"
  FOR EACH ROW EXECUTE FUNCTION enforce_skat_immutability();--> statement-breakpoint
CREATE TRIGGER trg_immutable_skat_electronic_journal BEFORE UPDATE OR DELETE ON "skat_electronic_journal"
  FOR EACH ROW EXECUTE FUNCTION enforce_skat_immutability();--> statement-breakpoint
CREATE TRIGGER trg_immutable_skat_z_reports BEFORE UPDATE OR DELETE ON "skat_z_reports"
  FOR EACH ROW EXECUTE FUNCTION enforce_skat_immutability();--> statement-breakpoint
CREATE TRIGGER trg_immutable_skat_fiscal_audit_logs BEFORE UPDATE OR DELETE ON "skat_fiscal_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION enforce_skat_immutability();
