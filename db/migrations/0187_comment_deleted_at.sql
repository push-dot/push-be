-- 0187: people can delete their own posts and comments. A deleted comment that has replies stays as a place
-- (deleted_at). A deleted post releases only the pictures its author uploaded; the other release triggers are as before.
-- Revert:
--   DROP TRIGGER posts_release_deleted_image ON posts;
--   DROP FUNCTION release_deleted_post_images();
--   DROP TRIGGER posts_release_image ON posts;
--   CREATE TRIGGER posts_release_image AFTER UPDATE OF image_keys OR DELETE ON posts
--   FOR EACH ROW EXECUTE FUNCTION release_replaced_images('image_keys');
--   DROP INDEX notifications_comment_target_idx;
--   ALTER TABLE post_comments DROP COLUMN deleted_at;

ALTER TABLE post_comments ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE INDEX IF NOT EXISTS notifications_comment_target_idx ON notifications ((target->>'id')) WHERE type = 'COMMENT';

CREATE OR REPLACE FUNCTION release_deleted_post_images() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM upload_images i
    WHERE i.key IN (SELECT jsonb_array_elements_text(CASE jsonb_typeof(OLD.image_keys) WHEN 'array' THEN OLD.image_keys ELSE '[]'::jsonb END))
        AND (i.user_id IS NULL OR i.user_id = OLD.user_id)
        AND NOT image_in_use(i.key);
    RETURN NULL;
END;
$$;

DROP TRIGGER posts_release_image ON posts;
CREATE TRIGGER posts_release_image AFTER UPDATE OF image_keys ON posts
FOR EACH ROW EXECUTE FUNCTION release_replaced_images('image_keys');
DROP TRIGGER IF EXISTS posts_release_deleted_image ON posts;
CREATE TRIGGER posts_release_deleted_image AFTER DELETE ON posts
FOR EACH ROW EXECUTE FUNCTION release_deleted_post_images();
