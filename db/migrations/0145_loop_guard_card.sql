-- 2-4: a third identical read tool call in a turn is refused and asks the user with a LOOP_GUARD card.
-- Revert:
--   ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_chk, ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
--     'EVIDENCE_USE','DOCUMENT_FINALIZE','APPLICATION_SUBMIT','CLI_EXECUTE','DOCUMENT_EDIT','TOOL_ACTION',
--     'RESUME_GATE','EMPLOYER_GATE','SECURE_INPUT','LOGIN_METHOD','SECRET_USE','EVIDENCE_DRAFT','CHECK_OFFER'));

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_chk;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
    'EVIDENCE_USE',
    'DOCUMENT_FINALIZE',
    'APPLICATION_SUBMIT',
    'CLI_EXECUTE',
    'DOCUMENT_EDIT',
    'TOOL_ACTION',
    'RESUME_GATE',
    'EMPLOYER_GATE',
    'SECURE_INPUT',
    'LOGIN_METHOD',
    'SECRET_USE',
    'EVIDENCE_DRAFT',
    'CHECK_OFFER',
    'LOOP_GUARD'
));