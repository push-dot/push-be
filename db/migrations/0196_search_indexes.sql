-- Indexes for the post and profile searches, the popular list and two updates that read a whole table.
-- Only additive: without them the same statements answer the same, only slower.
-- The trigram indexes need a UTF-8 ctype (Neon has one): under the C ctype Hangul gives no trigrams.
-- Revert:
--   DROP INDEX idx_posts_popular, idx_posts_body_trgm, idx_users_display_name_trgm,
--     idx_ai_jobs_notify_target, idx_ai_usage_operation;
CREATE INDEX IF NOT EXISTS idx_posts_popular ON posts (view_count DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_body_trgm ON posts USING gin (body gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_users_display_name_trgm ON users USING gin (display_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_notify_target ON ai_jobs ((payload->'target'->>'id')) WHERE type = 'notify';
CREATE INDEX IF NOT EXISTS idx_ai_usage_operation ON ai_usage (operation_id) WHERE operation_id IS NOT NULL;
