-- Account deletion sets bot_audit_events.actor_user_id / act_as_user_id to NULL (ON DELETE SET NULL),
-- and the append-only row trigger refused that UPDATE, so a user with any audit event could not be
-- deleted. The trigger now lets exactly that change through: one or both user columns go to NULL and
-- nothing else changes. Every other UPDATE and every DELETE is still refused.
--
-- Revert: re-run the CREATE OR REPLACE FUNCTION bot_audit_events_append_only() from 0123.

CREATE OR REPLACE FUNCTION bot_audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND (to_jsonb(NEW) - 'actor_user_id' - 'act_as_user_id') = (to_jsonb(OLD) - 'actor_user_id' - 'act_as_user_id')
       AND (NEW.actor_user_id IS NULL OR NEW.actor_user_id = OLD.actor_user_id)
       AND (NEW.act_as_user_id IS NULL OR NEW.act_as_user_id = OLD.act_as_user_id) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'bot_audit_events is append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;
