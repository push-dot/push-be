-- 0186: search entries whose source was deleted while the entry was still being made. New ones can no longer be
-- written (services/ai rag/store.py checks the source first). Only entries of type 'source' without a source go.
-- Revert: none needed; an entry without a source has no reader.

DO $$
DECLARE
    removed bigint;
BEGIN
    DELETE FROM rag_nodes n
    WHERE n.source_type = 'source' AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = n.source_id);
    GET DIAGNOSTICS removed = ROW_COUNT;
    RAISE NOTICE '0186 removed % search entries without a source', removed;
END
$$;
