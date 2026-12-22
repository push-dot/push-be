-- FOUND: the uploaded original holds a resident registration number (its stored text is masked) and the user has not
-- chosen yet. KEPT: the user keeps the original. NONE: nothing found, or the original was replaced by the masked text.
ALTER TABLE sources ADD COLUMN IF NOT EXISTS resident_number text NOT NULL DEFAULT 'NONE';

ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_resident_number_chk;
ALTER TABLE sources ADD CONSTRAINT sources_resident_number_chk CHECK (resident_number IN ('NONE', 'FOUND', 'KEPT'));
