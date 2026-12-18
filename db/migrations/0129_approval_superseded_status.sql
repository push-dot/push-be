-- O-60: a new message passes by an open choice card. That is not a refusal, so the card keeps
-- its own status and the next turn can still offer the unanswered question.
-- Revert: UPDATE approvals SET status = 'REJECTED' WHERE status = 'SUPERSEDED';
--         restore the 0025 status CHECK without 'SUPERSEDED'.

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_status_chk;
ALTER TABLE approvals ADD CONSTRAINT approvals_status_chk CHECK (status IN (
    'PENDING',
    'APPROVED',
    'DENIED',
    'EXPIRED',
    'CONSUMED',
    'REJECTED',
    'SUPERSEDED'
));

CREATE INDEX IF NOT EXISTS idx_approvals_open_questions
    ON approvals (conversation_id, created_at DESC)
    WHERE status IN ('PENDING', 'SUPERSEDED');