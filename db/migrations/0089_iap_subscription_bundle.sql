-- The App Store or Play app a purchase was made in. Every earlier purchase came from the Push app. Idempotent.
ALTER TABLE iap_subscriptions ADD COLUMN IF NOT EXISTS bundle_id text;
UPDATE iap_subscriptions SET bundle_id = 'app.push.mobile' WHERE bundle_id IS NULL;
