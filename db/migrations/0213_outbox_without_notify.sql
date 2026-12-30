-- An insert into outbox no longer notifies. Nothing in this repository listens on the channel, and the
-- notify made every commit wait for the others.
-- Revert: CREATE FUNCTION notify_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_notify('outbox', NEW.id::text); RETURN NEW; END; $$;
--         CREATE TRIGGER outbox_notify AFTER INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION notify_outbox();
DROP TRIGGER IF EXISTS outbox_notify ON outbox;
DROP FUNCTION IF EXISTS notify_outbox();
