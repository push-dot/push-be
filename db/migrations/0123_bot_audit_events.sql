-- Immutable audit trail for bot and user actions (I-07, N-92, I-06, N-214, A-32, M-157).
-- Rows are appended through record_bot_audit_event(), which stores argument key names only.
-- Monthly partitions keep retention cheap: drop_expired_bot_audit_partitions() drops whole
-- partitions instead of deleting rows. The app role keeps SELECT/INSERT but no UPDATE/DELETE.
-- Revert:
--   DROP FUNCTION IF EXISTS drop_expired_bot_audit_partitions(integer);
--   DROP FUNCTION IF EXISTS drop_bot_audit_partitions_before(timestamptz);
--   DROP FUNCTION IF EXISTS record_bot_audit_event(uuid, text, text, text, text, uuid, uuid, text, text[], text, timestamptz);
--   DROP FUNCTION IF EXISTS ensure_bot_audit_partition(timestamptz);
--   DROP TABLE IF EXISTS bot_audit_events;
--   DROP FUNCTION IF EXISTS bot_audit_events_append_only();

CREATE TABLE IF NOT EXISTS bot_audit_events (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    created_at timestamptz NOT NULL DEFAULT now(),
    event_code text NOT NULL,
    trigger text NOT NULL,
    step text NOT NULL,
    actor_kind text NOT NULL,
    actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    act_as_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    target_id text,
    arg_keys text[] NOT NULL DEFAULT '{}',
    refusal_reason text,
    CONSTRAINT bot_audit_events_pkey PRIMARY KEY (id, created_at),
    CONSTRAINT bot_audit_events_actor_kind_chk CHECK (actor_kind IN ('user', 'bot_turn', 'check')),
    CONSTRAINT bot_audit_events_event_code_chk CHECK (
        length(event_code) <= 120 AND event_code ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$'),
    CONSTRAINT bot_audit_events_trigger_chk CHECK (
        length(trigger) <= 80 AND trigger ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$'),
    CONSTRAINT bot_audit_events_step_chk CHECK (
        length(step) <= 80 AND step ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$'),
    CONSTRAINT bot_audit_events_target_chk CHECK (target_id IS NULL OR length(target_id) <= 200),
    CONSTRAINT bot_audit_events_refusal_chk CHECK (
        refusal_reason IS NULL OR (
            length(refusal_reason) <= 80 AND refusal_reason ~ '^[A-Z][A-Z0-9_]*$'))
) PARTITION BY RANGE (created_at);

CREATE INDEX IF NOT EXISTS bot_audit_events_code_idx
    ON bot_audit_events (event_code, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_audit_events_actor_idx
    ON bot_audit_events (actor_user_id, created_at DESC);

CREATE OR REPLACE FUNCTION bot_audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'bot_audit_events is append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- Creates the month partition for target and returns its name. The advisory lock keeps two
-- concurrent writers from racing the same CREATE TABLE; the trigger makes the partition
-- append-only even for a role that could bypass the revoked table privileges.
CREATE OR REPLACE FUNCTION ensure_bot_audit_partition(target timestamptz)
RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    month_start date;
    next_month date;
    partition_name text;
BEGIN
    IF target IS NULL THEN
        RAISE EXCEPTION 'target timestamp is required';
    END IF;
    month_start := date_trunc('month', target)::date;
    next_month := (date_trunc('month', target) + interval '1 month')::date;
    partition_name := format('bot_audit_events_%s', to_char(month_start, 'YYYY_MM'));
    PERFORM pg_advisory_xact_lock(hashtext('bot_audit_events_partition'), hashtext(partition_name));
    IF to_regclass(format('%I.%I', current_schema(), partition_name)) IS NULL THEN
        EXECUTE format(
            'CREATE TABLE %I PARTITION OF bot_audit_events FOR VALUES FROM (%L) TO (%L)',
            partition_name, month_start, next_month);
    END IF;
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I FROM PUBLIC', partition_name);
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I FROM CURRENT_USER', partition_name);
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = to_regclass(format('%I.%I', current_schema(), partition_name))
          AND tgname = 'bot_audit_events_append_only_row'
    ) THEN
        EXECUTE format(
            'CREATE TRIGGER bot_audit_events_append_only_row '
            'BEFORE UPDATE OR DELETE ON %I FOR EACH ROW '
            'EXECUTE FUNCTION bot_audit_events_append_only()', partition_name);
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = to_regclass(format('%I.%I', current_schema(), partition_name))
          AND tgname = 'bot_audit_events_append_only_truncate'
    ) THEN
        EXECUTE format(
            'CREATE TRIGGER bot_audit_events_append_only_truncate '
            'BEFORE TRUNCATE ON %I FOR EACH STATEMENT '
            'EXECUTE FUNCTION bot_audit_events_append_only()', partition_name);
    END IF;
    RETURN partition_name;
END;
$$;

-- Single write path for both services. p_arg_keys must contain argument names, never values;
-- the checks reject free text so a caller cannot smuggle a message or a secret into the log.
CREATE OR REPLACE FUNCTION record_bot_audit_event(
    p_id uuid,
    p_event_code text,
    p_trigger text,
    p_step text,
    p_actor_kind text,
    p_actor_user_id uuid,
    p_act_as_user_id uuid,
    p_target_id text,
    p_arg_keys text[],
    p_refusal_reason text,
    p_created_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
    keys text[];
    created timestamptz := COALESCE(p_created_at, now());
BEGIN
    IF p_id IS NULL THEN
        RAISE EXCEPTION 'audit event id is required';
    END IF;
    IF p_event_code IS NULL OR length(p_event_code) > 120
       OR p_event_code !~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$' THEN
        RAISE EXCEPTION 'invalid audit event_code';
    END IF;
    IF p_trigger IS NULL OR length(p_trigger) > 80
       OR p_trigger !~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$' THEN
        RAISE EXCEPTION 'invalid audit trigger';
    END IF;
    IF p_step IS NULL OR length(p_step) > 80
       OR p_step !~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$' THEN
        RAISE EXCEPTION 'invalid audit step';
    END IF;
    IF p_actor_kind IS NULL OR p_actor_kind NOT IN ('user', 'bot_turn', 'check') THEN
        RAISE EXCEPTION 'invalid audit actor_kind';
    END IF;
    IF p_target_id IS NOT NULL AND length(p_target_id) > 200 THEN
        RAISE EXCEPTION 'invalid audit target_id';
    END IF;
    IF p_refusal_reason IS NOT NULL AND (
        length(p_refusal_reason) > 80 OR p_refusal_reason !~ '^[A-Z][A-Z0-9_]*$') THEN
        RAISE EXCEPTION 'invalid audit refusal_reason';
    END IF;
    keys := COALESCE(p_arg_keys, '{}');
    IF array_length(keys, 1) > 50 THEN
        RAISE EXCEPTION 'too many audit argument keys';
    END IF;
    IF EXISTS (
        SELECT 1 FROM unnest(keys) AS k
        WHERE k IS NULL OR k !~ '^[A-Za-z_][A-Za-z0-9_.-]{0,63}$'
    ) THEN
        RAISE EXCEPTION 'invalid audit argument key';
    END IF;
    SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), '{}') INTO keys FROM unnest(keys) AS k;
    PERFORM ensure_bot_audit_partition(created);
    INSERT INTO bot_audit_events (
        id, created_at, event_code, trigger, step, actor_kind,
        actor_user_id, act_as_user_id, target_id, arg_keys, refusal_reason
    ) VALUES (
        p_id, created, p_event_code, p_trigger, p_step, p_actor_kind,
        p_actor_user_id, p_act_as_user_id, p_target_id, keys, p_refusal_reason
    );
    RETURN p_id;
END;
$$;

-- Drops whole month partitions older than the cutoff. Detaching first keeps the parent lock
-- short; dropping a partition is DDL, so it does not leave dead rows behind like DELETE.
CREATE OR REPLACE FUNCTION drop_bot_audit_partitions_before(cutoff timestamptz)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    victim record;
    dropped integer := 0;
    cutoff_month date := date_trunc('month', cutoff)::date;
BEGIN
    FOR victim IN
        SELECT child.relname
        FROM pg_inherits
        JOIN pg_class parent ON parent.oid = pg_inherits.inhparent
        JOIN pg_class child ON child.oid = pg_inherits.inhrelid
        JOIN pg_namespace ns ON ns.oid = child.relnamespace
        WHERE parent.relname = 'bot_audit_events'
          AND ns.nspname = current_schema()
          AND child.relname ~ '^bot_audit_events_[0-9]{4}_[0-9]{2}$'
          AND to_date(right(child.relname, 7), 'YYYY_MM') < cutoff_month
        ORDER BY child.relname
    LOOP
        EXECUTE format('ALTER TABLE bot_audit_events DETACH PARTITION %I', victim.relname);
        EXECUTE format('DROP TABLE %I', victim.relname);
        dropped := dropped + 1;
    END LOOP;
    RETURN dropped;
END;
$$;

CREATE OR REPLACE FUNCTION drop_expired_bot_audit_partitions(retention_months integer DEFAULT 24)
RETURNS integer
LANGUAGE plpgsql AS $$
BEGIN
    IF retention_months IS NULL OR retention_months < 0 THEN
        RAISE EXCEPTION 'retention_months must be >= 0';
    END IF;
    RETURN drop_bot_audit_partitions_before(
        date_trunc('month', now()) - make_interval(months => retention_months));
END;
$$;

SELECT ensure_bot_audit_partition(date_trunc('month', now()) + (n || ' month')::interval)
FROM generate_series(-1, 2) AS n;

REVOKE UPDATE, DELETE, TRUNCATE ON bot_audit_events FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON bot_audit_events FROM CURRENT_USER;