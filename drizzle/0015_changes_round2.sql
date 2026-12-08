CREATE TABLE "merchant_settings" (
	"merchant_id" text PRIMARY KEY NOT NULL,
	"low_margin_pct" integer DEFAULT 60 NOT NULL,
	"notification_emails" jsonb,
	"muted_notification_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"linked_product_id" uuid NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD COLUMN "login_days" integer;--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD COLUMN "login_from" varchar(5);--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD COLUMN "login_to" varchar(5);--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "unit_cost_ore" integer;--> statement-breakpoint
ALTER TABLE "team_invitations" ADD COLUMN "name" varchar(100);--> statement-breakpoint
ALTER TABLE "team_invitations" ADD COLUMN "access_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "team_members" ADD COLUMN "access_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "transaction_lines" ADD COLUMN "parent_line_id" uuid;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "lastLoginAt" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "merchant_settings" ADD CONSTRAINT "merchant_settings_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_links" ADD CONSTRAINT "product_links_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_links" ADD CONSTRAINT "product_links_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_links" ADD CONSTRAINT "product_links_linked_product_id_products_id_fk" FOREIGN KEY ("linked_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_links_pair_idx" ON "product_links" USING btree ("product_id","linked_product_id");--> statement-breakpoint
CREATE INDEX "product_links_linked_idx" ON "product_links" USING btree ("linked_product_id");--> statement-breakpoint
ALTER TABLE "product_links" ADD CONSTRAINT "product_links_not_self" CHECK ("product_id" <> "linked_product_id");
