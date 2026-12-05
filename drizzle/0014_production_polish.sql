ALTER TABLE "crypto_whitelist" ADD COLUMN "country" varchar(2);--> statement-breakpoint
ALTER TABLE "crypto_whitelist" ADD COLUMN "registration_number" varchar(64);--> statement-breakpoint
ALTER TABLE "crypto_whitelist" ADD COLUMN "approved_by_user_id" text;--> statement-breakpoint
ALTER TABLE "crypto_whitelist" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "emailed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "crypto_whitelist" ADD CONSTRAINT "crypto_whitelist_approved_by_user_id_user_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_email_pending_idx" ON "notifications" USING btree ("created_at") WHERE "notifications"."emailed_at" IS NULL;--> statement-breakpoint
-- Alerts created before email delivery existed are treated as already handled (no email burst on deploy).
UPDATE "notifications" SET "emailed_at" = "created_at" WHERE "emailed_at" IS NULL;
