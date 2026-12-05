CREATE TABLE "pos_device_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"register_id" uuid NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"token_prefix" varchar(16) NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_used_ip" varchar(64),
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pos_pairing_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"branch_id" uuid,
	"register_name" varchar(100) NOT NULL,
	"code_hash" varchar(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_device_tokens" ADD CONSTRAINT "pos_device_tokens_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_device_tokens" ADD CONSTRAINT "pos_device_tokens_register_id_pos_registers_id_fk" FOREIGN KEY ("register_id") REFERENCES "public"."pos_registers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_device_tokens" ADD CONSTRAINT "pos_device_tokens_revoked_by_user_id_user_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_device_tokens" ADD CONSTRAINT "pos_device_tokens_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_pairing_codes" ADD CONSTRAINT "pos_pairing_codes_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_pairing_codes" ADD CONSTRAINT "pos_pairing_codes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_pairing_codes" ADD CONSTRAINT "pos_pairing_codes_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pos_device_tokens_hash_idx" ON "pos_device_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "pos_device_tokens_merchant_idx" ON "pos_device_tokens" USING btree ("merchant_id","created_at");--> statement-breakpoint
CREATE INDEX "pos_device_tokens_register_idx" ON "pos_device_tokens" USING btree ("register_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_pairing_codes_hash_idx" ON "pos_pairing_codes" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "pos_pairing_codes_merchant_idx" ON "pos_pairing_codes" USING btree ("merchant_id","created_at");