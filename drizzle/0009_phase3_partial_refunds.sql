-- Partial refunds: the original receipt may now move completed -> partially_refunded -> refunded.
-- Every other change to a fiscal row stays blocked.
CREATE OR REPLACE FUNCTION starpay_pos_transactions_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'append-only: fiscal table % cannot be deleted from', TG_TABLE_NAME USING ERRCODE = 'P0001';
  END IF;
  IF (
       (OLD.status = 'completed' AND NEW.status IN ('refunded', 'partially_refunded'))
       OR (OLD.status = 'partially_refunded' AND NEW.status = 'refunded')
     )
     AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'append-only: fiscal table % only allows refund status changes', TG_TABLE_NAME USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;
