ALTER TABLE "products" ADD COLUMN "critical_stock_threshold_milli" integer;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "stock_updated_at" timestamp with time zone;--> statement-breakpoint
-- Sequence numbers become unique per category. Older duplicates are renumbered first: in each group
-- of equal numbers the oldest product keeps it, the others move to the numbers after the highest one
-- used in the category (same order as before). Every move is audit-logged and bumps the catalog
-- version so the tills pick up the new numbers.
WITH ranked AS (
  SELECT id, merchant_id, category_id, sequence,
    ROW_NUMBER() OVER (PARTITION BY merchant_id, category_id, sequence ORDER BY created_at, id) AS dup
  FROM products
  WHERE deleted_at IS NULL
), movers AS (
  SELECT r.id, r.merchant_id, r.sequence AS old_seq,
    (SELECT MAX(p.sequence) FROM products p
      WHERE p.merchant_id = r.merchant_id AND p.category_id IS NOT DISTINCT FROM r.category_id AND p.deleted_at IS NULL)
      + ROW_NUMBER() OVER (PARTITION BY r.merchant_id, r.category_id ORDER BY r.sequence, r.id) AS new_seq
  FROM ranked r
  WHERE r.dup > 1
), audit AS (
  INSERT INTO config_audit_logs (merchant_id, actor_user_id, entity_type, entity_id, action, old_values, new_values)
  SELECT merchant_id, NULL, 'product', id::text, 'renumber',
    json_build_object('sequence', old_seq)::text,
    json_build_object('sequence', new_seq, 'reason', 'Sequence numbers must be unique within a category (migration 0019)')::text
  FROM movers
)
UPDATE products p
SET sequence = m.new_seq, updated_at = CURRENT_TIMESTAMP, version = nextval('catalog_sync_version_seq')
FROM movers m
WHERE p.id = m.id;--> statement-breakpoint
CREATE UNIQUE INDEX "products_merchant_category_seq_idx" ON "products" USING btree ("merchant_id","category_id","sequence") WHERE deleted_at IS NULL;
