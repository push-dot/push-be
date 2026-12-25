-- The operator hides a post or a comment from everybody but its author, until hidden_until when that is set.
-- A picture only hidden posts use is kept, not served: image_shown leaves them out, image_in_use still counts them.
-- Revert:
--   CREATE OR REPLACE image_shown(text) and image_in_use(text) with the bodies of 0192;
--   ALTER TABLE posts DROP COLUMN hidden_at, DROP COLUMN hidden_until;
--   ALTER TABLE post_comments DROP COLUMN hidden_at, DROP COLUMN hidden_until;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS hidden_at timestamptz, ADD COLUMN IF NOT EXISTS hidden_until timestamptz;
ALTER TABLE post_comments ADD COLUMN IF NOT EXISTS hidden_at timestamptz, ADD COLUMN IF NOT EXISTS hidden_until timestamptz;

CREATE OR REPLACE FUNCTION image_shown(k text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM profiles WHERE avatar_key = k)
        OR EXISTS (SELECT 1 FROM companies WHERE logo_key = k)
        OR EXISTS (SELECT 1 FROM job_postings WHERE image_key = k)
        OR EXISTS (SELECT 1 FROM bots WHERE avatar_key = k)
        OR EXISTS (SELECT 1 FROM posts WHERE image_keys ? k
            AND (hidden_at IS NULL OR hidden_until <= now()))
$$;
CREATE OR REPLACE FUNCTION image_in_use(k text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT image_shown(k) OR EXISTS (SELECT 1 FROM posts WHERE image_keys ? k)
        OR EXISTS (SELECT 1 FROM content_reports WHERE image_keys ? k)
$$;
