from app.queue.backoff import CHAT_RETRY_CAP_S, retry_delay


class _Resp:
    def __init__(self, status, headers=None):
        self.status_code = status
        self.headers = headers or {}


class _Err(Exception):
    def __init__(self, status, headers=None):
        super().__init__(f"Error code: {status}")
        self.status_code = status
        self.response = _Resp(status, headers)


def test_429_waits_retry_after():
    assert retry_delay(_Err(429, {"retry-after": "7"}), attempt=1, job_type="chat") == 7


def test_5xx_delays_are_jittered():
    delays = {retry_delay(_Err(503), attempt=2, job_type="ingest") for _ in range(20)}
    assert len(delays) > 1
    assert all(0 <= d <= 120 for d in delays)


def test_chat_retries_fit_in_two_minutes():
    worst = sum(max(retry_delay(_Err(503), attempt=n, job_type="chat") for _ in range(50)) for n in (1, 2, 3))
    assert worst <= 120
    assert CHAT_RETRY_CAP_S * 3 <= 120


def test_chat_429_longer_than_cap_gives_up():
    assert retry_delay(_Err(429, {"retry-after": "600"}), attempt=1, job_type="chat") is None


def test_background_jobs_keep_long_backoff():
    assert retry_delay(_Err(503), attempt=4, job_type="ingest") <= 3600
