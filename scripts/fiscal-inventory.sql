-- psql -v merchant_id=... -f scripts/fiscal-inventory.sql
-- Compare only a shared client ID. Never infer identity from amount or receipt number alone.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH pos AS (
  SELECT id, device_id, client_transaction_id, receipt_number, is_training,
         gross_amount_ore::numeric / 100 AS gross, transaction_datetime AS at_time
  FROM pos_transactions WHERE merchant_id = :'merchant_id'
), till AS (
  SELECT id, device_id, client_transaction_id::text AS client_transaction_id,
         receipt_number, is_training, total_gross_amount AS gross, ecr_transaction_at AS at_time,
         currency_code, transaction_type
  FROM skat_transactions WHERE merchant_id = :'merchant_id'
), comparison AS (
  SELECT coalesce(pos.device_id, till.device_id) AS register_id,
         pos.id AS pos_id, till.id AS till_id, pos.receipt_number AS pos_receipt,
         till.receipt_number AS till_receipt, pos.gross AS pos_dkk, till.gross AS till_amount,
         till.currency_code, till.transaction_type, pos.at_time AS pos_time, till.at_time AS till_time,
         CASE WHEN pos.id IS NULL THEN 'till_only'
              WHEN till.id IS NULL THEN 'pos_only'
              WHEN pos.device_id IS DISTINCT FROM till.device_id OR pos.gross <> till.gross
                OR pos.is_training <> till.is_training OR till.currency_code <> 'DKK'
                OR pos.receipt_number::text <> till.receipt_number THEN 'review_difference'
              ELSE 'candidate_match' END AS result
  FROM pos FULL OUTER JOIN till USING (client_transaction_id)
)
SELECT *, count(*) OVER (PARTITION BY register_id, result) AS register_result_count
FROM comparison ORDER BY register_id, result, pos_time, till_time;
COMMIT;
