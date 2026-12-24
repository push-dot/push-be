-- The employer web's notice "web-employer-1.1" is current as well. "web-employer-1.0" stays current: 1.1 only names
-- fewer recipients, so nobody has to confirm again.
-- Revert: run the CREATE OR REPLACE of ai_transfer_needs() in 0167_ai_transfer_2.sql again.
CREATE OR REPLACE FUNCTION ai_transfer_needs(version text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN version IN ('web-employer-1.0', 'web-employer-1.1') THEN NULL
        WHEN version ~ '^\d{1,4}\.\d{1,4}$' THEN
            CASE WHEN split_part(version, '.', 1)::int >= 2 THEN NULL ELSE '2.0' END
        ELSE '2.0' END
$$;
