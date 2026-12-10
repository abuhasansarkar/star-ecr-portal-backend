ALTER TABLE "merchant_settings" ADD COLUMN "require_team_2fa" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "merchant_settings" ADD COLUMN "block_other_branch_login" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "termsAcceptedAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "termsVersion" varchar(40);