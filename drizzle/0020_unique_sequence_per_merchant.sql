DROP INDEX "products_merchant_category_seq_idx";--> statement-breakpoint
-- Sequence numbers become unique across all of a merchant's products (was: per category).
-- Products that must move:
--   * in each group of equal numbers, every product except the oldest one;
--   * products above 9999, which the API does not accept.
-- They take the free numbers after the merchant's highest valid number first, then any lower
-- gaps, all within 1-9999, in their old order. Every move is audit-logged and bumps the catalog
-- version, so registers resync.
WITH ranked AS (
  SELECT id, merchant_id, sequence, created_at,
    ROW_NUMBER() OVER (PARTITION BY merchant_id, sequence ORDER BY created_at, id) AS dup
  FROM products
  WHERE deleted_at IS NULL
), movers AS (
  SELECT id, merchant_id, sequence AS old_seq,
    ROW_NUMBER() OVER (PARTITION BY merchant_id ORDER BY sequence, created_at, id) AS rn
  FROM ranked
  WHERE dup > 1 OR sequence > 9999
), kept AS (
  SELECT r.merchant_id, r.sequence FROM ranked r
  WHERE NOT EXISTS (SELECT 1 FROM movers m WHERE m.id = r.id)
), top AS (
  SELECT m.merchant_id, COALESCE((SELECT MAX(k.sequence) FROM kept k WHERE k.merchant_id = m.merchant_id), 0) AS max_seq
  FROM (SELECT DISTINCT merchant_id FROM movers) m
), free AS (
  SELECT t.merchant_id, s AS seq,
    ROW_NUMBER() OVER (PARTITION BY t.merchant_id ORDER BY (s <= t.max_seq), s) AS rn
  FROM top t
  CROSS JOIN generate_series(1, 9999) s
  WHERE NOT EXISTS (SELECT 1 FROM kept k WHERE k.merchant_id = t.merchant_id AND k.sequence = s)
), moves AS (
  SELECT m.id, m.merchant_id, m.old_seq, f.seq AS new_seq
  FROM movers m
  JOIN free f ON f.merchant_id = m.merchant_id AND f.rn = m.rn
), audit AS (
  INSERT INTO config_audit_logs (merchant_id, actor_user_id, entity_type, entity_id, action, old_values, new_values)
  SELECT merchant_id, NULL, 'product', id::text, 'renumber',
    json_build_object('sequence', old_seq)::text,
    json_build_object('sequence', new_seq, 'reason', 'Sequence numbers must be unique across all products (migration 0020)')::text
  FROM moves
)
UPDATE products p
SET sequence = mv.new_seq, updated_at = CURRENT_TIMESTAMP, version = nextval('catalog_sync_version_seq')
FROM moves mv
WHERE p.id = mv.id;--> statement-breakpoint
CREATE UNIQUE INDEX "products_merchant_unique_seq_idx" ON "products" USING btree ("merchant_id","sequence") WHERE deleted_at IS NULL;
