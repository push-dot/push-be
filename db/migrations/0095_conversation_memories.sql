-- Bot conversation memory: each finished personal-bot turn, embedded, so a later turn in another thread can recall it.
-- Optional consent (개인정보보호법 22조 5항): stored and searched only while user_consents.conversation_memory is true.
-- Turning it off deletes every row (core-api routes/consents.ts). Deleting the message, the thread or the user deletes
-- the row through the foreign keys. The retention sweep (services/ai account_purge.py) deletes rows past the period.
-- Additive: code from before this file keeps working.
-- Revert: DROP TABLE conversation_memories; ALTER TABLE user_consents DROP COLUMN conversation_memory,
--         DROP COLUMN conversation_memory_at, DROP COLUMN conversation_memory_version;

ALTER TABLE user_consents
    ADD COLUMN conversation_memory boolean NOT NULL DEFAULT false,
    ADD COLUMN conversation_memory_at timestamptz,
    ADD COLUMN conversation_memory_version text;

CREATE TABLE conversation_memories (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    mode text NOT NULL,
    text text NOT NULL,
    embedding vector(1024) NOT NULL,
    embedding_model text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT conversation_memories_mode_chk CHECK (mode IN ('chat', 'project')),
    CONSTRAINT conversation_memories_text_chk CHECK (char_length(text) BETWEEN 1 AND 2000),
    UNIQUE (message_id, embedding_model)
);

CREATE INDEX conversation_memories_user_idx ON conversation_memories (user_id, embedding_model, mode);
CREATE INDEX conversation_memories_conversation_idx ON conversation_memories (conversation_id);
CREATE INDEX conversation_memories_created_idx ON conversation_memories (created_at);
CREATE INDEX conversation_memories_embedding_idx ON conversation_memories USING hnsw (embedding vector_cosine_ops);
CREATE INDEX conversation_memories_text_trgm ON conversation_memories USING gin (text gin_trgm_ops);
