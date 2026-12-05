CREATE TABLE "cvr_verifications" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"cvr" varchar(8) NOT NULL,
	"sent_to" varchar(255) NOT NULL,
	"code_hash" varchar(64) NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "z_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"device_id" uuid,
	"scope_key" varchar(64) NOT NULL,
	"z_number" integer NOT NULL,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone NOT NULL,
	"receipt_watermark" integer NOT NULL,
	"training_watermark" integer NOT NULL,
	"from_receipt_number" integer,
	"to_receipt_number" integer,
	"transaction_count" integer NOT NULL,
	"sale_count" integer NOT NULL,
	"refund_count" integer NOT NULL,
	"gross_sales_ore" bigint NOT NULL,
	"refunds_ore" bigint NOT NULL,
	"net_ore" bigint NOT NULL,
	"vat_ore" bigint NOT NULL,
	"gross_ore" bigint NOT NULL,
	"rounding_ore" bigint NOT NULL,
	"training_count" integer NOT NULL,
	"training_gross_ore" bigint NOT NULL,
	"vat_breakdown" text NOT NULL,
	"payment_breakdown" text NOT NULL,
	"grand_total_sales_ore" bigint NOT NULL,
	"grand_total_refunds_ore" bigint NOT NULL,
	"grand_total_ore" bigint NOT NULL,
	"prev_hash" varchar(64) NOT NULL,
	"hash" varchar(64) NOT NULL,
	"generated_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "cvrVerifiedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "cvrVerificationMethod" varchar(20);--> statement-breakpoint
ALTER TABLE "cvr_verifications" ADD CONSTRAINT "cvr_verifications_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "z_reports" ADD CONSTRAINT "z_reports_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "z_reports" ADD CONSTRAINT "z_reports_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "z_reports" ADD CONSTRAINT "z_reports_device_id_pos_registers_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."pos_registers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "z_reports" ADD CONSTRAINT "z_reports_generated_by_user_id_user_id_fk" FOREIGN KEY ("generated_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cvr_verifications_user_idx" ON "cvr_verifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "z_reports_merchant_scope_number_idx" ON "z_reports" USING btree ("merchant_id","scope_key","z_number");--> statement-breakpoint
CREATE INDEX "z_reports_merchant_created_idx" ON "z_reports" USING btree ("merchant_id","created_at");--> statement-breakpoint
-- Z-reports are fiscal records: never updated or deleted (same guard as the journal).
DROP TRIGGER IF EXISTS z_reports_append_only ON "z_reports";
--> statement-breakpoint
CREATE TRIGGER z_reports_append_only BEFORE UPDATE OR DELETE ON "z_reports"
  FOR EACH ROW EXECUTE FUNCTION starpay_append_only_guard();
--> statement-breakpoint
-- Grandfather accounts that completed onboarding before CVR ownership verification existed.
UPDATE "user"
SET "cvrVerifiedAt" = CURRENT_TIMESTAMP,
    "cvrVerificationMethod" = CASE WHEN cvr = '00000000' THEN 'whitelist' ELSE 'legacy' END
WHERE cvr IS NOT NULL AND "cvrVerifiedAt" IS NULL;
