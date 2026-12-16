-- Storage step 3: uploaded images keep their bytes in R2 (bucket push-images, key images/<key>).
-- A new row stores object_key and size and leaves content NULL; rows written before keep content
-- until the backfill (step 5). Readers take object_key first.
-- An image is released when the last column pointing at it lets go: a replaced or removed avatar,
-- logo, posting image, post image or bot avatar deletes its upload_images row once nothing else
-- uses the key, and that delete queues the object in file_purges like any other file.
-- Revert:
--   DROP TRIGGER profiles_release_image ON profiles;
--   DROP TRIGGER companies_release_image ON companies;
--   DROP TRIGGER job_postings_release_image ON job_postings;
--   DROP TRIGGER posts_release_image ON posts;
--   DROP TRIGGER bots_release_image ON bots;
--   DROP FUNCTION release_replaced_images();
--   DROP FUNCTION image_in_use(text);
--   DROP TRIGGER upload_images_file_purge ON upload_images;
--   DROP INDEX upload_images_object_key_idx;
--   ALTER TABLE upload_images DROP COLUMN size, DROP COLUMN object_key;
--   (content NOT NULL comes back only after every row has content again)

ALTER TABLE upload_images
    ALTER COLUMN content DROP NOT NULL,
    ADD COLUMN object_key text,
    ADD COLUMN size bigint;

CREATE INDEX upload_images_object_key_idx ON upload_images (object_key) WHERE object_key IS NOT NULL;

CREATE TRIGGER upload_images_file_purge AFTER DELETE ON upload_images
FOR EACH ROW EXECUTE FUNCTION queue_file_purge();

CREATE FUNCTION image_in_use(k text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM profiles WHERE avatar_key = k)
        OR EXISTS (SELECT 1 FROM companies WHERE logo_key = k)
        OR EXISTS (SELECT 1 FROM job_postings WHERE image_key = k)
        OR EXISTS (SELECT 1 FROM bots WHERE avatar_key = k)
        OR EXISTS (SELECT 1 FROM posts WHERE image_keys ? k)
$$;

-- TG_ARGV[0] names the column: a text key or a jsonb array of keys. Runs after the row changed, so
-- image_in_use already sees the new value.
CREATE FUNCTION release_replaced_images() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    old_value jsonb := to_jsonb(OLD)->TG_ARGV[0];
    k text;
BEGIN
    FOR k IN
        SELECT x FROM jsonb_array_elements_text(CASE jsonb_typeof(old_value)
            WHEN 'array' THEN old_value
            WHEN 'string' THEN jsonb_build_array(old_value)
            ELSE '[]'::jsonb END) AS x
    LOOP
        IF NOT image_in_use(k) THEN
            DELETE FROM upload_images WHERE key = k;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER profiles_release_image AFTER UPDATE OF avatar_key OR DELETE ON profiles
FOR EACH ROW EXECUTE FUNCTION release_replaced_images('avatar_key');
CREATE TRIGGER companies_release_image AFTER UPDATE OF logo_key OR DELETE ON companies
FOR EACH ROW EXECUTE FUNCTION release_replaced_images('logo_key');
CREATE TRIGGER job_postings_release_image AFTER UPDATE OF image_key OR DELETE ON job_postings
FOR EACH ROW EXECUTE FUNCTION release_replaced_images('image_key');
CREATE TRIGGER posts_release_image AFTER UPDATE OF image_keys OR DELETE ON posts
FOR EACH ROW EXECUTE FUNCTION release_replaced_images('image_keys');
CREATE TRIGGER bots_release_image AFTER UPDATE OF avatar_key OR DELETE ON bots
FOR EACH ROW EXECUTE FUNCTION release_replaced_images('avatar_key');
