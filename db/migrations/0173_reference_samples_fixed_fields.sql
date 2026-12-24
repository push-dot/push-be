-- Shared reference data keeps fixed fields only: job category, years, scores, plan and document traits.
-- No row was ever written under the 2.0 agreement, so nothing is converted.
ALTER TABLE reference_samples DROP COLUMN IF EXISTS sentence_templates;
