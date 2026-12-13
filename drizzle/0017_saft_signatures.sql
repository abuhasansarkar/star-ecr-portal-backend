CREATE TABLE "saft_certificates" (
	"key_version" varchar(50) PRIMARY KEY NOT NULL,
	"certificate_pem" text NOT NULL,
	"fingerprint" varchar(128) NOT NULL,
	"is_development_key" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_register_id" varchar(100);--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_chain_seq" integer;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_nr" varchar(36);--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_trans_type" varchar(36);--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_emp_id" varchar(36);--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_trans_date" varchar(10);--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_trans_time" varchar(8);--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_signed_data" text;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_signature" text;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD COLUMN "saft_key_version" varchar(50);--> statement-breakpoint
CREATE UNIQUE INDEX "pos_transactions_saft_chain_idx" ON "pos_transactions" USING btree ("merchant_id","saft_register_id","saft_chain_seq") WHERE saft_chain_seq IS NOT NULL;--> statement-breakpoint
-- SAF-T signing certificates are fiscal records: never changed or removed once used.
CREATE TRIGGER saft_certificates_append_only BEFORE UPDATE OR DELETE ON "saft_certificates"
  FOR EACH ROW EXECUTE FUNCTION starpay_append_only_guard();
