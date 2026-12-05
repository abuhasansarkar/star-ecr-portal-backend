CREATE TABLE "payment_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" text NOT NULL,
	"register_id" uuid,
	"kind" varchar(10) DEFAULT 'sale' NOT NULL,
	"provider" varchar(30) NOT NULL,
	"provider_reference" varchar(100),
	"amount_ore" integer NOT NULL,
	"currency" varchar(10) DEFAULT 'DKK' NOT NULL,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"is_training" boolean DEFAULT false NOT NULL,
	"card_brand" varchar(30),
	"masked_pan" varchar(30),
	"auth_code" varchar(20),
	"failure_reason" varchar(200),
	"transaction_id" uuid,
	"payment_method_id" uuid,
	"original_intent_id" uuid,
	"refunded_ore" integer DEFAULT 0 NOT NULL,
	"created_by_user_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_merchant_id_user_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_register_id_pos_registers_id_fk" FOREIGN KEY ("register_id") REFERENCES "public"."pos_registers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_transaction_id_pos_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."pos_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_payment_method_id_payment_methods_id_fk" FOREIGN KEY ("payment_method_id") REFERENCES "public"."payment_methods"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_intents_merchant_created_idx" ON "payment_intents" USING btree ("merchant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_intents_sale_tx_idx" ON "payment_intents" USING btree ("transaction_id") WHERE kind = 'sale' AND transaction_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "payment_intents_original_idx" ON "payment_intents" USING btree ("original_intent_id");