-- approvals takes the kind of a project run through GitHub Actions.
-- Revert:
--   ALTER TABLE approvals DROP CONSTRAINT approvals_kind_chk, ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
--     'EVIDENCE_USE','DOCUMENT_FINALIZE','APPLICATION_SUBMIT','CLI_EXECUTE','DOCUMENT_EDIT','TOOL_ACTION',
--     'RESUME_GATE','EMPLOYER_GATE','SECURE_INPUT','LOGIN_METHOD','SECRET_USE','EVIDENCE_DRAFT','CHECK_OFFER',
--     'LOOP_GUARD')) NOT VALID;
--   (rows of kind PROJECT_RUN have to go before the constraint is validated again)

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_chk, ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
    'EVIDENCE_USE',
    'DOCUMENT_FINALIZE',
    'APPLICATION_SUBMIT',
    'CLI_EXECUTE',
    'PROJECT_RUN',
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
)) NOT VALID;
ALTER TABLE approvals VALIDATE CONSTRAINT approvals_kind_chk;
