-- Track 8-1 (F-09, F-10, F-20, F-26, F-27, F-28, Y-14, O-121, O-123, O-141,
-- O-143, O-144, O-148, O-149): routines, event wakeups, per-day model budget,
-- event-trigger registry/receipts, suggestions and operational alerts.
--
-- Revert:
--   ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_chk, ADD CONSTRAINT approvals_kind_chk CHECK (kind IN (
--     'EVIDENCE_USE','DOCUMENT_FINALIZE','APPLICATION_SUBMIT','CLI_EXECUTE','DOCUMENT_EDIT','TOOL_ACTION',
--     'RESUME_GATE','EMPLOYER_GATE','SECURE_INPUT','LOGIN_METHOD','SECRET_USE','EVIDENCE_DRAFT'));
--   DROP TABLE IF EXISTS ops_alerts;
--   DROP TABLE IF EXISTS bot_suggestions;
--   DROP TABLE IF EXISTS bot_event_receipts;
--   DROP TABLE IF EXISTS bot_event_triggers;
--   DROP TABLE IF EXISTS bot_check_usage;
--   DROP TABLE IF EXISTS bot_wakeups;
--   DROP TABLE IF EXISTS bot_routines;

CREATE TABLE IF NOT EXISTS bot_routines (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    kind text NOT NULL CONSTRAINT bot_routines_kind_chk
        CHECK (kind IN ('look_around', 'check')),
    interval_minutes integer NOT NULL CONSTRAINT bot_routines_interval_chk
        CHECK (interval_minutes IN (240, 720, 1440)),
    enabled boolean NOT NULL DEFAULT true,
    consecutive_failures integer NOT NULL DEFAULT 0,
    disabled_reason text,
    last_run_at timestamptz,
    next_run_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (bot_id, kind)
);
CREATE INDEX IF NOT EXISTS bot_routines_due_idx
    ON bot_routines (enabled, next_run_at)
    WHERE enabled;

CREATE TABLE IF NOT EXISTS bot_wakeups (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    routine_id uuid REFERENCES bot_routines(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    dedupe_key text NOT NULL UNIQUE,
    slot_key text NOT NULL,
    scheduled_for timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'QUEUED' CONSTRAINT bot_wakeups_status_chk
        CHECK (status IN ('QUEUED', 'RUNNING', 'DONE', 'SKIPPED', 'FAILED')),
    reason text,
    model_called boolean NOT NULL DEFAULT false,
    job_id uuid,
    source text NOT NULL DEFAULT 'routine' CONSTRAINT bot_wakeups_source_chk
        CHECK (source IN ('routine', 'event')),
    payload jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (routine_id, slot_key)
);
CREATE INDEX IF NOT EXISTS bot_wakeups_bot_idx
    ON bot_wakeups (bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_wakeups_job_idx
    ON bot_wakeups (job_id) WHERE job_id IS NOT NULL;

-- Only checks that actually call a model count against the plan's daily cap.
CREATE TABLE IF NOT EXISTS bot_check_usage (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kst_day date NOT NULL,
    model_calls integer NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, kst_day)
);

-- F-10: every target a Bot can be woken by. INTERNAL rows are always active;
-- external rows stay registered while their feature flag is off and are skipped.
CREATE TABLE IF NOT EXISTS bot_event_triggers (
    bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    service text NOT NULL CONSTRAINT bot_event_triggers_service_chk
        CHECK (service IN ('INTERNAL', 'GMAIL', 'GOOGLE_CALENDAR', 'GOOGLE_DRIVE', 'EMAIL')),
    event_type text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    last_checked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (bot_id, service, event_type)
);

CREATE TABLE IF NOT EXISTS bot_event_receipts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    service text NOT NULL,
    event_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (bot_id, service, event_key)
);
CREATE INDEX IF NOT EXISTS bot_event_receipts_bot_idx
    ON bot_event_receipts (bot_id, created_at DESC);

-- O-144: one active suggestion per normalized key; the key matches check_feedback.
CREATE TABLE IF NOT EXISTS bot_suggestions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id uuid REFERENCES bots(id) ON DELETE CASCADE,
    item_key text NOT NULL CONSTRAINT bot_suggestions_key_chk
        CHECK (char_length(item_key) BETWEEN 1 AND 200),
    title text NOT NULL CONSTRAINT bot_suggestions_title_chk
        CHECK (char_length(title) BETWEEN 1 AND 300),
    body text NOT NULL DEFAULT '',
    source_kind text,
    source_id text,
    status text NOT NULL DEFAULT 'active' CONSTRAINT bot_suggestions_status_chk
        CHECK (status IN ('active', 'dismissed', 'done')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, item_key)
);
CREATE INDEX IF NOT EXISTS bot_suggestions_active_idx
    ON bot_suggestions (user_id, status, created_at DESC);

-- O-149: provider failures stay out of the user's thread. Operators read them here
-- (and, when ALERT_EMAIL_TO is set, by mail).
CREATE TABLE IF NOT EXISTS ops_alerts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL,
    detail text NOT NULL DEFAULT '',
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ops_alerts_kind_idx
    ON ops_alerts (kind, created_at DESC);

-- F-09: offer_check is a write-less choice card. It is not a TOOL_ACTION, so
-- answering it records the choice without resuming a run or changing user data.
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
    'CHECK_OFFER'
));
