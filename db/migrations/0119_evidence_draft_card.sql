-- A published Code project returns to the Bot as a career evidence draft. The draft is a PROJECT
-- career_evidence row and, in a bot thread, an EVIDENCE_DRAFT card the user can add, edit or skip.
-- Revert:
--   ALTER TABLE approvals DROP CONSTRAINT approvals_kind_chk, ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
--     'EVIDENCE_USE','DOCUMENT_FINALIZE','APPLICATION_SUBMIT','CLI_EXECUTE','DOCUMENT_EDIT','TOOL_ACTION',
--     'RESUME_GATE','EMPLOYER_GATE','SECURE_INPUT','LOGIN_METHOD','SECRET_USE'));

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
    'EVIDENCE_DRAFT'
));