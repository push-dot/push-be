-- Track 6-1 (X-01): synced Gmail messages get one recruiting classification. Rules decide the
-- clear cases; only ambiguous messages go to the light model. classified_at is set once, so a
-- later sync never reclassifies a message.
-- Revert:
--   DROP INDEX IF EXISTS idx_google_messages_category;
--   ALTER TABLE google_messages DROP CONSTRAINT IF EXISTS google_messages_mail_category_chk;
--   ALTER TABLE google_messages DROP COLUMN IF EXISTS classified_at;
--   ALTER TABLE google_messages DROP COLUMN IF EXISTS mail_category;

ALTER TABLE google_messages ADD COLUMN IF NOT EXISTS mail_category text;
ALTER TABLE google_messages ADD COLUMN IF NOT EXISTS classified_at timestamptz;
ALTER TABLE google_messages DROP CONSTRAINT IF EXISTS google_messages_mail_category_chk;
ALTER TABLE google_messages ADD CONSTRAINT google_messages_mail_category_chk
    CHECK (mail_category IS NULL OR mail_category IN ('RECRUITING', 'INTERVIEW', 'RESULT', 'OTHER'));
CREATE INDEX IF NOT EXISTS idx_google_messages_category
    ON google_messages (user_id, mail_category, received_at DESC);