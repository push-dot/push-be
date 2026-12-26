-- Mails to made-up addresses (push-test.invalid), kept for testers instead of being sent. Only staging writes here; rows
-- live one hour. A body holds a code or a link, so the recorded access reads no text of this table.
-- Revert (refresh_grants may stay as it is):
--   DROP TABLE test_mails;

CREATE TABLE IF NOT EXISTS test_mails (
  id uuid PRIMARY KEY,
  address text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS test_mails_address_created_idx ON test_mails (address, created_at DESC);

-- 0178, with test_mails beside the other tables whose text the reader never sees.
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
      AND c.relname NOT IN ('integration_codes', 'exchange_codes', 'oauth_states', 'idempotency_keys', 'test_mails')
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
