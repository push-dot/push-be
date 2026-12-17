-- Storage step 2: user file bytes move to R2 (bucket push-files, key sources/<user_id>/<source_id>).
-- A source stores its key in object_key and leaves content NULL. Rows written before this keep their
-- bytes in content until the backfill (step 5); every reader takes object_key first and falls back
-- to content. Copies are references: an application file and a contact-merge copy point at the
-- source's object, and a binned file keeps object_key inside its snapshot.
-- Every deleted row that held a key (source delete or bin, account purge, application delete, bin
-- restore or expiry) queues that key in file_purges. Core's cron deletes an object only once no
-- sources, application_files or material_bin row references it any more.
-- Revert:
--   DROP TRIGGER sources_file_purge ON sources;
--   DROP TRIGGER application_files_file_purge ON application_files;
--   DROP TRIGGER material_bin_file_purge ON material_bin;
--   DROP FUNCTION queue_file_purge();
--   DROP TABLE file_purges;
--   DROP INDEX material_bin_object_key_idx;
--   ALTER TABLE application_files DROP COLUMN object_key;
--   ALTER TABLE sources DROP COLUMN object_key;

ALTER TABLE sources ADD COLUMN object_key text;
ALTER TABLE application_files ADD COLUMN object_key text;

CREATE INDEX sources_object_key_idx ON sources (object_key) WHERE object_key IS NOT NULL;
CREATE INDEX application_files_object_key_idx ON application_files (object_key) WHERE object_key IS NOT NULL;
CREATE INDEX material_bin_object_key_idx ON material_bin ((snapshot->>'object_key')) WHERE snapshot ? 'object_key';

CREATE TABLE file_purges (
    object_key text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- sources and application_files carry object_key as a column, material_bin inside its snapshot.
CREATE FUNCTION queue_file_purge() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    key text := COALESCE(to_jsonb(OLD)->>'object_key', to_jsonb(OLD)->'snapshot'->>'object_key');
BEGIN
    IF key IS NOT NULL THEN
        INSERT INTO file_purges (object_key) VALUES (key)
        ON CONFLICT (object_key) DO UPDATE SET created_at = now();
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER sources_file_purge AFTER DELETE ON sources
FOR EACH ROW EXECUTE FUNCTION queue_file_purge();
CREATE TRIGGER application_files_file_purge AFTER DELETE ON application_files
FOR EACH ROW EXECUTE FUNCTION queue_file_purge();
CREATE TRIGGER material_bin_file_purge AFTER DELETE ON material_bin
FOR EACH ROW EXECUTE FUNCTION queue_file_purge();
