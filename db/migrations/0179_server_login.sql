-- push_server: the login the servers use. It reads and writes rows; tables, functions and roles stay with the owner,
-- who only runs migrations. The role cannot sign in until a password is set by hand.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'push_server') THEN CREATE ROLE push_server NOLOGIN; END IF;
END $$;

GRANT USAGE ON SCHEMA public, code, access TO push_server;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, code TO push_server;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, code TO push_server;
DO $$ BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN REVOKE INSERT, UPDATE, DELETE ON public.schema_migrations FROM push_server; END IF;
END $$;
REVOKE UPDATE, DELETE ON bot_audit_events FROM push_server;
-- Tables of later migrations get the same rights.
ALTER DEFAULT PRIVILEGES IN SCHEMA public, code GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO push_server;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, code GRANT USAGE, SELECT ON SEQUENCES TO push_server;
-- The hourly copy reads the access records and marks them; it cannot write or remove one.
GRANT SELECT, UPDATE (copied_at) ON access.reads, access.results TO push_server;

-- How long the records stay is a setting of the server (ACCESS_LOG_DAYS). Only copied lines go, and never within a year.
CREATE OR REPLACE FUNCTION access.expire(keep_days integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  before timestamptz := now() - make_interval(days => keep_days);
  gone integer;
BEGIN
  IF keep_days IS NULL OR keep_days < 365 THEN RAISE EXCEPTION 'keep_days must be 365 or more'; END IF;
  DELETE FROM access.results WHERE at < before AND copied_at IS NOT NULL;
  DELETE FROM access.reads r WHERE at < before AND copied_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM access.results WHERE read_id = r.id);
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END $$;
REVOKE ALL ON FUNCTION access.expire(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.expire(integer) TO push_server;

-- The month partitions of the audit trail are tables: made and dropped with the owner's rights, by these functions only.
ALTER FUNCTION ensure_bot_audit_partition(timestamptz) SECURITY DEFINER SET search_path = public, pg_temp;
ALTER FUNCTION drop_bot_audit_partitions_before(timestamptz) SECURITY DEFINER SET search_path = public, pg_temp;
REVOKE EXECUTE ON FUNCTION ensure_bot_audit_partition(timestamptz), drop_bot_audit_partitions_before(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_bot_audit_partition(timestamptz), drop_bot_audit_partitions_before(timestamptz) TO push_server;
