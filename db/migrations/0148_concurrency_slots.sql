-- 2-7a: shared per-user concurrency slots so gateway SSE stream caps hold
-- across every isolate. Rows carry an expiry, so a lost release cannot
-- hold a slot forever.
--
-- Revert:
--   DROP TABLE IF EXISTS concurrency_slots;

CREATE TABLE IF NOT EXISTS concurrency_slots (
  scope text NOT NULL,
  holder text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (scope, holder)
);
CREATE INDEX IF NOT EXISTS concurrency_slots_expiry ON concurrency_slots (expires_at);