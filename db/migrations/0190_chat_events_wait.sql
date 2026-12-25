-- The gateway's stream waits for the next chat_events row inside one call, so a word reaches the person
-- when it is written and not after the gateway's next pause. Additive: the older release does not call it.
--
-- Answer: the rows after p_after, as the gateway's plain read gives them. Nothing came within the wait:
-- one row with a null id. No free waiting place: no rows at once, and the caller pauses before it asks again.
--
-- Revert:
--   DROP FUNCTION IF EXISTS chat_events_wait(uuid, bigint, int, int);

CREATE OR REPLACE FUNCTION chat_events_wait(p_job uuid, p_after bigint, p_wait_ms int, p_limit int)
RETURNS TABLE (id bigint, type text, payload jsonb, created_at timestamptz)
LANGUAGE plpgsql VOLATILE AS $$
#variable_conflict use_column
DECLARE
    -- Calls that may wait at once. Each holds a database connection, so this stays below a fifth of them
    -- (max_connections 901 on staging and production; about 100 in use with 24 chats at once).
    max_waiting CONSTANT int := 150;
    -- The first key of this function's two-key advisory locks.
    lock_class CONSTANT int := 190;
    started CONSTANT timestamptz := clock_timestamp();
    deadline CONSTANT timestamptz := started + least(greatest(p_wait_ms, 0), 2000) * interval '1 millisecond';
    waiting boolean := false;
BEGIN
    LOOP
        -- VOLATILE and read committed: each pass takes a new snapshot and sees rows committed meanwhile.
        RETURN QUERY SELECT e.id, e.type, e.payload, e.created_at FROM chat_events e
            WHERE e.job_id = p_job AND e.id > p_after ORDER BY e.id LIMIT p_limit;
        IF FOUND THEN RETURN; END IF;
        IF NOT waiting THEN
            FOR attempt IN 1..3 LOOP
                waiting := pg_try_advisory_xact_lock(lock_class, floor(random() * max_waiting)::int);
                EXIT WHEN waiting;
            END LOOP;
            IF NOT waiting THEN RETURN; END IF;
        END IF;
        EXIT WHEN clock_timestamp() >= deadline;
        PERFORM pg_sleep(extract(epoch FROM least(
            deadline - clock_timestamp(),
            CASE WHEN clock_timestamp() - started < interval '1 second' THEN interval '100 milliseconds'
                 ELSE interval '200 milliseconds' END)));
    END LOOP;
    RETURN QUERY SELECT NULL::bigint, NULL::text, NULL::jsonb, NULL::timestamptz;
END;
$$;

REVOKE EXECUTE ON FUNCTION chat_events_wait(uuid, bigint, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chat_events_wait(uuid, bigint, int, int) TO push_server;
