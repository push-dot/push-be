"""This suite covers the shared package and both services.

push-agent registers its harness when it starts; the suite registers it once here so a test can run
a company conversation the way push-agent would.
"""

import os

# Code and the site tools are off on production, which is the default; their own tests turn them off again.
os.environ.setdefault("CODE_ENABLED", "true")

from push_agent.harness.spec import register  # noqa: E402

register()


import httpx  # noqa: E402
import pytest  # noqa: E402

from app.framework.permit import AiPermit  # noqa: E402
from app.infrastructure import files  # noqa: E402
from tests.r2_fake import STORE  # noqa: E402


@pytest.fixture(autouse=True)
def agreed_user(request, monkeypatch):
    """Every user agreed to the AI transfer, so a test about something else needs no consent row. A test marked
    real_permit reads the database. A caller still has to name a user and a database, or nothing is sent."""
    if request.node.get_closest_marker("real_permit") is None:
        async def agreed(self):
            return True

        monkeypatch.setattr(AiPermit, "_agreed", agreed)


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
