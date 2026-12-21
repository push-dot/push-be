-- 2-7: the gateway takes a per-user chat stream slot in one call. Each statement in a volatile
-- function takes a new snapshot, so after the advisory lock the count sees every slot another
-- isolate committed while this one waited. One statement also lets sql-check PREPARE it.
--
-- Revert:
--   DROP FUNCTION IF EXISTS concurrency_slot_acquire(text, text, int, int);

CREATE OR REPLACE FUNCTION concurrency_slot_acquire(p_scope text, p_holder text, p_cap int, p_ttl_ms int)
RETURNS boolean
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext(p_scope));
    DELETE FROM concurrency_slots WHERE scope = p_scope AND expires_at <= now();
    INSERT INTO concurrency_slots (scope, holder, expires_at)
    SELECT p_scope, p_holder, now() + (p_ttl_ms * interval '1 millisecond')
    WHERE (SELECT count(*) FROM concurrency_slots WHERE scope = p_scope) < p_cap
    ON CONFLICT (scope, holder) DO UPDATE SET expires_at = EXCLUDED.expires_at;
    RETURN FOUND;
END;
$$;
