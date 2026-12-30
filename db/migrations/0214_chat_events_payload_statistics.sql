-- No query is planned by the content of the payload, and sorting it made ANALYZE slow.
ALTER TABLE chat_events ALTER COLUMN payload SET STATISTICS 0;
