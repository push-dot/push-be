-- Entry to the push-bot app, separate from the account: the Push app ignores it.
-- One row per personal account that asked to enter. WAITLISTED until an open seat, an invite or the staff list admits it.
CREATE TABLE bot_access (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'WAITLISTED',
    source text,
    seat integer UNIQUE,
    invites_left integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    admitted_at timestamptz,
    CONSTRAINT bot_access_status_chk CHECK (status IN ('WAITLISTED', 'ADMITTED')),
    CONSTRAINT bot_access_source_chk CHECK (source IN ('OPEN', 'INVITE', 'STAFF')),
    CONSTRAINT bot_access_admitted_chk CHECK ((status = 'ADMITTED') = (source IS NOT NULL AND admitted_at IS NOT NULL)),
    CONSTRAINT bot_access_seat_chk CHECK ((seat IS NOT NULL) = (source IS NOT DISTINCT FROM 'OPEN')),
    CONSTRAINT bot_access_invites_left_chk CHECK (invites_left >= 0)
);

CREATE INDEX bot_access_waitlist_idx ON bot_access (created_at) WHERE status = 'WAITLISTED';

-- The open seats handed out so far. The conditional UPDATE on this one row is what keeps concurrent joins under the cap.
CREATE TABLE bot_open_seats (
    id integer PRIMARY KEY DEFAULT 1,
    taken integer NOT NULL DEFAULT 0,
    CONSTRAINT bot_open_seats_single_chk CHECK (id = 1),
    CONSTRAINT bot_open_seats_taken_chk CHECK (taken >= 0)
);

INSERT INTO bot_open_seats (id, taken) VALUES (1, 0) ON CONFLICT DO NOTHING;

-- A one-time link. used_at marks it spent; used_by goes NULL when that account is purged, and the link stays spent.
CREATE TABLE bot_invites (
    code text PRIMARY KEY,
    inviter_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    used_by uuid UNIQUE REFERENCES users(id) ON DELETE SET NULL,
    used_at timestamptz
);

CREATE INDEX bot_invites_inviter_idx ON bot_invites (inviter_id, created_at);
