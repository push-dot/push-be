-- Project evidence was never independently checked, so earlier VERIFIED rows become SELF_REPORTED; verified_at stays as the record of when it was marked. Idempotent.
UPDATE project_evidence SET status = 'SELF_REPORTED', verification_method = 'SELF_REPORTED' WHERE status = 'VERIFIED';
