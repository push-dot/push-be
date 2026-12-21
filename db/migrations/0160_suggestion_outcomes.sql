-- 6-6: what the user did with a suggestion (accepted, started, dismissed) is a row of its own,
-- not check_feedback: a check_feedback row hides the suggestion (CHECK_FEEDBACK_ACTIVE), so an
-- accepted suggestion would disappear. The request's Idempotency-Key is the dedupe key, so a
-- retried action is recorded once.
--
-- Revert:
--   DROP TABLE IF EXISTS suggestion_outcomes;

CREATE TABLE IF NOT EXISTS suggestion_outcomes (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_key text NOT NULL CHECK (length(item_key) BETWEEN 1 AND 200),
    outcome text NOT NULL CHECK (outcome IN ('accepted', 'started', 'dismissed')),
    idempotency_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS suggestion_outcomes_user_item_idx
    ON suggestion_outcomes (user_id, item_key);