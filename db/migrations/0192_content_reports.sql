-- People report a post, a comment or a person. The report keeps a copy of the text and the picture keys, so a
-- later edit or delete does not lose what was reported. A picture only a report names is kept but not served.
-- When the reporter's or the reported account is deleted, the report keeps only its kind, reason and handling.
-- Revert:
--   DROP TABLE content_reports;
--   DROP FUNCTION content_report_forget();
--   CREATE OR REPLACE image_in_use(text) with the body of 0110; DROP FUNCTION image_shown(text);
--   ALTER TABLE message_reports DROP COLUMN handled_at, DROP COLUMN action;
--   ALTER TABLE offer_reports DROP COLUMN handled_at, DROP COLUMN action;

ALTER TABLE message_reports ADD COLUMN IF NOT EXISTS handled_at timestamptz, ADD COLUMN IF NOT EXISTS action text;
ALTER TABLE offer_reports ADD COLUMN IF NOT EXISTS handled_at timestamptz, ADD COLUMN IF NOT EXISTS action text;

CREATE TABLE IF NOT EXISTS content_reports (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reporter_id uuid REFERENCES users(id) ON DELETE SET NULL,
    reported_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    target_type text NOT NULL CONSTRAINT content_reports_type_chk CHECK (target_type IN ('post','comment','user')),
    target_id uuid,
    reason text NOT NULL CONSTRAINT content_reports_reason_chk CHECK (reason IN ('spam','abuse','sexual','privacy','impersonation','other')),
    note text CONSTRAINT content_reports_note_chk CHECK (note IS NULL OR char_length(note) <= 500),
    copy_title text,
    copy_body text,
    image_keys jsonb NOT NULL DEFAULT '[]',
    action text,
    handled_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT content_reports_once UNIQUE (reporter_id, target_type, target_id)
);
CREATE INDEX IF NOT EXISTS content_reports_created_idx ON content_reports (created_at);
CREATE INDEX IF NOT EXISTS content_reports_reported_idx ON content_reports (reported_user_id);
CREATE INDEX IF NOT EXISTS content_reports_images_idx ON content_reports USING gin (image_keys);

CREATE OR REPLACE FUNCTION content_report_forget() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF (OLD.reporter_id IS NOT NULL AND NEW.reporter_id IS NULL)
        OR (OLD.reported_user_id IS NOT NULL AND NEW.reported_user_id IS NULL) THEN
        NEW.reporter_id := NULL;
        NEW.reported_user_id := NULL;
        NEW.target_id := NULL;
        NEW.note := NULL;
        NEW.copy_title := NULL;
        NEW.copy_body := NULL;
        NEW.image_keys := '[]';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS content_reports_forget ON content_reports;
CREATE TRIGGER content_reports_forget BEFORE UPDATE ON content_reports
FOR EACH ROW EXECUTE FUNCTION content_report_forget();

-- What people see: the list of 0110. image_in_use adds the reports, which keep a picture without showing it.
CREATE OR REPLACE FUNCTION image_shown(k text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM profiles WHERE avatar_key = k)
        OR EXISTS (SELECT 1 FROM companies WHERE logo_key = k)
        OR EXISTS (SELECT 1 FROM job_postings WHERE image_key = k)
        OR EXISTS (SELECT 1 FROM bots WHERE avatar_key = k)
        OR EXISTS (SELECT 1 FROM posts WHERE image_keys ? k)
$$;
CREATE OR REPLACE FUNCTION image_in_use(k text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT image_shown(k) OR EXISTS (SELECT 1 FROM content_reports WHERE image_keys ? k)
$$;

-- No column list: the keys are emptied by content_report_forget, which a list of SET columns does not see.
DROP TRIGGER IF EXISTS content_reports_release_image ON content_reports;
CREATE TRIGGER content_reports_release_image AFTER UPDATE OR DELETE ON content_reports
FOR EACH ROW EXECUTE FUNCTION release_replaced_images('image_keys');
