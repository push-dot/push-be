-- When a GitHub issue or comment action was first sent to GitHub. An approve that finds it looks for what was
-- already posted before it posts.
-- Revert: ALTER TABLE code.code_actions DROP COLUMN tried_at;
ALTER TABLE code.code_actions ADD COLUMN tried_at timestamptz;
