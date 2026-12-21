-- D13: one row per authorized /admin call, kept 2 years
-- (개인정보 안전성 확보조치 기준: access records at least 1 year).
-- browser_actions stays append-only except for the retention purge of rows over 1 year.
--
-- Revert:
--   DROP TABLE IF EXISTS admin_access_log;
--   CREATE OR REPLACE FUNCTION browser_actions_append_only() RETURNS trigger
--   LANGUAGE plpgsql AS $$
--   BEGIN
--       IF TG_OP <> 'TRUNCATE' AND pg_trigger_depth() > 1 THEN
--           RETURN COALESCE(NEW, OLD);
--       END IF;
--       RAISE EXCEPTION 'browser_actions is append-only' USING ERRCODE = 'insufficient_privilege';
--   END;
--   $$;

CREATE TABLE IF NOT EXISTS admin_access_log (
    id bigserial PRIMARY KEY,
    operator text NOT NULL,
    method text NOT NULL,
    path text NOT NULL,
    status int NOT NULL,
    detail jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_access_log_created_at_idx
    ON admin_access_log (created_at);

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