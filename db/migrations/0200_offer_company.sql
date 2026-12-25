-- The company an offer was sent for. Its sender acts on it while a member of that company.
-- No foreign key: the id of a deleted company matches nobody, so such an offer stays closed for its sender.
-- One offer for each sender, candidate and company; an offer without a company counts as one company.
-- Revert (one offer for each sender and candidate has to be left first):
--   ALTER TABLE offers ADD CONSTRAINT offers_sender_id_profile_user_id_key UNIQUE (sender_id, profile_user_id);
--   DROP INDEX offers_sender_profile_company_key;
--   ALTER TABLE offers DROP COLUMN company_id;

ALTER TABLE offers ADD COLUMN IF NOT EXISTS company_id uuid;

-- Filled where it can be proved: the company of the offer's posting, else a membership that is as old as the offer.
UPDATE offers o SET company_id = p.company_id FROM job_postings p
    WHERE o.company_id IS NULL AND p.id = o.posting_id;
UPDATE offers o SET company_id = m.company_id FROM company_members m
    WHERE o.company_id IS NULL AND m.user_id = o.sender_id AND m.created_at <= o.created_at;

CREATE UNIQUE INDEX IF NOT EXISTS offers_sender_profile_company_key
    ON offers (sender_id, profile_user_id, company_id) NULLS NOT DISTINCT;
ALTER TABLE offers DROP CONSTRAINT IF EXISTS offers_sender_id_profile_user_id_key;
