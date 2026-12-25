"""This suite covers the shared package and both services.

push-agent registers its harness when it starts; the suite registers it once here so a test can run
a company conversation the way push-agent would.
"""

import os

# Code and the site tools are off on production, which is the default; their own tests turn them off again.
os.environ.setdefault("CODE_ENABLED", "true")
os.environ.setdefault("REAL_POSTINGS_ENABLED", "true")
# Terms 1.4 in effect, so every test user has what they describe; test_terms_1_4.py moves the day itself.
os.environ.setdefault("TERMS_1_4_PUBLISHED_ON", "2026-01-01")

from push_agent.harness.spec import register  # noqa: E402

register()


import ipaddress  # noqa: E402
import socket  # noqa: E402

import httpx  # noqa: E402
import pytest  # noqa: E402

from app.framework.permit import AiPermit  # noqa: E402
from app.infrastructure import files  # noqa: E402
from tests.r2_fake import STORE  # noqa: E402


def _is_local(address) -> bool:
    if not isinstance(address, tuple):
        return True  # AF_UNIX
    host = address[0]
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


@pytest.fixture(autouse=True)
def _loopback_only(request, monkeypatch):
    """Tests must never reach a remote host, even when the code under test regresses."""
    if request.node.get_closest_marker("network"):
        return
    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex

    def connect(self, address):
        if not _is_local(address):
            raise AssertionError(
                f"test tried to reach {address!r}; fake it or mark the test network"
            )
        return real_connect(self, address)

    def connect_ex(self, address):
        if not _is_local(address):
            raise AssertionError(
                f"test tried to reach {address!r}; fake it or mark the test network"
            )
        return real_connect_ex(self, address)

    monkeypatch.setattr(socket.socket, "connect", connect)
    monkeypatch.setattr(socket.socket, "connect_ex", connect_ex)


@pytest.fixture(autouse=True)
def agreed_user(request, monkeypatch):
    """Every user agreed to the AI transfer, so a test about something else needs no consent row. A test marked
    real_permit reads the database. A caller still has to name a user and a database, or nothing is sent."""
    if request.node.get_closest_marker("real_permit") is None:
        async def agreed(self):
            return True

        monkeypatch.setattr(AiPermit, "_agreed", agreed)


@pytest.fixture(autouse=True)
def no_embedding_waits(monkeypatch):
    """No embedding server runs in the tests, so no save waits to ask one again. tests/test_memory_save_pg.py
    sets the waits it tests."""
    from app.embedding import tei

    monkeypatch.setattr(tei, "_RETRY_AFTER_S", ())


@pytest.fixture(autouse=True)
def r2_store(monkeypatch):
    """An in-memory R2 bucket (tests/r2_fake.py). A test that deletes the R2_* env sees the real
    FilesUnavailable. A call that passes its own transport goes to the real client."""
    store = STORE
    store.clear()
    for name in ("R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_FILES_BUCKET"):
        monkeypatch.setenv(name, "https://r2.test" if name == "R2_ENDPOINT" else "test")
    real = files._request

    async def fake_request(method, key, body=b"", content_type=None, transport=None):
        if transport is not None:
            return await real(method, key, body, content_type, transport)
        if not files.configured():
            raise files.FilesUnavailable("R2 is not configured")
        if method == "PUT":
            store[key] = body
            return httpx.Response(200)
        if method == "DELETE":
            store.pop(key, None)
            return httpx.Response(204)
        return httpx.Response(200, content=store[key]) if key in store else httpx.Response(404)

    monkeypatch.setattr(files, "_request", fake_request)
    return store
