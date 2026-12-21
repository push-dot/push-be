-- Every marketing choice (on or off) with its time and the endpoint it came from: the proof of consent and withdrawal.
-- Rows follow the user. Revert: DROP TABLE marketing_consent_events;
CREATE TABLE IF NOT EXISTS marketing_consent_events (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  marketing boolean NOT NULL,
  source text NOT NULL CHECK (source IN ('consents', 'terms')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketing_consent_events_user_idx ON marketing_consent_events (user_id, created_at DESC);