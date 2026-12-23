-- Recorded, read-only access for people and scripts. Nobody can sign in with these roles yet: a login is made by hand
-- and put into access_people or access_agents. Reading takes two calls, and the first has to be committed:
--   SELECT access.ask('reason', 'SELECT ...');   SELECT * FROM access.run(<number>);
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['access_people', 'access_agents', 'access_reader', 'access_counter'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
  END LOOP;
  -- Needed to hand a function over to the two reader roles; it gives the owner no right it did not have.
  EXECUTE format('GRANT access_reader, access_counter TO %I WITH SET TRUE, INHERIT TRUE', current_user);
END $$;

CREATE SCHEMA IF NOT EXISTS access;
REVOKE ALL ON SCHEMA access FROM PUBLIC;

CREATE TABLE IF NOT EXISTS access.reads (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tx xid8 NOT NULL DEFAULT pg_current_xact_id(),
  who text NOT NULL DEFAULT session_user,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Behind a connection proxy this is the proxy; said_address is what the reading tool says.
  client inet DEFAULT inet_client_addr(),
  said_address text CHECK (length(said_address) <= 64),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 500),
  query text NOT NULL CHECK (length(query) BETWEEN 1 AND 20000 AND query !~* '_to_xml|ts_stat|ts_rewrite|u&["'']'),
  -- Set once the line lies in the locked bucket (services/core-api/src/access-log.ts).
  copied_at timestamptz
);
CREATE TABLE IF NOT EXISTS access.results (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  read_id bigint NOT NULL REFERENCES access.reads (id),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  row_count integer NOT NULL,
  user_ids uuid[] NOT NULL,
  copied_at timestamptz
);
CREATE INDEX IF NOT EXISTS results_read_id_idx ON access.results (read_id);

-- Mail addresses, phone and registration numbers do not enter the record: a query names a user by id.
CREATE OR REPLACE FUNCTION access.masked(value text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT regexp_replace(regexp_replace(regexp_replace(value,
    '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}', '[mail]', 'g'),
    '\m\d{6}[- ]?[1-8]\d{6}\M', '[number]', 'g'),
    '(\+82[- ]?|\m0)1[016-9][- ]?\d{3,4}[- ]?\d{4}\M', '[phone]', 'g')
$$;

CREATE OR REPLACE FUNCTION access.ask(reason text, query text, said_address text DEFAULT NULL) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO access.reads (reason, query, said_address) VALUES (access.masked($1), access.masked($2), $3) RETURNING id
$$;
-- The record has to show what was read. So nobody brings a function of their own, and a query cannot run SQL that it
-- gets as text from elsewhere (these built-in functions do that; U& could spell their names in another way).
DO $$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()); END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Owned by a role that can only SELECT, and called by access.run in a read-only block: a function called in the query can neither
-- write, nor change the role (refused inside SECURITY DEFINER), nor see more columns than that role.
CREATE OR REPLACE FUNCTION access.exec_reader(query text) RETURNS SETOF jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog, pg_temp AS $$
BEGIN RETURN QUERY EXECUTE format('SELECT to_jsonb(r) FROM (%s) r', query); END $$;
CREATE OR REPLACE FUNCTION access.exec_counter(query text) RETURNS SETOF jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog, pg_temp AS $$
BEGIN RETURN QUERY EXECUTE format('SELECT to_jsonb(r) FROM (%s) r', query); END $$;

CREATE OR REPLACE FUNCTION access.run(number bigint) RETURNS SETOF jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  asked access.reads;
  answer jsonb[];
BEGIN
  SELECT * INTO asked FROM access.reads
    WHERE id = number AND who = session_user AND at > clock_timestamp() - interval '5 minutes';
  IF asked.id IS NULL THEN RAISE EXCEPTION 'no open request with this number'; END IF;
  -- Otherwise a rollback would take the record back after the reading.
  IF asked.tx = pg_current_xact_id() THEN RAISE EXCEPTION 'commit the request first'; END IF;
  -- The handler makes this block a subtransaction: read-only inside, and writing works again after it.
  BEGIN
    PERFORM set_config('transaction_read_only', 'on', true);
    IF pg_has_role(session_user, 'access_people', 'MEMBER') THEN
      answer := ARRAY(SELECT access.exec_reader(asked.query));
    ELSE
      answer := ARRAY(SELECT access.exec_counter(asked.query));
    END IF;
  EXCEPTION WHEN raise_exception THEN RAISE;
  END;
  INSERT INTO access.results (read_id, row_count, user_ids)
    SELECT asked.id, cardinality(answer), ARRAY(SELECT u.id FROM public.users u WHERE u.id IN (
      SELECT m[1]::uuid FROM unnest(answer) line,
        regexp_matches(line::text, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'g') m) ORDER BY u.id);
  RETURN QUERY SELECT unnest(answer);
END $$;

-- What the two readers see. A column added later is invisible until a migration runs this again.
-- Reader: no key, token, password, code or hash, and nothing from the sign-in and request-replay tables.
-- Counter: ids, numbers, times, switches and state words; no text a user or a company wrote.
CREATE OR REPLACE FUNCTION access.refresh_grants() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE c record;
BEGIN
  REVOKE ALL ON ALL TABLES IN SCHEMA public, code FROM access_reader, access_counter;
  FOR c IN
    SELECT n.nspname, t.relname, a.attname, typ.typname, typ.typcategory
      FROM pg_attribute a JOIN pg_class t ON t.oid = a.attrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_type typ ON typ.oid = a.atttypid
      WHERE n.nspname IN ('public', 'code') AND t.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
  LOOP
    IF c.typcategory IN ('N', 'B', 'D', 'T') OR c.typname = 'uuid' THEN
      EXECUTE format('GRANT SELECT (%I) ON %I.%I TO access_reader, access_counter', c.attname, c.nspname, c.relname);
    ELSIF c.typname <> 'bytea'
      AND c.relname NOT IN ('integration_codes', 'exchange_codes', 'oauth_states', 'idempotency_keys')
      AND c.attname !~ '(cipher|nonce|token|password|secret|hash|wrapped|challenge)|(^|_)(key|enc)$|^code$' THEN
      EXECUTE format('GRANT SELECT (%I) ON %I.%I TO access_reader', c.attname, c.nspname, c.relname);
      IF c.attname IN ('status', 'state', 'kind', 'type', 'plan', 'provider', 'model', 'stage', 'action', 'outcome', 'queue',
          'event_code', 'event_type', 'error_code', 'error_cause', 'last_outcome', 'key_mode', 'platform', 'subscription_status',
          'ai_transfer_version', 'conversation_memory_version', 'reference_version', 'terms_version')
        OR (c.relname = 'schema_migrations' AND c.attname = 'name') THEN
        EXECUTE format('GRANT SELECT (%I) ON %I.%I TO access_counter', c.attname, c.nspname, c.relname);
      END IF;
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA access FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA access FROM PUBLIC;
GRANT CREATE ON SCHEMA access TO access_reader, access_counter;
ALTER FUNCTION access.exec_reader(text) OWNER TO access_reader;
ALTER FUNCTION access.exec_counter(text) OWNER TO access_counter;
REVOKE CREATE ON SCHEMA access FROM access_reader, access_counter;
GRANT USAGE ON SCHEMA access TO access_people, access_agents, access_reader, access_counter;
GRANT USAGE ON SCHEMA public, code TO access_reader, access_counter;
GRANT EXECUTE ON FUNCTION access.ask(text, text, text), access.run(bigint) TO access_people, access_agents;
SELECT access.refresh_grants();
