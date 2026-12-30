import hashlib
import uuid

import httpx
import pytest

from app.harness.core_client import CoreClient, CoreError, idempotency_key, sign_core_request

# Same vector as services/gateway/test/strip-internal-headers.test.ts, so both sides agree.
VECTOR = "caff7a1c238ec15cf3ef9242a857b2e381cd47b4f92eb08480a15aea0f0b58c4"


def test_signature_matches_gateway_vector():
    assert sign_core_request(
        "secret", "1700000000", "post", "/api/v1/postings/p1/apply", "a=1", "u1", "c1", "a1", "k1", b"{}") == VECTOR


def test_signature_binds_query_body_and_idempotency_key():
    base = ("secret", "1700000000", "POST", "/api/v1/x", "", "u1", "", "", "")
    plain = sign_core_request(*base, b"")
    assert sign_core_request(*base[:4], "page=2", *base[5:], b"") != plain
    assert sign_core_request(*base, b'{"a":1}') != plain
    assert sign_core_request(*base[:8], "k2", b"") != plain


def test_key_is_stable_uuid():
    first = idempotency_key("job-1", "call-1")
    assert first == idempotency_key("job-1", "call-1")
    uuid.UUID(first)
    assert first != idempotency_key("job-1", "call-2")


async def test_headers_sent():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"] = request.method
        seen["url"] = str(request.url)
        seen["headers"] = request.headers
        seen["body"] = request.content
        return httpx.Response(200, json={"data": {"ok": True}})

    client = CoreClient("https://core.example", "sek", transport=httpx.MockTransport(handler))
    out = await client.call(
        "POST",
        "/api/v1/postings/x/bookmark",
        user_id="user-1",
        company_id="company-1",
        json={"a": 1},
        idempotency_key="idem-1",
    )
    assert out == {"ok": True}
    assert seen["method"] == "POST"
    assert seen["url"] == "https://core.example/api/v1/postings/x/bookmark"
    headers = seen["headers"]
    assert "x-push-internal-secret" not in headers
    assert seen["body"] == b'{"a":1}'
    assert headers["content-type"] == "application/json"
    assert headers["x-push-internal-sig"] == sign_core_request(
        "sek", headers["x-push-internal-ts"], "POST", "/api/v1/postings/x/bookmark", "",
        "user-1", "company-1", "", "idem-1", seen["body"])
    assert headers["x-push-body-sha256"] == hashlib.sha256(b'{"a":1}').hexdigest()
    assert headers["content-length"] == "7"
    assert headers["x-push-act-as"] == "user-1"
    assert headers["x-push-company"] == "company-1"
    assert headers["idempotency-key"] == "idem-1"


async def test_get_signs_query_and_empty_body():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["headers"] = request.headers
        seen["body"] = request.content
        return httpx.Response(200, json={"data": {}})

    client = CoreClient("https://core.example", "sek", transport=httpx.MockTransport(handler))
    await client.call("GET", "/api/v1/me/bookmarks?page=2", user_id="user-1")
    assert seen["body"] == b""
    assert seen["headers"]["x-push-body-sha256"] == hashlib.sha256(b"").hexdigest()
    assert seen["headers"]["x-push-internal-sig"] == sign_core_request(
        "sek", seen["headers"]["x-push-internal-ts"], "GET", "/api/v1/me/bookmarks", "page=2", "user-1", "", "", "", b"")


async def test_signs_the_query_bytes_httpx_sends():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["raw_path"] = request.url.raw_path.decode("ascii")
        seen["headers"] = request.headers
        return httpx.Response(200, json={"data": {}})

    client = CoreClient("https://core.example", "sek", transport=httpx.MockTransport(handler))
    await client.call("GET", "/api/v1/postings?q=O'Neil 백엔드", user_id="user-1")
    path, _, query = seen["raw_path"].partition("?")
    # What `new URL(...).search` yields in the gateway for the same request.
    assert query == "q=O%27Neil%20%EB%B0%B1%EC%97%94%EB%93%9C"
    assert seen["headers"]["x-push-internal-sig"] == sign_core_request(
        "sek", seen["headers"]["x-push-internal-ts"], "GET", path, query, "user-1", "", "", "", b"")


async def test_4xx_raises_core_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, json={"error": {"code": "FORBIDDEN", "message": "no"}})

    client = CoreClient("https://core.example", "sek", transport=httpx.MockTransport(handler))
    with pytest.raises(CoreError) as err:
        await client.call("GET", "/api/v1/me/bookmarks", user_id="user-1")
    assert err.value.status == 403
    assert err.value.code == "FORBIDDEN"
    assert err.value.message == "no"


async def test_204_is_empty_object():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(204)

    client = CoreClient("https://core.example/", "sek", transport=httpx.MockTransport(handler))
    assert await client.call("DELETE", "/api/v1/postings/x/bookmark", user_id="user-1") == {}


@pytest.mark.parametrize("path", [
    "/api/v1/documents/x/../../postings/p/apply",
    "/api/v1/documents/%2e%2e/edits",
    "/api/v1/documents/a%2Fb/edits",
    "/api/v1/documents/./edits",
    "https://evil.example/api",
    "//evil.example/api",
    "/api/v1/documents/x#frag",
    "api/v1/no-leading-slash",
])
async def test_call_rejects_paths_that_could_reroute(path):
    sent = []
    client = CoreClient("https://core.example", "sek", transport=httpx.MockTransport(
        lambda request: sent.append(request) or httpx.Response(200, json={})))
    with pytest.raises(CoreError) as err:
        await client.call("POST", path, user_id="u1")
    assert err.value.code == "INVALID_ARGS"
    assert sent == []


async def test_apply_edit_rejects_non_uuid_document_id():
    from app.domain.errors import DomainError
    from app.harness.document_edits import apply_edit

    sent = []
    client = CoreClient("https://core.example", "sek", transport=httpx.MockTransport(
        lambda request: sent.append(request) or httpx.Response(200, json={})))
    with pytest.raises(DomainError) as err:
        await apply_edit(client, "u1", {"documentId": "x/../../postings/p/apply?", "hunks": []})
    assert err.value.code == "VALIDATION_ERROR"
    assert sent == []


async def test_a_shared_client_drops_cookies_and_survives_a_closed_connection(monkeypatch):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from app.harness import core_client

    await core_client.aclose()
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.delenv(name, raising=False)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.server.seen.append(self.headers.get("Cookie"))
            body = b'{"data":{}}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Set-Cookie", "a=b; Path=/")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def log_message(self, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.seen = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        client = CoreClient(f"http://127.0.0.1:{server.server_address[1]}", "sek")
        assert await client.call("GET", "/api/v1/x", user_id="user-1") == {}
        assert await client.call("GET", "/api/v1/x", user_id="user-1") == {}
    finally:
        server.shutdown()
        server.server_close()
        await core_client.aclose()
    assert server.seen == [None, None]
