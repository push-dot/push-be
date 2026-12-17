"""R2 file storage over the S3 API: request signing, reads and writes. Postgres keeps no bytes."""

import datetime
import hashlib

import httpx
import pytest

from app.infrastructure import files

R2_ENV = {
    "R2_ENDPOINT": "https://acct.r2.cloudflarestorage.com",
    "R2_ACCESS_KEY_ID": "AKID",
    "R2_SECRET_ACCESS_KEY": "SECRET/key",
    "R2_FILES_BUCKET": "push-files-staging",
}


@pytest.fixture
def r2(monkeypatch):
    for name, value in R2_ENV.items():
        monkeypatch.setenv(name, value)


def test_sign_matches_botocore():
    # Expected value produced by botocore's S3SigV4Auth for the same request (region auto).
    now = datetime.datetime(2026, 12, 16, 1, 2, 3, tzinfo=datetime.UTC)
    headers = files.sign(
        "PUT",
        "https://acct.r2.cloudflarestorage.com/push-files-staging/sources/u/s",
        hashlib.sha256(b"%PDF").hexdigest(),
        "AKID",
        "SECRET/key",
        now,
        {"content-type": "application/pdf"},
    )
    assert headers["authorization"] == (
        "AWS4-HMAC-SHA256 Credential=AKID/20261216/auto/s3/aws4_request, "
        "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, "
        "Signature=669ce89bf2259dc84608c046b6b7d5eb403812f8984a62306e99f8fa6a48f478"
    )
    assert headers["x-amz-date"] == "20261216T010203Z"
    assert "host" not in headers


def test_configured_needs_every_value(monkeypatch, r2):
    assert files.configured()
    monkeypatch.setenv("R2_FILES_BUCKET", "")
    assert not files.configured()


async def test_get_put_delete_use_the_bucket_path(r2):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(
            (
                request.method,
                str(request.url),
                request.headers.get("authorization", "")[:16],
                request.content,
            )
        )
        if request.method == "GET":
            return httpx.Response(
                200 if request.url.path.endswith("/s1") else 404, content=b"bytes"
            )
        return httpx.Response(200 if request.method == "PUT" else 204)

    transport = httpx.MockTransport(handler)
    await files.put_object("sources/u/s1", b"%PDF", "application/pdf", transport=transport)
    assert await files.get_object("sources/u/s1", transport=transport) == b"bytes"
    assert await files.get_object("sources/u/gone", transport=transport) is None
    await files.delete_object("sources/u/s1", transport=transport)
    assert [(m, u) for m, u, _, _ in seen] == [
        ("PUT", "https://acct.r2.cloudflarestorage.com/push-files-staging/sources/u/s1"),
        ("GET", "https://acct.r2.cloudflarestorage.com/push-files-staging/sources/u/s1"),
        ("GET", "https://acct.r2.cloudflarestorage.com/push-files-staging/sources/u/gone"),
        ("DELETE", "https://acct.r2.cloudflarestorage.com/push-files-staging/sources/u/s1"),
    ]
    assert all(auth == "AWS4-HMAC-SHA256" for _, _, auth, _ in seen)
    assert seen[0][3] == b"%PDF"


async def test_an_error_answer_raises(r2):
    transport = httpx.MockTransport(lambda request: httpx.Response(403))
    with pytest.raises(files.FilesUnavailable):
        await files.get_object("sources/u/s1", transport=transport)
    with pytest.raises(files.FilesUnavailable):
        await files.put_object("sources/u/s1", b"x", "text/plain", transport=transport)


async def test_stored_bytes_is_empty_without_a_key():
    assert await files.stored_bytes({"object_key": None}) == b""
    assert await files.stored_bytes({}) == b""


async def test_stored_bytes_reads_r2_for_a_key(monkeypatch):
    async def fake_get(key, transport=None):
        return b"from r2" if key == "sources/u/s1" else None

    monkeypatch.setattr(files, "get_object", fake_get)
    assert await files.stored_bytes({"object_key": "sources/u/s1"}) == b"from r2"


async def test_a_key_without_r2_config_fails_loudly(monkeypatch):
    for name in R2_ENV:
        monkeypatch.delenv(name, raising=False)
    with pytest.raises(files.FilesUnavailable):
        await files.stored_bytes({"object_key": "sources/u/s1"})


async def test_a_write_without_r2_config_fails(monkeypatch):
    for name in R2_ENV:
        monkeypatch.delenv(name, raising=False)
    with pytest.raises(files.FilesUnavailable):
        await files.put_object("sources/u/s1", b"%PDF", "application/pdf")
