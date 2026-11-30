CREATE TABLE "branches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"name" varchar(100) NOT NULL,
	"address_street" varchar(200),
	"address_postal" varchar(200),
	"address_city" varchar(200),
	"phone" varchar(20),
	"time_zone" varchar(50) DEFAULT 'Europe/Copenhagen' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_audit_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"actor_user_id" text,
	"entity_type" varchar(50) NOT NULL,
	"entity_id" text NOT NULL,
	"action" varchar(20) NOT NULL,
	"change_datetime" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"old_values" text,
	"new_values" text
);
--> statement-breakpoint
CREATE TABLE "electronic_journal_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"device_id" uuid,
	"staff_user_id" uuid,
	"staff_session_id" uuid,
	"event_datetime" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"event_type" varchar(50) NOT NULL,
	"transaction_id" uuid,
	"data" text
);
--> statement-breakpoint
CREATE TABLE "payment_methods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"code" varchar(20) NOT NULL,
	"description" varchar(50) NOT NULL,
	"is_digital" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"name" varchar(50) NOT NULL,
	"permissions_blob" text DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos_staff_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"role_id" uuid,
	"username" varchar(50) NOT NULL,
	"password_hash" varchar(200) NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos_staff_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"staff_user_id" uuid NOT NULL,
	"device_id" uuid,
	"login_time" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"logout_time" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pos_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"device_id" uuid,
	"staff_user_id" uuid,
	"shift_id" uuid,
	"staff_session_id" uuid,
	"receipt_number" integer NOT NULL,
	"transaction_datetime" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"net_amount_ore" integer NOT NULL,
	"total_vat_amount_ore" integer NOT NULL,
	"gross_amount_ore" integer NOT NULL,
	"status" varchar(20) DEFAULT 'completed' NOT NULL,
	"original_transaction_id" uuid,
	"customer_reference" varchar(64),
	"is_training" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_price_history" (
	"id" serial PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"product_id" uuid NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"price_ex_vat_ore" integer NOT NULL,
	"price_incl_vat_ore" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "saft_exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"device_id" uuid,
	"export_type" varchar(20) DEFAULT 'PERIODIC' NOT NULL,
	"saft_version" varchar(20) DEFAULT '1.0' NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"generated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"generated_by_user_id" text,
	"file_hash" varchar(100),
	"file_path" varchar(200),
	"summary_json" jsonb,
	"sent_to_server_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "shifts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"staff_user_id" uuid,
	"device_id" uuid,
	"start_time" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"end_time" timestamp with time zone,
	"opening_float_ore" integer DEFAULT 0 NOT NULL,
	"closing_cash_counted_ore" integer,
	"cash_difference_ore" integer
);
--> statement-breakpoint
CREATE TABLE "sync_outbound_queue" (
	"id" serial PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"entity_type" varchar(50) NOT NULL,
	"entity_id" text NOT NULL,
	"operation" varchar(20) NOT NULL,
	"payload" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"sent_at" timestamp with time zone,
	"status" varchar(20) DEFAULT 'pending' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transaction_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"transaction_id" uuid NOT NULL,
	"sequence_no" integer NOT NULL,
	"product_id" uuid,
	"product_code" varchar(30),
	"product_name" varchar(160) NOT NULL,
	"quantity_milli" integer NOT NULL,
	"unit_price_ex_vat_ore" integer NOT NULL,
	"line_discount_ore" integer DEFAULT 0 NOT NULL,
	"line_net_ore" integer NOT NULL,
	"line_vat_rate_bps" integer NOT NULL,
	"line_vat_ore" integer NOT NULL,
	"line_gross_ore" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transaction_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transaction_id" uuid NOT NULL,
	"payment_method_id" uuid,
	"amount_ore" integer NOT NULL,
	"currency" varchar(10) DEFAULT 'DKK' NOT NULL,
	"external_reference" varchar(100),
	"is_change" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_registers" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
ALTER TABLE "pos_registers" ADD COLUMN "serial_number" varchar(50);--> statement-breakpoint
ALTER TABLE "pos_registers" ADD COLUMN "model" varchar(50);--> statement-breakpoint
ALTER TABLE "pos_registers" ADD COLUMN "saft_version" varchar(20) DEFAULT '1.0' NOT NULL;--> statement-breakpoint
ALTER TABLE "product_categories" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
ALTER TABLE "product_categories" ADD COLUMN "category_code" varchar(20);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "product_code" varchar(30);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "unit" varchar(20) DEFAULT 'pcs' NOT NULL;--> statement-breakpoint
ALTER TABLE "taxes" ADD COLUMN "valid_from" date;--> statement-breakpoint
ALTER TABLE "taxes" ADD COLUMN "valid_to" date;--> statement-breakpoint
ALTER TABLE "branches" ADD CONSTRAINT "branches_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_audit_logs" ADD CONSTRAINT "config_audit_logs_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_audit_logs" ADD CONSTRAINT "config_audit_logs_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_device_id_pos_registers_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."pos_registers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_staff_user_id_pos_staff_accounts_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."pos_staff_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_staff_session_id_pos_staff_sessions_id_fk" FOREIGN KEY ("staff_session_id") REFERENCES "public"."pos_staff_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_journal_events" ADD CONSTRAINT "electronic_journal_events_transaction_id_pos_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."pos_transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_methods" ADD CONSTRAINT "payment_methods_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_roles" ADD CONSTRAINT "pos_roles_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD CONSTRAINT "pos_staff_accounts_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD CONSTRAINT "pos_staff_accounts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_staff_accounts" ADD CONSTRAINT "pos_staff_accounts_role_id_pos_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."pos_roles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_staff_sessions" ADD CONSTRAINT "pos_staff_sessions_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_staff_sessions" ADD CONSTRAINT "pos_staff_sessions_staff_user_id_pos_staff_accounts_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."pos_staff_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_staff_sessions" ADD CONSTRAINT "pos_staff_sessions_device_id_pos_registers_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."pos_registers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD CONSTRAINT "pos_transactions_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD CONSTRAINT "pos_transactions_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD CONSTRAINT "pos_transactions_device_id_pos_registers_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."pos_registers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD CONSTRAINT "pos_transactions_staff_user_id_pos_staff_accounts_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."pos_staff_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD CONSTRAINT "pos_transactions_shift_id_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_transactions" ADD CONSTRAINT "pos_transactions_staff_session_id_pos_staff_sessions_id_fk" FOREIGN KEY ("staff_session_id") REFERENCES "public"."pos_staff_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_price_history" ADD CONSTRAINT "product_price_history_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_price_history" ADD CONSTRAINT "product_price_history_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saft_exports" ADD CONSTRAINT "saft_exports_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saft_exports" ADD CONSTRAINT "saft_exports_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saft_exports" ADD CONSTRAINT "saft_exports_device_id_pos_registers_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."pos_registers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saft_exports" ADD CONSTRAINT "saft_exports_generated_by_user_id_user_id_fk" FOREIGN KEY ("generated_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_staff_user_id_pos_staff_accounts_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."pos_staff_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_device_id_pos_registers_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."pos_registers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_outbound_queue" ADD CONSTRAINT "sync_outbound_queue_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_lines" ADD CONSTRAINT "transaction_lines_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_lines" ADD CONSTRAINT "transaction_lines_transaction_id_pos_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."pos_transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_lines" ADD CONSTRAINT "transaction_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_payments" ADD CONSTRAINT "transaction_payments_transaction_id_pos_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."pos_transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transaction_payments" ADD CONSTRAINT "transaction_payments_payment_method_id_payment_methods_id_fk" FOREIGN KEY ("payment_method_id") REFERENCES "public"."payment_methods"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "branches_merchant_name_idx" ON "branches" USING btree ("merchant_id","name");--> statement-breakpoint
CREATE INDEX "config_audit_logs_merchant_dt_idx" ON "config_audit_logs" USING btree ("merchant_id","change_datetime");--> statement-breakpoint
CREATE INDEX "ej_events_merchant_dt_idx" ON "electronic_journal_events" USING btree ("merchant_id","event_datetime");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_methods_merchant_code_idx" ON "payment_methods" USING btree ("merchant_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_roles_merchant_name_idx" ON "pos_roles" USING btree ("merchant_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_staff_accounts_merchant_username_idx" ON "pos_staff_accounts" USING btree ("merchant_id","username");--> statement-breakpoint
CREATE INDEX "pos_staff_sessions_merchant_staff_idx" ON "pos_staff_sessions" USING btree ("merchant_id","staff_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_transactions_merchant_receipt_idx" ON "pos_transactions" USING btree ("merchant_id","receipt_number");--> statement-breakpoint
CREATE INDEX "pos_transactions_merchant_dt_idx" ON "pos_transactions" USING btree ("merchant_id","transaction_datetime");--> statement-breakpoint
CREATE INDEX "product_price_history_product_idx" ON "product_price_history" USING btree ("merchant_id","product_id");--> statement-breakpoint
CREATE INDEX "saft_exports_merchant_period_idx" ON "saft_exports" USING btree ("merchant_id","period_start","period_end");--> statement-breakpoint
CREATE INDEX "shifts_merchant_start_idx" ON "shifts" USING btree ("merchant_id","start_time");--> statement-breakpoint
CREATE INDEX "sync_outbound_merchant_status_idx" ON "sync_outbound_queue" USING btree ("merchant_id","status","created_at");--> statement-breakpoint
CREATE INDEX "transaction_lines_tx_idx" ON "transaction_lines" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "transaction_lines_product_idx" ON "transaction_lines" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "transaction_payments_tx_idx" ON "transaction_payments" USING btree ("transaction_id");--> statement-breakpoint
ALTER TABLE "pos_registers" ADD CONSTRAINT "pos_registers_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;