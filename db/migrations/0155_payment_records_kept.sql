-- D6: 전자상거래법 keeps payment and refund records for 5 years after the
-- account or company is deleted. The owner link becomes NULL, detached_at
-- records when it did, and the retention sweep deletes the row after 5 years.
-- toss_billing stays ON DELETE CASCADE: the stored card billing key is not a
-- payment record and must go with the company.
--
-- Revert:
--   DROP TRIGGER IF EXISTS iap_subscriptions_payment_detached ON iap_subscriptions;
--   DROP TRIGGER IF EXISTS toss_orders_payment_detached ON toss_orders;
--   DROP FUNCTION IF EXISTS payment_record_detached();
--   ALTER TABLE iap_subscriptions DROP COLUMN IF EXISTS detached_at;
--   ALTER TABLE toss_orders DROP COLUMN IF EXISTS detached_at;
--   ALTER TABLE iap_subscriptions ALTER COLUMN user_id SET NOT NULL;
--   ALTER TABLE iap_subscriptions DROP CONSTRAINT IF EXISTS iap_subscriptions_user_id_fkey,
--     ADD CONSTRAINT iap_subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
--   ALTER TABLE toss_orders ALTER COLUMN company_id SET NOT NULL;
--   ALTER TABLE toss_orders DROP CONSTRAINT IF EXISTS toss_orders_company_id_fkey,
--     ADD CONSTRAINT toss_orders_company_id_fkey FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE;

ALTER TABLE iap_subscriptions ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE iap_subscriptions DROP CONSTRAINT IF EXISTS iap_subscriptions_user_id_fkey,
  ADD CONSTRAINT iap_subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE toss_orders ALTER COLUMN company_id DROP NOT NULL;
ALTER TABLE toss_orders DROP CONSTRAINT IF EXISTS toss_orders_company_id_fkey,
  ADD CONSTRAINT toss_orders_company_id_fkey FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL;

ALTER TABLE iap_subscriptions ADD COLUMN IF NOT EXISTS detached_at timestamptz;
ALTER TABLE toss_orders ADD COLUMN IF NOT EXISTS detached_at timestamptz;

CREATE OR REPLACE FUNCTION payment_record_detached() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'iap_subscriptions' THEN
    IF OLD.user_id IS NOT NULL AND NEW.user_id IS NULL THEN
      NEW.detached_at = now();
    END IF;
  ELSIF TG_TABLE_NAME = 'toss_orders' THEN
    IF OLD.company_id IS NOT NULL AND NEW.company_id IS NULL THEN
      NEW.detached_at = now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS iap_subscriptions_payment_detached ON iap_subscriptions;
CREATE TRIGGER iap_subscriptions_payment_detached
  BEFORE UPDATE ON iap_subscriptions
  FOR EACH ROW EXECUTE FUNCTION payment_record_detached();

DROP TRIGGER IF EXISTS toss_orders_payment_detached ON toss_orders;
CREATE TRIGGER toss_orders_payment_detached
  BEFORE UPDATE ON toss_orders
  FOR EACH ROW EXECUTE FUNCTION payment_record_detached();