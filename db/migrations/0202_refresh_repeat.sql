-- A refresh whose answer was lost can be sent again: the pair that replaced the sent token is found by `replaces` and
-- replaced once more while nobody has used it. No foreign key: the clean-up deletes old rows. Rows made before this
-- have no `replaces`, so nothing changes for them. first_used_at is written once, by the first server that accepts the
-- access token.
-- Additive: nullable columns and a constant default, a catalog-only change.
-- Revert:
--   ALTER TABLE refresh_tokens DROP COLUMN IF EXISTS replaces, DROP COLUMN IF EXISTS repeats;
--   ALTER TABLE access_tokens DROP COLUMN IF EXISTS first_used_at;

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS replaces uuid;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS repeats smallint NOT NULL DEFAULT 0;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS first_used_at timestamptz;

-- The recorded access sees a new column only after this runs again.
SELECT access.refresh_grants();
