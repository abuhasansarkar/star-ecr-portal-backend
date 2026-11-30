CREATE TABLE "pos_registers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"name" varchar(100) NOT NULL,
	"terminal_id" varchar(64) NOT NULL,
	"status" varchar(24) DEFAULT 'online' NOT NULL,
	"last_synced_version" integer DEFAULT 0 NOT NULL,
	"pending_queue_count" integer DEFAULT 0 NOT NULL,
	"last_heartbeat_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"name" varchar(120) NOT NULL,
	"slug" varchar(120) NOT NULL,
	"icon" varchar(40),
	"sequence" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_change_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"product_id" uuid,
	"action" varchar(32) NOT NULL,
	"previous_state" jsonb,
	"new_state" jsonb,
	"reverted_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"category_id" uuid NOT NULL,
	"tax_id" uuid,
	"revenue_account_id" uuid,
	"barcode" varchar(64) NOT NULL,
	"name" varchar(160) NOT NULL,
	"sequence" integer DEFAULT 0 NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"currency" varchar(3) DEFAULT 'DKK' NOT NULL,
	"sale_price_ore" integer NOT NULL,
	"purchase_price_ore" integer DEFAULT 0 NOT NULL,
	"tax_rate_bps" integer DEFAULT 2500 NOT NULL,
	"is_tax_inclusive" boolean DEFAULT true NOT NULL,
	"is_starred" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "revenue_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"code" varchar(24) NOT NULL,
	"name" varchar(160) NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "taxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"name" varchar(80) NOT NULL,
	"code" varchar(32),
	"rate_bps" integer NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_registers" ADD CONSTRAINT "pos_registers_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_change_logs" ADD CONSTRAINT "product_change_logs_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_change_logs" ADD CONSTRAINT "product_change_logs_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_change_logs" ADD CONSTRAINT "product_change_logs_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_category_id_product_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."product_categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_tax_id_taxes_id_fk" FOREIGN KEY ("tax_id") REFERENCES "public"."taxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_revenue_account_id_revenue_accounts_id_fk" FOREIGN KEY ("revenue_account_id") REFERENCES "public"."revenue_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "revenue_accounts" ADD CONSTRAINT "revenue_accounts_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "taxes" ADD CONSTRAINT "taxes_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pos_registers_merchant_terminal_idx" ON "pos_registers" USING btree ("merchant_id","terminal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_categories_merchant_slug_idx" ON "product_categories" USING btree ("merchant_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "product_categories_merchant_name_idx" ON "product_categories" USING btree ("merchant_id","name");--> statement-breakpoint
CREATE INDEX "product_categories_merchant_seq_idx" ON "product_categories" USING btree ("merchant_id","sequence");--> statement-breakpoint
CREATE INDEX "product_change_logs_merchant_created_idx" ON "product_change_logs" USING btree ("merchant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "products_merchant_barcode_active_idx" ON "products" USING btree ("merchant_id","barcode") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "products_merchant_active_cat_idx" ON "products" USING btree ("merchant_id","is_active","category_id");--> statement-breakpoint
CREATE INDEX "products_merchant_seq_idx" ON "products" USING btree ("merchant_id","sequence");--> statement-breakpoint
CREATE INDEX "products_merchant_starred_idx" ON "products" USING btree ("merchant_id","is_starred");--> statement-breakpoint
CREATE INDEX "products_merchant_version_idx" ON "products" USING btree ("merchant_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "revenue_accounts_merchant_code_idx" ON "revenue_accounts" USING btree ("merchant_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "taxes_merchant_name_idx" ON "taxes" USING btree ("merchant_id","name");