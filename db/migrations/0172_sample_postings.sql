-- A labelled example posting. Nobody reads an application to it, so the server refuses one.
ALTER TABLE job_postings ADD COLUMN IF NOT EXISTS is_sample boolean NOT NULL DEFAULT false;

UPDATE job_postings SET is_sample = true
WHERE NOT is_sample
  AND id IN (SELECT ('22222222-2222-4222-8222-2222222222' || lpad(n::text, 2, '0'))::uuid FROM generate_series(1, 12) AS n);
