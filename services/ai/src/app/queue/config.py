import os
from datetime import timedelta

STREAM_MAXLEN = 100_000
# Job numbers are kept this long after a message was queued.
STREAM_KEEP = timedelta(days=30)
DELAYED_KEY = "q:delayed"
# Booked follow-ups of core by their time, as "id|attempts".
FOLLOWUP_KEY = "q:followups"
# Core compares the time with the database's clock; a call a moment early would find nothing.
FOLLOWUP_SLACK_S = 5
FOLLOWUP_RETRY_S = 60
FOLLOWUP_RETRIES = 10
DEAD_QUEUE = "q:dead"
# Also the Postgres safety net while idle. Neon stays awake ~5 minutes after each pass,
# so this must stay well above that.
SWEEP_S = 60 * 60
ALERT_S = 60
BALANCE_S = 10 * 60
# The fast tick between the maintenance sweeps: it promotes due retries (Redis) every time,
# and runs the Postgres pass (requeue stale jobs, dispatch the outbox, rehydrate) only while
# jobs are in flight.
# A retry waits in q:delayed and a dead worker's job waits for it, so it must be shorter than the first backoff.
PROMOTE_S = 15
# A kick keeps its connection for the next one and drops a query on it after this long, under core's 5 s kick limit.
# The connection is closed after db.POOL_IDLE_S, so it does not keep the database awake.
KICK_DB_TIMEOUT_S = 2
# A parked job (slot limit, retry, held turn) starts within this long of its time. This pass uses Redis only, so it
# runs while idle too and leaves the database asleep.
RELEASE_S = 1
# While idle the fast tick still reads the pending outbox this often, catching a kick core lost after its timed-out
# retry; 30 minutes keeps Neon awake ~17% of idle time (each read holds it ~5 minutes) instead of ~50% at 10.
IDLE_OUTBOX_S = 1800
PAUSE_PREFIX = "pause:"
ALERT_PREFIX = "alert:"
# One member per 5xx the gateway answered (POST /internal/server-error on the dispatcher).
SERVER_ERRORS_KEY = "signal:server_errors"
# The last hourly balance report of core (POST /internal/ai-balance).
BALANCE_KEY = "signal:ai_balance"

# push-bot's worker is group "ai" (q:chat*, q:document); push-agent's is "agent" (q:agent*).
QUEUE_GROUPS = {
    "q:chat:priority": "ai",
    "q:chat": "ai",
    "q:agent:priority": "agent",
    "q:agent": "agent",
    "q:document": "ai",
    "q:ingest": "ingest",
    "q:notify": "notify",
}

# The stream each turn type is consumed from. A worker that gets the other service's turn sends it there.
TURN_QUEUES = {"chat": "q:chat", "employer_ai": "q:agent"}

_HEARTBEAT_DEFAULTS = {
    "chat": ("HEARTBEAT_LIMIT_CHAT_S", 120),
    "employer_ai": ("HEARTBEAT_LIMIT_EMPLOYER_AI_S", 120),
    "document": ("HEARTBEAT_LIMIT_DOCUMENT_S", 300),
    "fit": ("HEARTBEAT_LIMIT_FIT_S", 180),
    "ingest": ("HEARTBEAT_LIMIT_INGEST_S", 600),
    "notify": ("HEARTBEAT_LIMIT_NOTIFY_S", 60),
}

# Wall-clock cap per handler run; heartbeats keep a hung handler "alive", so this ends it.
_DEADLINE_DEFAULTS = {
    "chat": ("JOB_DEADLINE_CHAT_S", 900),
    "employer_ai": ("JOB_DEADLINE_EMPLOYER_AI_S", 900),
    "document": ("JOB_DEADLINE_DOCUMENT_S", 900),
    "fit": ("JOB_DEADLINE_FIT_S", 300),
    "ingest": ("JOB_DEADLINE_INGEST_S", 3600),
    "notify": ("JOB_DEADLINE_NOTIFY_S", 60),
}

_VISIBILITY_DEFAULTS = {
    "q:chat:priority": ("VISIBILITY_Q_CHAT_PRIORITY_S", 60),
    "q:chat": ("VISIBILITY_Q_CHAT_S", 60),
    "q:agent:priority": ("VISIBILITY_Q_AGENT_PRIORITY_S", 60),
    "q:agent": ("VISIBILITY_Q_AGENT_S", 60),
    "q:document": ("VISIBILITY_Q_DOCUMENT_S", 120),
    "q:ingest": ("VISIBILITY_Q_INGEST_S", 180),
    "q:notify": ("VISIBILITY_Q_NOTIFY_S", 30),
}


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    return int(raw)


def _resolve(defaults: dict[str, tuple[str, int]]) -> dict[str, int]:
    return {key: _env_int(env, value) for key, (env, value) in defaults.items()}


def heartbeat_limits() -> dict[str, int]:
    return _resolve(_HEARTBEAT_DEFAULTS)


def visibility_limits() -> dict[str, int]:
    return _resolve(_VISIBILITY_DEFAULTS)


def job_deadlines() -> dict[str, int]:
    return _resolve(_DEADLINE_DEFAULTS)
