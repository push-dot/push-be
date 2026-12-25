-- Parity seed for test/parity/harness.ts (PARITY_PG_URL). The goldens were recorded from the Python API,
-- which no longer serves these routes; core's answers on this seed are now the reference.
-- Clock: 2026-10-22T12:00:00Z. Token: "parity-token" for ME.
DO $$
DECLARE names text;
BEGIN
    SELECT string_agg(format('%I', tablename), ', ') INTO names
    FROM pg_tables WHERE schemaname = 'public';
    -- The audit tables refuse TRUNCATE. Only this empties them: triggers are off in this
    -- transaction for this one statement (the test database owner is a superuser).
    PERFORM set_config('session_replication_role', 'replica', true);
    EXECUTE 'TRUNCATE ' || names || ' CASCADE';
    PERFORM set_config('session_replication_role', 'origin', true);
END $$;

INSERT INTO users (id, provider, provider_subject, display_name, plan, created_at) VALUES
    ('11111111-1111-4111-8111-111111111111', 'email', 'me@parity.test', 'Me', 'PRO', '2026-01-01T00:00:00Z'),
    ('22222222-2222-4222-8222-222222222222', 'email', 'other@parity.test', 'Other', 'FREE', '2026-01-01T00:00:00Z');

-- Without the agreement every route answers 403.
INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, privacy_at)
SELECT id, '1.3', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM users;

INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES
    ('a0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'parity-refresh', '2099-01-01T00:00:00Z');

INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at) VALUES
    ('a0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
     encode(sha256('parity-token'::bytea), 'hex'), 'a0000000-0000-4000-8000-000000000001', '2099-01-01T00:00:00Z');

INSERT INTO jobs (id, user_id, company, title, source_kind, source_text, created_at, updated_at) VALUES
    ('b0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'Acme', 'Backend Engineer', 'TEXT', 'Go and Postgres', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
    ('b0000000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'Other Co', 'Designer', 'TEXT', 'Figma', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');

INSERT INTO applications (id, user_id, revision, job_id, company, title, stage, notes, applied_at, next_action_at, imported, created_at, updated_at) VALUES
    ('c0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 3, 'b0000000-0000-4000-8000-000000000001', 'Acme', 'Backend Engineer', 'PREPARING', 'first', NULL, '2026-10-30T09:00:00Z', false, '2026-10-02T00:00:00Z', '2026-10-05T00:00:00.123456Z'),
    ('c0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 1, 'b0000000-0000-4000-8000-000000000001', 'Acme', 'Platform Engineer', 'APPLIED', '', '2026-10-03T00:00:00Z', NULL, false, '2026-10-03T00:00:00Z', '2026-10-03T00:00:00Z'),
    ('c0000000-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 1, 'b0000000-0000-4000-8000-000000000002', 'Other Co', 'Designer', 'DISCOVERED', '', NULL, NULL, false, '2026-10-04T00:00:00Z', '2026-10-04T00:00:00Z'),
    ('c0000000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', 1, 'b0000000-0000-4000-8000-000000000001', 'Beta', 'Rejected Role', 'REJECTED', '', NULL, NULL, true, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z');
-- Same backfill migration 0036 ran on every application that existed before it.
UPDATE applications SET stage_entered_at = jsonb_build_object(stage, created_at) WHERE stage_entered_at = '{}'::jsonb;

INSERT INTO application_events (id, user_id, application_id, type, payload, created_at) VALUES
    ('c1000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000001', 'STAGE_CHANGED', '{"from": "DISCOVERED", "to": "PREPARING"}', '2026-10-04T00:00:00Z'),
    ('c1000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000001', 'IMPORTED', '{"stage": "PREPARING", "appliedAt": null}', '2026-10-03T00:00:00Z');

INSERT INTO gap_analyses (id, user_id, application_id, job_id, job_revision, fit_score, method, created_at) VALUES
    ('c2000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 1, 64, 'RULE_BASED', '2026-10-04T00:00:00Z'),
    ('c2000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 1, 72, 'RULE_BASED', '2026-10-05T00:00:00Z');

INSERT INTO documents (id, user_id, revision, application_id, title, kind, template, status, created_at, updated_at) VALUES
    ('d0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 2, 'c0000000-0000-4000-8000-000000000001', 'Resume', 'RESUME', 'SIMPLE', 'FINALIZED', '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z'),
    ('d0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 1, 'c0000000-0000-4000-8000-000000000002', 'Other app resume', 'RESUME', 'SIMPLE', 'DRAFT', '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z');

INSERT INTO document_versions (id, user_id, document_id, application_id, number, content, created_at) VALUES
    ('d1000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'd0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, '{"type": "doc", "content": []}', '2026-10-02T00:00:00Z'),
    ('d1000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'd0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 2, '{"type": "doc", "content": []}', '2026-10-02T00:00:01Z'),
    ('d1000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'd0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000002', 1, '{"type": "doc", "content": []}', '2026-10-02T00:00:00Z');

UPDATE documents SET latest_version_id = 'd1000000-0000-4000-8000-000000000002', finalized_version_id = 'd1000000-0000-4000-8000-000000000001'
    WHERE id = 'd0000000-0000-4000-8000-000000000001';
UPDATE documents SET latest_version_id = 'd1000000-0000-4000-8000-000000000003'
    WHERE id = 'd0000000-0000-4000-8000-000000000002';

INSERT INTO submission_drafts (id, user_id, application_id, application_revision, mode, adapter, document_version_ids, confirmed_submitted, payload_hash, created_at) VALUES
    ('e0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000001', 3, 'MANUAL_RECORD', NULL, '["d1000000-0000-4000-8000-000000000001"]', true, 'hash-draft-1', '2026-10-06T00:00:00Z'),
    ('e0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000001', 3, 'MANUAL_RECORD', NULL, '["d1000000-0000-4000-8000-000000000001"]', false, 'hash-draft-2', '2026-10-06T00:00:00Z');

INSERT INTO approvals (id, user_id, revision, kind, application_id, target_id, payload_hash, status, expires_at, decided_at, created_at, updated_at) VALUES
    ('e1000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 2, 'APPLICATION_SUBMIT', 'c0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 'hash-draft-1', 'APPROVED', '2099-01-01T00:00:00Z', '2026-10-06T00:00:00Z', '2026-10-06T00:00:00Z', '2026-10-06T00:00:00Z'),
    ('e1000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 1, 'APPLICATION_SUBMIT', 'c0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000002', 'hash-draft-2', 'PENDING', '2099-01-01T00:00:00Z', NULL, '2026-10-06T00:00:00Z', '2026-10-06T00:00:00Z');

INSERT INTO submissions (id, user_id, application_id, mode, adapter, status, document_version_ids, approval_id, created_at, updated_at) VALUES
    ('e2000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'c0000000-0000-4000-8000-000000000002', 'MANUAL_RECORD', NULL, 'SUCCEEDED', '[]', NULL, '2026-10-03T00:00:00Z', '2026-10-03T00:00:00Z');

INSERT INTO career_evidence (id, user_id, kind, title, source_text, created_at, updated_at) VALUES
    ('f0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'PROJECT', 'Payments', 'Built payments', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');

-- sources group
-- The bytes live in R2: parity-sources.test.ts puts them in the FILES and IMAGES buckets under these keys.
INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, object_key, page_count, origin) VALUES
    ('f1000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'notes.txt', 'text/plain', 12, 'sha-notes', 'db://sources/f1000000-0000-4000-8000-000000000001', 'STORED', '2026-10-03T00:00:00.5Z', 'sources/f1000000-0000-4000-8000-000000000001', NULL, 'UPLOAD'),
    ('f1000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'resume.pdf', 'application/pdf', 9, 'sha-pdf', 'db://sources/f1000000-0000-4000-8000-000000000002', 'STORED', '2026-10-03T00:00:00Z', 'sources/f1000000-0000-4000-8000-000000000002', 2, 'UPLOAD'),
    ('f1000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'old.md', 'text/markdown', 3, 'sha-md', 'db://sources/f1000000-0000-4000-8000-000000000003', 'STORED', '2026-09-30T00:00:00Z', 'sources/f1000000-0000-4000-8000-000000000003', NULL, 'AI'),
    ('f1000000-0000-4000-8000-000000000004', '22222222-2222-4222-8222-222222222222', 'other.txt', 'text/plain', 5, 'sha-other', 'db://sources/f1000000-0000-4000-8000-000000000004', 'STORED', '2026-10-03T00:00:00Z', 'sources/f1000000-0000-4000-8000-000000000004', NULL, 'UPLOAD');

INSERT INTO career_evidence (id, user_id, revision, kind, title, source_text, source_url, skills, verification_status, provenance, supersedes_id, archived, created_at, updated_at) VALUES
    ('f0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 2, 'RESUME', 'From resume', 'Payments lead', 'https://example.com/cv', '["Go", "SQL"]', 'USER_PROVIDED', '{"sourceId": "f1000000-0000-4000-8000-000000000002", "contentHash": "abc", "sourceLocation": {"start": 0, "end": 5, "unit": "CODE_POINT"}}', NULL, false, '2026-10-02T00:00:00Z', '2026-10-02T00:00:00Z'),
    ('f0000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 1, 'SKILL', 'Old skill', 'Perl', NULL, '[]', 'USER_PROVIDED', '{}', NULL, true, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
    ('f0000000-0000-4000-8000-000000000004', '22222222-2222-4222-8222-222222222222', 1, 'PROJECT', 'Not mine', 'Hidden', NULL, '[]', 'USER_PROVIDED', '{}', NULL, false, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');

INSERT INTO upload_images (key, user_id, mime_type, object_key, size, created_at) VALUES
    ('0123456789abcdef0123456789abcdef.png', '11111111-1111-4111-8111-111111111111', 'image/png', 'images/0123456789abcdef0123456789abcdef.png', 16, '2026-10-01T00:00:00Z');

-- experiments group
INSERT INTO experiments (key, variants, status, exclusion_group, created_at, updated_at) VALUES
    ('onboarding', '["control", "short"]', 'active', '', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
    ('retired', '["old", "new"]', 'ended', '', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
    ('group-a', '["a1", "a2"]', 'active', 'grp', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
    ('group-b', '["b1", "b2"]', 'active', 'grp', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
    ('empty', '[]', 'active', '', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');

INSERT INTO experiment_assignments (experiment_key, user_id, variant, created_at) VALUES
    ('onboarding', '22222222-2222-4222-8222-222222222222', 'short', '2026-10-02T00:00:00Z');

INSERT INTO experiment_events (id, experiment_key, user_id, variant, event, created_at) VALUES
    ('f2000000-0000-4000-8000-000000000001', 'onboarding', '22222222-2222-4222-8222-222222222222', 'short', 'exposure', '2026-10-02T00:00:00Z'),
    ('f2000000-0000-4000-8000-000000000002', 'onboarding', '22222222-2222-4222-8222-222222222222', 'short', 'exposure', '2026-10-02T00:00:01Z'),
    ('f2000000-0000-4000-8000-000000000003', 'onboarding', '22222222-2222-4222-8222-222222222222', 'short', 'conversion', '2026-10-02T00:00:02Z');

-- interviews group
INSERT INTO calendar_events (id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, created_at, updated_at) VALUES
    ('f3000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 1, 'c0000000-0000-4000-8000-000000000001', 'INTERVIEW', 'Tech interview', '2026-11-03T01:00:00Z', '2026-11-03T02:00:00Z', 'Asia/Seoul', 'LOCAL', NULL, '', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z');

INSERT INTO interviews (id, user_id, revision, application_id, title, scheduled_at, duration_minutes, event_id, evidence_ids, company_sources, notes, reflection, created_at, updated_at) VALUES
    ('f4000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 2, 'c0000000-0000-4000-8000-000000000001', 'Tech interview', '2026-11-03T01:00:00Z', 60, 'f3000000-0000-4000-8000-000000000001', '["f0000000-0000-4000-8000-000000000001"]', '[{"sourceUrl": "https://acme.example/blog", "sourceText": "Acme ships weekly", "accessedAt": "2026-10-01T00:00:00Z"}]', 'bring laptop', '', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z'),
    ('f4000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 1, 'c0000000-0000-4000-8000-000000000002', 'Culture fit', '2026-12-01T05:00:00.250Z', NULL, NULL, '[]', '[]', '', 'went ok', '2026-10-06T00:00:00Z', '2026-10-06T00:00:00Z'),
    ('f4000000-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 1, 'c0000000-0000-4000-8000-000000000003', 'Not mine', '2026-11-03T01:00:00Z', NULL, NULL, '[]', '[]', '', '', '2026-10-06T00:00:00Z', '2026-10-06T00:00:00Z');

-- projects group
INSERT INTO project_blueprints (id, user_id, revision, application_id, gap_analysis_id, title, skills, problem, solution, tasks, completion_criteria, metrics, estimated_effort, state, created_at, updated_at) VALUES
    ('f5000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 1, 'c0000000-0000-4000-8000-000000000001', 'c2000000-0000-4000-8000-000000000001', '결제 재시도 큐', '["Go", "Kafka"]', '결제가 실패하면 다시 시도한다', '지연 큐를 만든다',
     '[{"id": "t1", "title": "큐 만들기", "description": "Redis 지연 큐", "acceptance": ["runs locally", "tests pass"]}]', '["committed to a remote repository"]',
     '[{"name": "test_coverage", "unit": "percent", "measurement": "coverage report", "target": 80}]', '{"minHours": 4, "maxHours": 16}', 'DRAFT', '2026-10-07T00:00:00Z', '2026-10-07T00:00:00Z'),
    ('f5000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 3, 'c0000000-0000-4000-8000-000000000001', 'c2000000-0000-4000-8000-000000000001', 'Search service', '[]', 'p', 's', '[]', '[]', '[]', '{"minHours": 1, "maxHours": 2}', 'SELECTED', '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z'),
    ('f5000000-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 1, 'c0000000-0000-4000-8000-000000000003', 'c2000000-0000-4000-8000-000000000001', 'Not mine', '[]', '', '', '[]', '[]', '[]', '{"minHours": 0, "maxHours": 0}', 'DRAFT', '2026-10-08T00:00:00Z', '2026-10-08T00:00:00Z');

INSERT INTO cli_runs (id, user_id, revision, project_id, application_id, provider, working_directory, executable, arguments, prompt, payload_hash, state, launch_status, approval_id, device_id, detected_version, started_at, finished_at, failure_reason, exit_code, commit_sha, stdout_hash, stderr_hash, created_at, updated_at) VALUES
    ('f6000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 1, 'f5000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'CODEX', '/work/search', 'codex', '[]', 'build it', 'ph-1', 'APPROVAL_REQUIRED', 'NOT_CLAIMED', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-09T00:00:00Z', '2026-10-09T00:00:00Z'),
    ('f6000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 2, 'f5000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'CODEX', '/work/search', 'codex', '[]', 'build it', 'ph-2', 'RUNNING', 'CLAIMED', NULL, 'dev-1', '1.0', '2026-10-09T01:00:00Z', NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-09T00:00:01Z', '2026-10-09T01:00:00Z'),
    ('f6000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 4, 'f5000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'CODEX', '/work/search', 'codex', '[]', 'build it', 'ph-3', 'VERIFYING', 'FINISHED', NULL, 'dev-1', '1.0', '2026-10-09T01:00:00Z', '2026-10-09T02:00:00Z', NULL, 0, 'abc123', 'so', 'se', '2026-10-09T00:00:02Z', '2026-10-09T02:00:00Z'),
    ('f6000000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', 3, 'f5000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'CLAUDE_CODE', '/work/search', 'claude', '[]', 'test it', 'ph-4', 'RUNNING', 'STARTED', NULL, 'dev-1', '2.0', '2026-10-09T01:00:00Z', NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-09T00:00:03Z', '2026-10-09T01:00:00Z'),
    ('f6000000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111', 3, 'f5000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'CODEX', '/work/search', 'codex', '[]', 'lost', 'ph-5', 'RUNNING', 'UNKNOWN', NULL, 'dev-1', '1.0', '2026-10-09T01:00:00Z', NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-09T00:00:04Z', '2026-10-09T01:00:00Z'),
    ('f6000000-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111111', 3, 'f5000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'CODEX', '/work/search', 'codex', '[]', 'lost too', 'ph-6', 'RUNNING', 'UNKNOWN', NULL, 'dev-1', '1.0', '2026-10-09T01:00:00Z', NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-09T00:00:05Z', '2026-10-09T01:00:00Z'),
    ('f6000000-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111111', 1, 'f5000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'CODEX', '/work/search', 'codex', '[]', 'stale approval', 'ph-7', 'APPROVAL_REQUIRED', 'NOT_CLAIMED', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-10-09T00:00:06Z', '2026-10-09T00:00:06Z');

INSERT INTO approvals (id, user_id, revision, kind, application_id, target_id, target_revision, payload_hash, status, expires_at, decided_at, created_at, updated_at) VALUES
    ('e1000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 2, 'CLI_EXECUTE', 'c0000000-0000-4000-8000-000000000001', 'f6000000-0000-4000-8000-000000000001', 1, 'ph-1', 'APPROVED', '2099-01-01T00:00:00Z', '2026-10-09T00:00:00Z', '2026-10-09T00:00:00Z', '2026-10-09T00:00:00Z'),
    ('e1000000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', 2, 'CLI_EXECUTE', 'c0000000-0000-4000-8000-000000000001', 'f6000000-0000-4000-8000-000000000007', 5, 'ph-7', 'APPROVED', '2099-01-01T00:00:00Z', '2026-10-09T00:00:00Z', '2026-10-09T00:00:00Z', '2026-10-09T00:00:00Z'),
    ('e1000000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111', 2, 'CLI_EXECUTE', 'c0000000-0000-4000-8000-000000000001', 'f6000000-0000-4000-8000-000000000007', NULL, 'ph-7', 'APPROVED', '2026-10-01T00:00:00Z', '2026-09-09T00:00:00Z', '2026-09-09T00:00:00Z', '2026-09-09T00:00:00Z');

INSERT INTO project_evidence (id, user_id, revision, project_id, run_id, commit_url, commit_sha, test_results, metrics, summary, status, verification_method, verified_at, career_evidence_id, created_at, updated_at) VALUES
    ('f7000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 1, 'f5000000-0000-4000-8000-000000000002', 'f6000000-0000-4000-8000-000000000003', 'https://github.com/me/search/commit/abc123', 'abc123', '{"testCommand": "go test ./...", "testOutput": "ok", "exitCode": 0}', '[{"name": "p95", "value": 12.5, "unit": "ms"}]', 'fast', 'PENDING', NULL, NULL, NULL, '2026-10-10T00:00:00Z', '2026-10-10T00:00:00Z');


-- integrations group (AES key: bytes 0..31; fake tokens only)
INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, scopes, token_expires_at, gmail_history_id, calendar_sync_token, last_synced_at, created_at, updated_at) VALUES
    ('11111111-1111-4111-8111-111111111111', decode('16b7c8056ee6e2f6b529e1940473a4f79d4a4f9c', 'hex'), decode('010101010101010101010101', 'hex'), decode('e95c348b723a2738d78589c1dbe9642016a2fffc', 'hex'), decode('020202020202020202020202', 'hex'), '["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/calendar.events.owned"]', '2099-01-01T00:00:00Z', '100', 'sync-1', '2026-10-20T00:00:00Z', '2026-10-01T00:00:00Z', '2026-10-20T00:00:00Z');

INSERT INTO google_messages (id, user_id, external_id, thread_id, application_id, sender, subject, snippet, received_at, created_at) VALUES
    ('f8000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'old-1', 't-1', NULL, 'recruiter@acme.example', '면접 안내', '안녕하세요', '2026-10-18T00:00:00Z', '2026-10-18T00:00:00Z'),
    ('f8000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'old-2', 't-2', 'c0000000-0000-4000-8000-000000000001', 'hr@acme.example', 'Offer', 'Congrats', NULL, '2026-10-19T00:00:00Z'),
    ('f8000000-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 'other-1', 't-3', NULL, 'x@y', 'Not mine', '', NULL, '2026-10-19T00:00:00Z');

INSERT INTO calendar_events (id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, created_at, updated_at) VALUES
    ('f3000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 1, NULL, 'CUSTOM', 'Synced call', '2026-11-05T01:00:00Z', '2026-11-05T02:00:00Z', 'Asia/Seoul', 'GOOGLE', 'gev-1', '', '2026-10-20T00:00:00Z', '2026-10-20T00:00:00Z'),
    ('f3000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 1, NULL, 'CUSTOM', 'To cancel', '2026-11-06T01:00:00Z', '2026-11-06T02:00:00Z', 'UTC', 'GOOGLE', 'gev-gone', '', '2026-10-20T00:00:01Z', '2026-10-20T00:00:01Z');

INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at, used_at, created_at) VALUES
    ('code-valid', '11111111-1111-4111-8111-111111111111', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', '{"ciphertext": "lWldtWj3IWWKMm0bo4huJzg3gt20nUuTrp1kb2FE2zfoa2ixzuIZx3KLZnwfZlN/hPRbjInRJcVOmG4rp82ULjO695J78VP1J+UjIKc/KAHPpNjzdO8s0CESTQVL4ViL3o7VjNnCpudiLWhStIqx/wOE3hr71veenhpdcJ5LGLajcIXVDi24piMMp7AtCmGRO5vrwWK9vxexKHi7C3MezgO6C+EsonSOWLUfOaNd/JBuvK/5+9UGwH8MxOZsqIqX3g==", "nonce": "AwMDAwMDAwMDAwMD"}', '2026-10-22T12:01:00Z', NULL, '2026-10-22T11:59:30Z'),
    ('code-used', '11111111-1111-4111-8111-111111111111', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', '{"ciphertext": "lWldtWj3IWWKMm0bo4huJzg3gt20nUuTrp1kb2FE2zfoa2ixzuIZx3KLZnwfZlN/hPRbjInRJcVOmG4rp82ULjO695J78VP1J+UjIKc/KAHPpNjzdO8s0CESTQVL4ViL3o7VjNnCpudiLWhStIqx/wOE3hr71veenhpdcJ5LGLajcIXVDi24piMMp7AtCmGRO5vrwWK9vxexKHi7C3MezgO6C+EsonSOWLUfOaNd/JBuvK/5+9UGwH8MxOZsqIqX3g==", "nonce": "AwMDAwMDAwMDAwMD"}', '2026-10-22T12:01:00Z', '2026-10-22T11:59:40Z', '2026-10-22T11:59:30Z'),
    ('code-expired', '11111111-1111-4111-8111-111111111111', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', '{"ciphertext": "lWldtWj3IWWKMm0bo4huJzg3gt20nUuTrp1kb2FE2zfoa2ixzuIZx3KLZnwfZlN/hPRbjInRJcVOmG4rp82ULjO695J78VP1J+UjIKc/KAHPpNjzdO8s0CESTQVL4ViL3o7VjNnCpudiLWhStIqx/wOE3hr71veenhpdcJ5LGLajcIXVDi24piMMp7AtCmGRO5vrwWK9vxexKHi7C3MezgO6C+EsonSOWLUfOaNd/JBuvK/5+9UGwH8MxOZsqIqX3g==", "nonce": "AwMDAwMDAwMDAwMD"}', '2026-10-22T11:00:00Z', NULL, '2026-10-22T10:59:00Z'),
    ('code-other', '22222222-2222-4222-8222-222222222222', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', '{"ciphertext": "lWldtWj3IWWKMm0bo4huJzg3gt20nUuTrp1kb2FE2zfoa2ixzuIZx3KLZnwfZlN/hPRbjInRJcVOmG4rp82ULjO695J78VP1J+UjIKc/KAHPpNjzdO8s0CESTQVL4ViL3o7VjNnCpudiLWhStIqx/wOE3hr71veenhpdcJ5LGLajcIXVDi24piMMp7AtCmGRO5vrwWK9vxexKHi7C3MezgO6C+EsonSOWLUfOaNd/JBuvK/5+9UGwH8MxOZsqIqX3g==", "nonce": "AwMDAwMDAwMDAwMD"}', '2026-10-22T12:01:00Z', NULL, '2026-10-22T11:59:30Z');

INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, expires_at, created_at, user_id, purpose, final_uri) VALUES
    ('state-ok', 'google', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', 'http://testserver/api/v1/integrations/google/callback', '2026-10-22T12:05:00Z', '2026-10-22T11:55:00Z', '11111111-1111-4111-8111-111111111111', 'GOOGLE', 'http://localhost:5174/integrations/google/callback'),
    ('state-default', 'google', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', 'http://testserver/api/v1/integrations/google/callback', '2026-10-22T12:05:00Z', '2026-10-22T11:55:00Z', '11111111-1111-4111-8111-111111111111', 'GOOGLE', ''),
    ('state-old', 'google', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', 'http://testserver/api/v1/integrations/google/callback', '2026-10-22T11:00:00Z', '2026-10-22T10:50:00Z', '11111111-1111-4111-8111-111111111111', 'GOOGLE', ''),
    ('state-login', 'google', 'ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA', 'http://testserver/api/v1/auth/google/callback', '2026-10-22T12:05:00Z', '2026-10-22T11:55:00Z', NULL, 'LOGIN', '');

