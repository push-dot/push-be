-- Extraction quality of an uploaded source. UNKNOWN until ingest assesses it.
ALTER TABLE sources ADD COLUMN text_quality text NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE sources ADD CONSTRAINT sources_text_quality_chk
    CHECK (text_quality IN ('UNKNOWN', 'READABLE', 'UNREADABLE'));