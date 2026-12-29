from __future__ import annotations

import asyncio
import contextlib

from app.ingest import web_browser
from app.ingest.web_browser import _parse_connect_target, _start_egress_proxy


async def _connect(port, payload):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    writer.write(payload)
    await writer.drain()
    return reader, writer


def test_parse_connect_target():
    assert _parse_connect_target(b"CONNECT example.com:443 HTTP/1.1") == (
        "example.com",
        443,
    )
    assert _parse_connect_target(b"CONNECT [::1]:443 HTTP/1.1") == ("::1", 443)
    assert _parse_connect_target(b"CONNECT noport HTTP/1.1") is None
    assert _parse_connect_target(b"GET / HTTP/1.1") is None


async def test_proxy_rejects_private_connect():
    server, port = await _start_egress_proxy()
    try:
        reader, writer = await _connect(
            port, b"CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n"
        )
        assert b"403" in await reader.readline()
        writer.close()
    finally:
        server.close()
        await server.wait_closed()


async def test_proxy_rejects_non_connect():
    server, port = await _start_egress_proxy()
    try:
        reader, writer = await _connect(
            port, b"GET http://example.com/ HTTP/1.1\r\n\r\n"
        )
        assert b"403" in await reader.readline()
        writer.close()
    finally:
        server.close()
        await server.wait_closed()


async def test_proxy_pipes_to_validated_ip(monkeypatch):
    async def echo(reader, writer):
        while data := await reader.read(1024):
            writer.write(data)
            await writer.drain()

    echo_server = await asyncio.start_server(echo, "127.0.0.1", 0)
    echo_port = echo_server.sockets[0].getsockname()[1]
    monkeypatch.setattr(
        web_browser, "_resolve_public", lambda host: ["127.0.0.1"]
    )
    monkeypatch.setattr(web_browser, "_PORTS", frozenset({echo_port}))
    server, port = await _start_egress_proxy()
    try:
        reader, writer = await _connect(
            port,
            f"CONNECT anything:{echo_port} HTTP/1.1\r\n\r\n".encode(),
        )
        assert b"200" in await reader.readline()
        await reader.readline()
        writer.write(b"ping")
        await writer.drain()
        assert await reader.readexactly(4) == b"ping"
        writer.close()
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(writer.wait_closed(), timeout=2)
    finally:
        server.close()
        echo_server.close()
        for open_server in (server, echo_server):
            close_clients = getattr(open_server, "close_clients", None)
            if close_clients is not None:
                close_clients()

        async def _wait(open_server):
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(open_server.wait_closed(), timeout=2)

        await asyncio.gather(_wait(server), _wait(echo_server))


def test_page_headers_follow_the_turn_language():
    from app.harness.reply_lang import turn_lang
    from app.ingest.web_http import _HEADERS, page_headers

    assert page_headers() == _HEADERS
    assert page_headers()["Accept-Language"] == "ko,en;q=0.8"
    token = turn_lang.set("en")
    try:
        headers = page_headers()
        assert headers["Accept-Language"] == "en,ko;q=0.8"
        assert headers["User-Agent"] == _HEADERS["User-Agent"]
        assert _HEADERS["Accept-Language"] == "ko,en;q=0.8"
    finally:
        turn_lang.reset(token)


async def test_an_english_turn_asks_the_worker_to_read_in_english():
    import httpx

    from app.browser import worker_client
    from app.harness.reply_lang import turn_lang

    seen = []

    def handler(request):
        seen.append(request.read().decode())
        return httpx.Response(200, json={})

    client = worker_client.BrowserWorkerClient(
        "https://browser.test", "s", transport=httpx.MockTransport(handler))
    token = turn_lang.set("en")
    try:
        await client.render("https://jobs.example/job")
    finally:
        turn_lang.reset(token)
    assert seen == ['{"url":"https://jobs.example/job","locale":"en-US"}']
