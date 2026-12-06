-- One reusable invite link per admitted account instead of two one-time links.
-- A link can admit up to uses_total accounts; uses_remaining counts what is left.
-- Every use is recorded in bot_invite_uses so the link can be reused without losing who entered.
CREATE TABLE bot_invite_uses (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    code text NOT NULL REFERENCES bot_invites(code) ON DELETE CASCADE,
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    used_at timestamptz NOT NULL
);

CREATE INDEX bot_invite_uses_code_idx ON bot_invite_uses (code);

ALTER TABLE bot_invites
    ADD COLUMN uses_total integer NOT NULL DEFAULT 2,
    ADD COLUMN uses_remaining integer NOT NULL DEFAULT 2;

INSERT INTO bot_invite_uses (code, user_id, used_at)
SELECT code, used_by, used_at FROM bot_invites WHERE used_at IS NOT NULL;

-- Existing accounts may hold two one-time links. Keep the oldest per inviter, move that
-- inviter's use history onto it, and set what is left to 2 minus the uses already spent
-- across the old links (never below 0). Drop the other links. Staging and development only.
WITH kept AS (
    SELECT DISTINCT ON (inviter_id) inviter_id, code FROM bot_invites ORDER BY inviter_id, created_at, code
)
UPDATE bot_invite_uses u SET code = k.code
FROM bot_invites b JOIN kept k ON k.inviter_id = b.inviter_id
WHERE u.code = b.code AND b.code <> k.code;

WITH kept AS (
    SELECT DISTINCT ON (inviter_id) inviter_id, code FROM bot_invites ORDER BY inviter_id, created_at, code
)
DELETE FROM bot_invites b USING kept k
WHERE b.inviter_id = k.inviter_id AND b.code <> k.code;

UPDATE bot_invites b
SET uses_remaining = GREATEST(0, b.uses_total - (SELECT count(*) FROM bot_invite_uses u WHERE u.code = b.code))::integer;

ALTER TABLE bot_invites
    DROP COLUMN used_by,
    DROP COLUMN used_at,
    ADD CONSTRAINT bot_invites_uses_chk CHECK (uses_remaining >= 0 AND uses_remaining <= uses_total);

DROP INDEX bot_invites_inviter_idx;
CREATE UNIQUE INDEX bot_invites_inviter_uidx ON bot_invites (inviter_id);

ALTER TABLE bot_access DROP COLUMN invites_left;
