-- Durable invalidations. The originating write and its delivery rows commit together.
CREATE TABLE push_targets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 merchant_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 device_token_id uuid UNIQUE REFERENCES pos_device_tokens(id) ON DELETE CASCADE,
 endpoint text UNIQUE,
 subscription jsonb,
 fcm_token text UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((device_token_id IS NOT NULL AND endpoint IS NULL AND subscription IS NULL)
     OR (device_token_id IS NULL AND endpoint IS NOT NULL AND subscription IS NOT NULL AND fcm_token IS NULL))
);
--> statement-breakpoint
CREATE INDEX push_targets_merchant ON push_targets(merchant_id);
--> statement-breakpoint
CREATE TABLE push_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 target_id uuid NOT NULL REFERENCES push_targets(id) ON DELETE CASCADE,
 topic text NOT NULL,
 source_tx bigint NOT NULL DEFAULT txid_current(),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 attempts integer NOT NULL DEFAULT 0,
 next_attempt timestamptz DEFAULT now(),
 provider_accepted_at timestamptz,
 acknowledged_at timestamptz,
 last_error text,
 UNIQUE(target_id,topic,source_tx)
);
--> statement-breakpoint
CREATE INDEX push_pending ON push_deliveries(target_id,created_at) WHERE acknowledged_at IS NULL;
--> statement-breakpoint
CREATE INDEX push_due ON push_deliveries(next_attempt) WHERE next_attempt IS NOT NULL;
--> statement-breakpoint
INSERT INTO push_targets(merchant_id,device_token_id)
 SELECT merchant_id,id FROM pos_device_tokens WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE FUNCTION starpay_pair_push() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.revoked_at IS NULL THEN
   INSERT INTO push_targets(merchant_id,device_token_id) VALUES (NEW.merchant_id,NEW.id)
   ON CONFLICT(device_token_id) DO NOTHING;
 ELSE
   DELETE FROM push_targets WHERE device_token_id=NEW.id;
   PERFORM pg_notify('starpay_changes', json_build_object('revoke',NEW.id)::text);
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER push_pair AFTER INSERT OR UPDATE OF revoked_at ON pos_device_tokens
 FOR EACH ROW EXECUTE FUNCTION starpay_pair_push();
--> statement-breakpoint
CREATE FUNCTION starpay_queue_push() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m text; reg uuid; topic_name text := TG_ARGV[0];
BEGIN
 IF TG_OP='DELETE' THEN m:=OLD.merchant_id; ELSE m:=NEW.merchant_id; END IF;
 IF topic_name='PAYMENTS' THEN
   reg:=NEW.register_id;
   IF reg IS NULL OR (TG_OP='UPDATE' AND NEW.status=OLD.status) THEN RETURN NULL; END IF;
 END IF;
 INSERT INTO push_deliveries(target_id,topic)
 SELECT t.id,topic_name FROM push_targets t LEFT JOIN pos_device_tokens d ON d.id=t.device_token_id
 WHERE t.merchant_id=m AND
   ((topic_name='ALERTS' AND t.endpoint IS NOT NULL) OR
    (topic_name<>'ALERTS' AND d.id IS NOT NULL AND d.revoked_at IS NULL AND (reg IS NULL OR reg=d.register_id)))
 ORDER BY t.id ON CONFLICT DO NOTHING;
 PERFORM pg_notify('starpay_changes',json_build_object('merchant',m,'topic',topic_name,'register',reg)::text);
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER push_products AFTER INSERT OR UPDATE OR DELETE ON products
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('CATALOG');
--> statement-breakpoint
CREATE TRIGGER push_product_categories AFTER INSERT OR UPDATE OR DELETE ON product_categories
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('CATEGORIES');
--> statement-breakpoint
CREATE TRIGGER push_taxes AFTER INSERT OR UPDATE OR DELETE ON taxes
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('TAXES');
--> statement-breakpoint
CREATE TRIGGER push_stock_movements AFTER INSERT ON stock_movements
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('INVENTORY');
--> statement-breakpoint
CREATE TRIGGER push_pos_staff_accounts AFTER INSERT OR UPDATE OR DELETE ON pos_staff_accounts
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('STAFF');
--> statement-breakpoint
CREATE TRIGGER push_payment_methods AFTER INSERT OR UPDATE OR DELETE ON payment_methods
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('METHODS');
--> statement-breakpoint
CREATE TRIGGER push_payment_intents AFTER INSERT OR UPDATE ON payment_intents
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('PAYMENTS');
--> statement-breakpoint
CREATE TRIGGER push_merchant_settings AFTER INSERT OR UPDATE OR DELETE ON merchant_settings
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('SETTINGS');
--> statement-breakpoint
CREATE TRIGGER push_branches AFTER INSERT OR UPDATE OR DELETE ON branches
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('SETTINGS');
--> statement-breakpoint
CREATE TRIGGER push_notifications AFTER INSERT ON notifications
 FOR EACH ROW EXECUTE FUNCTION starpay_queue_push('ALERTS');
