-- browser_actions stays append-only except for the retention purge of rows over 1 year.
-- The same function is in develop's 0156, so applying that one later changes nothing.
--
-- Revert:
--   CREATE OR REPLACE FUNCTION browser_actions_append_only() RETURNS trigger
--   LANGUAGE plpgsql AS $$
--   BEGIN
--       IF TG_OP <> 'TRUNCATE' AND pg_trigger_depth() > 1 THEN
--           RETURN COALESCE(NEW, OLD);
--       END IF;
--       RAISE EXCEPTION 'browser_actions is append-only' USING ERRCODE = 'insufficient_privilege';
--   END;
--   $$;

CREATE OR REPLACE FUNCTION browser_actions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- A parent delete (user/conversation) cascades at depth > 1: keep the anonymized row.
    IF TG_OP <> 'TRUNCATE' AND pg_trigger_depth() > 1 THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
    -- D13: the only direct delete is the 1-year retention purge.
    IF TG_OP = 'DELETE' AND OLD.created_at < now() - interval '1 year' THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'browser_actions is append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;