-- Reference data is not offered. An agreement switched on by the former combined AI switch was no choice of its own, so
-- it is off; reference_cancelled_reason says why. Nothing else in the row changes.
-- Revert: ALTER TABLE user_consents DROP COLUMN IF EXISTS reference_cancelled_reason;
ALTER TABLE user_consents
    ADD COLUMN IF NOT EXISTS reference_cancelled_at timestamptz,
    ADD COLUMN IF NOT EXISTS reference_cancelled_reason text;

UPDATE user_consents SET reference_data = false, reference_cancelled_at = now()
WHERE reference_data AND to_jsonb(user_consents)->>'reference_version' IS NULL;

UPDATE user_consents SET reference_cancelled_reason = 'COMBINED_SWITCH'
WHERE reference_cancelled_at IS NOT NULL AND reference_cancelled_reason IS NULL;
