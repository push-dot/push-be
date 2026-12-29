from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

import httpx

_UUID = re.compile(
    r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE
)
_TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})")
_DATE = re.compile(r"\b\d{4}-\d{2}-\d{2}\b")
_KST_NOW = re.compile(r"지금은 .*?부터예요\.")
_TODAY = re.compile(r'\(오늘은 "[^"]*"\)')


def _normalize(value):
    if isinstance(value, dict):
        return {key: _normalize(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [_normalize(item) for item in value]
    if isinstance(value, str):
        return _TODAY.sub(
            "(<today>)",
            _KST_NOW.sub(
                "<kst-now>",
                _DATE.sub(
                    "<date>",
                    _TIMESTAMP.sub("<ts>", _UUID.sub("<uuid>", value)),
                ),
            ),
        )
    return value


def canonical_request(body: dict) -> str:
    return json.dumps(_normalize(body), ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def request_hash(body: dict) -> str:
    return hashlib.sha256(canonical_request(body).encode("utf-8")).hexdigest()


def assert_openrouter_policy(body: dict) -> None:
    provider = body.get("provider")
    assert isinstance(provider, dict), "OpenRouter provider preferences are missing"
    only = provider.get("only")
    assert isinstance(only, list) and only, "provider.only must be a non-empty list"
    assert provider.get("order", only) == only, "provider.order must name the same companies as provider.only"
    assert provider.get("allow_fallbacks") is False, "provider.allow_fallbacks must be false"


class OpenRouterReplayTransport(httpx.AsyncBaseTransport):
    """Replays recorded OpenRouter SSE responses; records only when asked explicitly."""

    def __init__(self, fixture_path, record: bool | None = None, upstream=None):
        self.fixture_path = Path(fixture_path)
        self.record = os.environ.get("PUSH_RECORD_MODEL") == "1" if record is None else record
        self.upstream = upstream
        self._records: list[dict] | None = None
        self._index = 0
        self.requests: list[dict] = []

    def _load(self) -> list[dict]:
        if self._records is None:
            if self.fixture_path.is_file():
                self._records = [
                    json.loads(line)
                    for line in self.fixture_path.read_text(encoding="utf-8").splitlines()
                    if line.strip()
                ]
            else:
                self._records = []
        return self._records

    def assert_complete(self) -> None:
        records = self._load()
        assert self._index == len(records), (
            f"{len(records) - self._index} recorded request(s) were not replayed"
        )

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        body_bytes = await request.aread()
        body = json.loads(body_bytes or b"{}")
        assert_openrouter_policy(body)
        self.requests.append(body)
        canonical = canonical_request(body)
        digest = request_hash(body)
        if self.record:
            upstream = self.upstream or httpx.AsyncHTTPTransport()
            forwarded = httpx.Request(
                request.method,
                request.url,
                headers=request.headers,
                content=body_bytes,
            )
            response = await upstream.handle_async_request(forwarded)
            content = await response.aread()
            record = {
                "request_hash": digest,
                "request": json.loads(canonical),
                "status": response.status_code,
                "sse": content.decode("utf-8"),
            }
            self.fixture_path.parent.mkdir(parents=True, exist_ok=True)
            with self.fixture_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record, ensure_ascii=False) + "\n")
            content_type = response.headers.get("content-type", "text/event-stream")
            return httpx.Response(
                response.status_code,
                headers={"content-type": content_type},
                content=content,
            )
        records = self._load()
        assert self._index < len(records), f"unexpected request #{self._index + 1}"
        record = records[self._index]
        assert record["request_hash"] == digest, f"request #{self._index + 1} hash mismatch"
        assert json.loads(canonical) == record["request"], (
            f"request #{self._index + 1} body mismatch"
        )
        self._index += 1
        return httpx.Response(
            record.get("status", 200),
            headers={"content-type": "text/event-stream"},
            content=record["sse"].encode("utf-8"),
        )
