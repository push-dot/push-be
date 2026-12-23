-- How a run is charged (services/core-api/src/credit-multiplier.ts runCreditsFor). 1: model and container cost together x 2.5.
-- 2: model cost x 3 + container cost x 1. A run keeps the rule it started with, so rows from before this change stay at 1.
-- Revert: ALTER TABLE code_run_credits DROP COLUMN charge_rule; the same for project_run_credits.
ALTER TABLE code_run_credits ADD COLUMN IF NOT EXISTS charge_rule smallint NOT NULL DEFAULT 1;
ALTER TABLE project_run_credits ADD COLUMN IF NOT EXISTS charge_rule smallint NOT NULL DEFAULT 1;
