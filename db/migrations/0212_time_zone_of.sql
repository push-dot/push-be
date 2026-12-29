-- The time zone the server counts in for a user. The AI transfer notice names it from 2.1 on, so only an agreement to
-- 2.1 or newer gives the user's own; everybody else is counted in Korean time.
-- Revert: DROP FUNCTION IF EXISTS time_zone_of(uuid);
CREATE OR REPLACE FUNCTION time_zone_of(who uuid) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT COALESCE((
        SELECT CASE WHEN c.ai_transfer_at IS NOT NULL AND c.ai_transfer_version ~ '^\d{1,4}\.\d{1,4}$' THEN
            CASE WHEN (split_part(c.ai_transfer_version, '.', 1)::int, split_part(c.ai_transfer_version, '.', 2)::int) >= (2, 1)
                 THEN u.time_zone END END
        FROM users u JOIN user_consents c ON c.user_id = u.id WHERE u.id = who), 'Asia/Seoul')
$$;
