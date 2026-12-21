-- 2-8: while the AI provider needs a person, core refuses new jobs with 503 NEEDS_PERSON.
-- The worker writes a row when the provider circuit opens and deletes it when the probe succeeds.
-- Revert:
--   DROP TABLE IF EXISTS provider_blocks;

CREATE TABLE IF NOT EXISTS provider_blocks (
  provider text PRIMARY KEY,
  cause text NOT NULL CHECK (cause IN ('provider_auth', 'provider_credit', 'model_unavailable', 'not_configured')),
  opened_at timestamptz NOT NULL DEFAULT now()
);