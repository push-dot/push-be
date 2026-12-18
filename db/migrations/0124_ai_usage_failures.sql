-- Failed model calls stay in ai_usage with a terminal status, a safe cause category and
-- the provider request id (I-13). Cost is zero: a failure never bills the user.
-- Revert:
--   DROP INDEX IF EXISTS idx_ai_usage_failed;
--   ALTER TABLE ai_usage DROP CONSTRAINT IF EXISTS ai_usage_error_cause_chk;
--   ALTER TABLE ai_usage DROP CONSTRAINT IF EXISTS ai_usage_provider_request_id_chk;
--   ALTER TABLE ai_usage DROP COLUMN IF EXISTS error_cause;
--   ALTER TABLE ai_usage DROP COLUMN IF EXISTS provider_request_id;

ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS error_cause text;
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS provider_request_id text;

ALTER TABLE ai_usage DROP CONSTRAINT IF EXISTS ai_usage_error_cause_chk;
ALTER TABLE ai_usage ADD CONSTRAINT ai_usage_error_cause_chk CHECK (
    error_cause IS NULL OR (
        length(error_cause) <= 40 AND error_cause ~ '^[a-z][a-z0-9_]*$'));

ALTER TABLE ai_usage DROP CONSTRAINT IF EXISTS ai_usage_provider_request_id_chk;
ALTER TABLE ai_usage ADD CONSTRAINT ai_usage_provider_request_id_chk CHECK (
    provider_request_id IS NULL OR (
        length(provider_request_id) <= 128
        AND provider_request_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'));

CREATE INDEX IF NOT EXISTS idx_ai_usage_failed
    ON ai_usage (created_at DESC) WHERE status = 'FAILED';