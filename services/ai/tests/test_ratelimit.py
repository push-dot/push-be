from app.pg_values import PgError
from app.ratelimit import (
    REDIS_BREAKER_S,
    SlidingWindow,
    allow,
    allow_redis,
    reset_for_tests,
    sweep,
)


class _Pool:
    def __init__(self, hits=1, error=None):
        self.hits = hits
        self.error = error
        self.calls = []
        self.swept = False

    async def fetchval(self, sql, *args):
        self.calls.append((sql, args))
        if self.error is not None:
            raise self.error
        return self.hits

    async def execute(self, sql, *args):
        self.swept = True
        if self.error is not None:
            raise self.error


async def test_shared_counter_allows_until_limit():
    reset_for_tests()
    pool = _Pool(hits=1)
    moment = 1_700_000_000.0
    assert await allow(pool, "user", "u1", 2, now=moment) is True
    pool.hits = 2
    assert await allow(pool, "user", "u1", 2, now=moment) is True
    pool.hits = None
    assert await allow(pool, "user", "u1", 2, now=moment) is False
    bucket = pool.calls[0][1][0]
    assert bucket.startswith("user:u1:")
    assert "rate_limits" in pool.calls[0][0]
    assert "hits <" in pool.calls[0][0]
    assert pool.calls[0][1][2] == 2
    assert pool.calls[1][1][2] == 2
    assert await allow(pool, "user", "u1", 2, now=moment) is False
    assert len(pool.calls) == 2


async def test_full_bucket_does_not_increment():
    reset_for_tests()
    pool = _Pool(hits=None)
    assert await allow(pool, "user", "u1", 2, now=1_700_000_000.0) is False
    assert pool.calls[0][1][2] == 2


async def test_known_full_bucket_skips_the_shared_store():
    reset_for_tests()
    pool = _Pool(hits=None)
    moment = 1_700_000_000.0
    assert await allow(pool, "user", "u1", 2, now=moment) is False
    assert len(pool.calls) == 1
    assert await allow(pool, "user", "u1", 2, now=moment + 0.5) is False
    assert len(pool.calls) == 1


async def test_known_window_rollover_clears_the_local_cache():
    reset_for_tests()
    pool = _Pool(hits=1)
    assert await allow(pool, "user", "u1", 2, now=1_700_000_040.0) is True
    pool.hits = None
    assert await allow(pool, "user", "u1", 2, now=1_700_000_099.0) is False
    assert len(pool.calls) == 2
    pool.calls.clear()
    pool.hits = 1
    assert await allow(pool, "user", "u1", 2, now=1_700_000_100.0) is True
    assert len(pool.calls) == 1


async def test_missing_table_falls_back_to_memory_then_retries():
    reset_for_tests()
    missing = _Pool(error=PgError("42P01", 'relation "rate_limits" does not exist'))
    assert await allow(missing, "ip", "1.2.3.4", 1, now=1_700_000_000.0) is True
    assert await allow(missing, "ip", "1.2.3.4", 1, now=1_700_000_010.0) is False
    assert len(missing.calls) == 2
    ready = _Pool(hits=1)
    assert await allow(ready, "ip", "1.2.3.4", 1, now=1_700_000_020.0) is True


async def test_sweep_ignores_a_missing_table():
    reset_for_tests()
    pool = _Pool(error=PgError("42P01", 'relation "rate_limits" does not exist'))
    await sweep(pool)
    assert pool.swept is True


def test_sliding_window_counts_per_key_inside_the_window():
    from app.ratelimit import SlidingWindow
    rl = SlidingWindow(window_s=10)
    assert rl.allow("a", 2, 0) and rl.allow("a", 2, 1)
    assert not rl.allow("a", 2, 2)
    assert rl.allow("b", 2, 2)
    assert rl.allow("a", 2, 10.5)


async def test_redis_allow_deny_and_known_full_short_circuit(monkeypatch):
    reset_for_tests()
    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:6379/0")
    counts: dict[str, int] = {}
    mem = SlidingWindow()
    calls = {"n": 0}

    async def fake_consume(bucket: str, limit: int, ttl_s: int):
        calls["n"] += 1
        key = f"rl:{bucket}"
        n = counts.get(key, 0) + 1
        if n > limit:
            return None
        counts[key] = n
        return n

    monkeypatch.setattr("app.ratelimit._consume_redis", fake_consume)

    moment = 1_700_000_000.0
    assert await allow_redis("user", "u1", 2, mem, now=moment) is True
    assert await allow_redis("user", "u1", 2, mem, now=moment) is True
    assert await allow_redis("user", "u1", 2, mem, now=moment) is False
    assert counts["rl:user:u1:28333333"] == 2
    assert calls["n"] == 2
    assert await allow_redis("user", "u1", 2, mem, now=moment + 0.5) is False
    assert calls["n"] == 2


async def test_redis_failure_uses_memory_and_opens_breaker(monkeypatch):
    reset_for_tests()
    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:6379/0")
    mem = SlidingWindow()
    attempts = {"n": 0}

    async def boom(*_a, **_k):
        attempts["n"] += 1
        raise ConnectionError("redis down")

    monkeypatch.setattr("app.ratelimit._consume_redis", boom)
    moment = 1_700_000_000.0
    assert await allow_redis("user", "u1", 2, mem, now=moment) is True
    assert attempts["n"] == 1
    assert await allow_redis("user", "u2", 2, mem, now=moment + 1) is True
    assert attempts["n"] == 1
    later = moment + REDIS_BREAKER_S + 1
    await allow_redis("user", "u3", 2, mem, now=later)
    assert attempts["n"] == 2


def test_sliding_window_drops_the_least_recently_used_key_in_constant_time():
    # Past max_keys the old code rebuilt the whole dict on every request.
    from app.ratelimit import SlidingWindow
    rl = SlidingWindow(window_s=60, max_keys=3)
    for key in ("a", "b", "c"):
        assert rl.allow(key, 1, 0)
    assert not rl.allow("a", 1, 1)  # touching "a" makes "b" the oldest
    assert rl.allow("d", 1, 1)
    assert len(rl) == 3
    assert rl.allow("b", 1, 1)  # "b" was evicted, so its window restarted
    assert not rl.allow("a", 1, 1)
