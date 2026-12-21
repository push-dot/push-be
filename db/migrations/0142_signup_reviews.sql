-- 1-9 (N-217): signup burst scoring flags accounts for human review; it never blocks or disables one.
-- Revert:
--   DROP TABLE IF EXISTS signup_reviews;

CREATE TABLE IF NOT EXISTS signup_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason text NOT NULL,
  ip_bucket_hash text NOT NULL,
  email_domain text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CLEARED','CONFIRMED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);

CREATE INDEX IF NOT EXISTS signup_reviews_pending ON signup_reviews (created_at) WHERE status = 'PENDING';