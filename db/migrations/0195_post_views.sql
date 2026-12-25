-- One signed-in reader counts once per post and Korean day. The rows only serve that; the daily clean-up
-- (services/ai account_purge.py) deletes them after 2 days. An account or a post takes its rows with it.
-- Revert:
--   DROP TABLE post_views;
CREATE TABLE IF NOT EXISTS post_views (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    post_id uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    viewed_on date NOT NULL,
    PRIMARY KEY (user_id, post_id, viewed_on)
);
CREATE INDEX IF NOT EXISTS post_views_day_idx ON post_views (viewed_on);
