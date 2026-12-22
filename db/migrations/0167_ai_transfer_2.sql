-- 1. ai_transfer_needs(): the one place that knows the current AI overseas transfer notice. NULL means the stored
--    version is current; otherwise it returns the version the user still has to confirm. The employer web shows its
--    own text, "web-employer-1.0". A new notice is a new migration that replaces this function.
-- 2. source_unread_reason(): why a scanned PDF has no text yet. NULL when it was read or is not a scan.
-- 3. Reference data 2.0: earlier agreements are cancelled and asked again. reference_cancelled_at marks who had one.
-- Revert:
--   DROP FUNCTION IF EXISTS source_unread_reason(uuid, text, text, text);
--   DROP FUNCTION IF EXISTS ai_transfer_needs(text);
--   ALTER TABLE user_consents DROP COLUMN IF EXISTS reference_version, DROP COLUMN IF EXISTS reference_at,
--     DROP COLUMN IF EXISTS reference_cancelled_at;

CREATE OR REPLACE FUNCTION ai_transfer_needs(version text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN version = 'web-employer-1.0' THEN NULL
        WHEN version ~ '^\d{1,4}\.\d{1,4}$' THEN
            CASE WHEN split_part(version, '.', 1)::int >= 2 THEN NULL ELSE '2.0' END
        ELSE '2.0' END
$$;

CREATE OR REPLACE FUNCTION source_unread_reason(owner uuid, mime text, quality text, ocr text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT CASE
        WHEN mime IS DISTINCT FROM 'application/pdf' OR quality IS DISTINCT FROM 'UNREADABLE' OR ocr <> '' THEN NULL
        -- An empty text is a finished reading that found nothing.
        WHEN ocr = '' THEN 'UNREADABLE_SOURCE'
        ELSE COALESCE((
            SELECT CASE WHEN c.ai_transfer_at IS NULL THEN 'CONSENT_REQUIRED'
                        WHEN ai_transfer_needs(c.ai_transfer_version) IS NOT NULL THEN 'AI_TRANSFER_UPDATE_REQUIRED'
                        ELSE 'TRY_AGAIN' END
            FROM user_consents c WHERE c.user_id = owner), 'CONSENT_REQUIRED') END
$$;

ALTER TABLE user_consents
    ADD COLUMN IF NOT EXISTS reference_version text,
    ADD COLUMN IF NOT EXISTS reference_at timestamptz,
    ADD COLUMN IF NOT EXISTS reference_cancelled_at timestamptz;

UPDATE user_consents SET reference_data = false, reference_cancelled_at = now()
WHERE reference_data AND reference_version IS NULL;
