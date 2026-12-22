-- A deleted memory leaves only a keyed hash of its normalized wording, for 30 days. The text column
-- stays empty and goes away in a later migration, so the running version keeps working during a deploy.
-- Revert:
--   ALTER TABLE user_memory_tombstones ALTER COLUMN text SET NOT NULL;  (only while no row is empty)

ALTER TABLE user_memory_tombstones ALTER COLUMN text DROP NOT NULL;
