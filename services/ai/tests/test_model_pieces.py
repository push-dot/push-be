"""Text frames that arrive together leave as one piece. The bytes of anything else stay as they were."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from app.framework import model_http, model_pieces
from app.framework.model_pieces import Joined, Pieces, join_frames, pause
from app.framework.models import chat_model
from tests.keepalive_provider import KeepAlive
from tests.permits import PERMIT
from tests.provider_turn import Provider, answer, drops

MODEL = "deepseek/deepseek-v4.1-flash-1017"
_USAGE = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}


def _event(content: str | None = None, **over: Any) -> dict[str, Any]:
    delta: dict[str, Any] = {"role": "assistant"}
    if content is not None:
        delta["content"] = content
    line: dict[str, Any] = {
        "id": "gen-1",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "m",
        "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
    }
    line.update(over)
    return line


def _frame(content: str | None = None, **over: Any) -> bytes:
    return b"data: " + json.dumps(_event(content, **over), ensure_ascii=False).encode() + b"\n\n"


def _parsed(data: bytes) -> list[Any]:
    frames = []
    for part in data.split(b"\n\n"):
        if not part.startswith(b"data: "):
            continue
        try:
            frames.append(json.loads(part[len(b"data: "):]))
        except json.JSONDecodeError:
            continue
    return frames


def _parts(count: int = 40) -> list[str]:
    """Two letters each, so a held-back digit cannot hide the end of the text."""
    return [f"{chr(97 + i // 26)}{chr(97 + i % 26)}" for i in range(count)]


def _proxy_clear() -> bool:
    return False


@pytest.fixture(autouse=True)
def _transport_on_this_machine(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "langchain_openai.chat_models._client_utils._proxy_env_detected", _proxy_clear)


@pytest.fixture(autouse=True)
async def _closed_after():
    before = Pieces.open
    yield
    await model_http.aclose()
    assert Pieces.open == before


def test_two_text_frames_become_one_and_the_rest_keep_their_bytes_and_place():
    first = _frame("안", created=1)
    second = _frame("녕", created=2)
    other_id = _frame("!", id="gen-2")
    finish = _frame("", finish_reason="stop")
    usage = _frame("", usage=_USAGE)
    comment = b": ping\n\n"
    tool = _frame(None, choices=[{
        "index": 0,
        "delta": {"tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "lookup", "arguments": ""}}]},
        "finish_reason": None,
    }])
    reasoning = _frame(None, choices=[{
        "index": 0, "delta": {"reasoning": "생각"}, "finish_reason": None,
    }])
    broken = b"data: {not-json\n\n"
    done = b"data: [DONE]\n\n"
    data = b"".join([first, second, other_id, comment, tool, reasoning, broken, finish, usage, done])
    joined = join_frames(data)
    assert joined.pause
    assert joined.data.startswith(b"data: ")
    parsed = _parsed(joined.data)
    assert parsed[0]["choices"][0]["delta"]["content"] == "안녕"
    assert parsed[0]["created"] == 1
    assert parsed[0]["id"] == "gen-1"
    assert parsed[1]["id"] == "gen-2"
    assert parsed[1]["choices"][0]["delta"]["content"] == "!"
    rest = joined.data.split(b"\n\n", 2)[-1]
    assert comment in joined.data
    assert tool in joined.data
    assert reasoning in joined.data
    assert broken in joined.data
    assert finish in joined.data
    assert usage in joined.data
    assert done in joined.data
    assert joined.data.index(comment) < joined.data.index(tool) < joined.data.index(reasoning)
    assert joined.data.index(reasoning) < joined.data.index(broken) < joined.data.index(finish)
    assert rest.endswith(done)


def test_one_frame_and_a_crlf_stream_are_returned_byte_for_byte():
    one = _frame("안")
    assert join_frames(one) == Joined(one, True)
    crlf = b"data: {\"id\": \"gen-1\"}\r\n\r\ndata: [DONE]\r\n\r\n"
    assert join_frames(crlf).data == crlf


def test_korean_and_an_emoji_keep_their_characters():
    joined = join_frames(_frame("한글", created=1) + _frame("😊", created=9))
    text = joined.data.decode()
    assert "한글😊" in text
    assert "\\u" not in text


def test_pause_is_longer_past_thirty_open_answers():
    assert pause() == 0.1
    Pieces.open = 31
    assert pause() == 0.2
    Pieces.open = 0


def _thinking(word: str, content: str | None = None, **over: Any) -> bytes:
    delta: dict[str, Any] = {"role": "assistant", "reasoning": word}
    if content is not None:
        delta["content"] = content
    return _frame(None, choices=[{"index": 0, "delta": delta, "finish_reason": None}], **over)


def test_a_row_of_thinking_frames_becomes_the_last_one_byte_for_byte():
    frames = [_thinking(f"w{i}", "") if i % 2 else _thinking(f"w{i}") for i in range(10)]
    assert join_frames(b"".join(frames)) == Joined(frames[-1], True)
    crlf = _thinking("a").replace(b"\n", b"\r\n")
    assert join_frames(crlf * 2) == Joined(crlf * 2, True)


@pytest.mark.parametrize("between", [
    _frame(None, choices=[{
        "index": 0, "delta": {"reasoning": "r", "tool_calls": [{"index": 0}]}, "finish_reason": None}]),
    _frame(None, choices=[{"index": 0, "delta": {"reasoning": "r"}, "finish_reason": "stop"}]),
    _thinking("u", usage=_USAGE),
    _thinking("e", error={"message": "x"}),
    b": ping\n\n",
])
def test_anything_between_two_thinking_frames_keeps_both_and_the_order(between: bytes):
    data = _thinking("a") + between + _thinking("b")
    assert join_frames(data).data == data


def test_a_frame_with_thinking_and_text_loses_nothing():
    data = _thinking("a") + _thinking("b", "글") + _thinking("c")
    assert join_frames(data).data == data


async def test_the_pause_works_while_the_model_thinks_and_text_waits_at_most_one():
    loop = asyncio.get_running_loop()
    sent = 0.0
    arrived = bytearray()
    more = asyncio.Event()
    done = False

    async def provider():
        nonlocal sent, done
        for i in range(30):
            await asyncio.sleep(0.01)
            arrived.extend(_thinking(f"w{i}"))
            more.set()
        sent = loop.time()
        arrived.extend(_frame("글"))
        done = True
        more.set()

    async def source():
        """Like a socket: one read takes all that has arrived."""
        sending = asyncio.create_task(provider())
        while arrived or not done:
            await more.wait()
            more.clear()
            part = bytes(arrived)
            arrived.clear()
            if part:
                yield part
        await sending

    out: list[bytes] = []
    got = 0.0
    async for part in Pieces(source()):
        out.append(part)
        if "글".encode() in part:
            got = loop.time()
    assert got - sent < pause() + 0.05
    assert len(out) < 10


def _wire(content: str) -> bytes:
    body = _frame(content)
    return f"{len(body):x}\r\n".encode() + body + b"\r\n"


def _end_wire() -> bytes:
    line = _event("", finish_reason="stop", usage=_USAGE)
    body = b"data: " + json.dumps(line).encode() + b"\n\ndata: [DONE]\n\n"
    return f"{len(body):x}\r\n".encode() + body + b"\r\n" + b"0\r\n\r\n"


class _Burst:
    """One chunked `text/event-stream` on 127.0.0.1. `gap` is the wait between text frames."""

    def __init__(self, parts: list[str], gap: float, *, each: bool = False, tls: Any = None) -> None:
        self.parts = parts
        self.gap = gap
        self.each = each
        self.tls = tls
        self.sent_at: list[float] = []
        self.asked: list[dict[str, Any]] = []

    async def __aenter__(self) -> _Burst:
        self.server = await asyncio.start_server(self._serve, "127.0.0.1", 0, ssl=self.tls)
        port = self.server.sockets[0].getsockname()[1]
        scheme = "https" if self.tls is not None else "http"
        self.url = f"{scheme}://127.0.0.1:{port}/v1"
        return self

    async def __aexit__(self, *_exc: object) -> None:
        self.server.close()
        await self.server.wait_closed()

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode()
            length = 0
            for line in head.split("\r\n"):
                if line.lower().startswith("content-length:"):
                    length = int(line.split(":", 1)[1])
            self.asked.append(json.loads(await reader.readexactly(length) or b"{}"))
            writer.write(
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n"
                b"transfer-encoding: chunked\r\n\r\n")
            loop = asyncio.get_running_loop()
            if self.each:
                for part in self.parts:
                    writer.write(_wire(part))
                    await writer.drain()
                    self.sent_at.append(loop.time())
                writer.write(_end_wire())
            elif self.gap:
                for part in self.parts:
                    writer.write(_wire(part))
                    await writer.drain()
                    self.sent_at.append(loop.time())
                    await asyncio.sleep(self.gap)
                writer.write(_end_wire())
            else:
                blob = b"".join(_wire(part) for part in self.parts) + _end_wire()
                writer.write(blob)
                self.sent_at.append(loop.time())
            await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()


def _model(url: str) -> Any:
    return chat_model(permit=PERMIT, api_key="k", model=MODEL, base_url=url)


async def _read(url: str) -> tuple[list[str], float, float | None]:
    loop = asyncio.get_running_loop()
    started = loop.time()
    first: float | None = None
    texts: list[str] = []
    async for chunk in _model(url).astream("안녕"):
        if chunk.content:
            if first is None:
                first = loop.time()
            texts.append(chunk.content)
    return texts, loop.time() - started, first


async def test_frames_a_little_apart_leave_as_fewer_pieces_and_the_first_is_not_held():
    parts = _parts()
    async with _Burst(parts, 0.01) as server:
        texts, elapsed, first = await _read(server.url)
    assert "".join(texts) == "".join(parts)
    assert len(texts) < 15
    assert first is not None and first < server.sent_at[1] + 0.1
    sending = server.sent_at[-1] - server.sent_at[0]
    assert elapsed < sending + 0.5


async def test_frames_sent_together_cost_at_most_one_pause(monkeypatch: pytest.MonkeyPatch):
    pauses = 0
    real = model_pieces.pause

    def counting() -> float:
        nonlocal pauses
        pauses += 1
        return real()

    monkeypatch.setattr(model_pieces, "pause", counting)
    parts = _parts()
    async with _Burst(parts, 0) as server:
        texts, _elapsed, _first = await _read(server.url)
    assert "".join(texts) == "".join(parts)
    assert pauses <= 1


async def test_a_stream_cut_in_the_middle_yields_the_text_then_the_same_error():
    async with Provider(drops("하나 둘 셋")) as provider:
        got: list[str] = []
        with pytest.raises(httpx.RemoteProtocolError):
            async for chunk in _model(provider.url).astream("안녕"):
                got.append(chunk.content)
    assert "".join(got) == "하나 둘 셋 "


async def test_a_finished_answer_uses_the_connection_again():
    async with KeepAlive(answer("하나"), answer("둘")) as provider:
        first = _model(provider.url)
        second = _model(provider.url)
        assert (await first.ainvoke("안녕")).content == "하나"
        assert (await second.ainvoke("안녕")).content == "둘"
    posts = [n for n, what, _auth in provider.requests if what.startswith("POST")]
    assert posts == [1, 1]


_TOOL_BODY = {
    "max_completion_tokens": 8192,
    "messages": [{"content": "hi", "role": "user"}],
    "model": MODEL,
    "provider": {
        "allow_fallbacks": False,
        "data_collection": "deny",
        "only": ["together", "fireworks"],
        "order": ["together", "fireworks"],
    },
    "stream": True,
    "stream_options": {"include_usage": True},
    "tools": [{
        "type": "function",
        "function": {
            "name": "lookup",
            "description": "find",
            "parameters": {
                "type": "object",
                "properties": {"q": {"type": "string"}},
                "required": ["q"],
            },
        },
    }],
}

_STRUCT_BODY = {
    "max_completion_tokens": 8192,
    "messages": [{"content": "hi", "role": "user"}],
    "model": MODEL,
    "provider": _TOOL_BODY["provider"],
    "response_format": {
        "type": "json_schema",
        "json_schema": {
            "name": "A",
            "strict": True,
            "schema": {
                "type": "object",
                "properties": {"name": {"type": "string", "title": "Name"}},
                "required": ["name"],
                "additionalProperties": False,
                "title": "A",
            },
        },
    },
    "stream": True,
    "stream_options": {"include_usage": True},
}


async def test_the_body_keeps_messages_and_tools():
    from langchain_core.tools import tool
    from pydantic import BaseModel

    class A(BaseModel):
        name: str

    @tool
    def lookup(q: str) -> str:
        """find"""
        return q

    async with _Burst(["ok"], 0) as server:
        assert (await _model(server.url).bind_tools([lookup]).ainvoke("hi")).content == "ok"
    assert server.asked == [_TOOL_BODY]
    async with _Burst(['{"name": "a"}'], 0) as server:
        parsed = await _model(server.url).with_structured_output(A).ainvoke("hi")
    assert parsed.name == "a"
    assert server.asked == [_STRUCT_BODY]


async def test_a_stopped_stream_closes_and_leaves_no_reader():
    async with KeepAlive(("partial", "하나 둘", "stall")) as provider:
        client = model_http.shared_client(60)
        async with asyncio.timeout(2):
            async with client.stream("POST", provider.url + "/chat/completions", json={}) as reply:
                async for _part in reply.aiter_bytes():
                    break
        assert not model_http.connection_open()
    running = [
        task for task in asyncio.all_tasks()
        if not task.done() and task.get_name().startswith("model_http.pieces")]
    assert running == []


async def test_a_cancel_while_closing_stops_the_reader():
    closed = False
    stuck = asyncio.Event()

    async def source():
        nonlocal closed
        try:
            yield _frame("가")
            await stuck.wait()
        except asyncio.CancelledError:
            closed = True
            raise

    before = Pieces.open
    pieces = Pieces(source())
    await anext(pieces)
    closing = asyncio.create_task(pieces.aclose(5))
    for _ in range(3):
        await asyncio.sleep(0)
    closing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await closing
    for _ in range(3):
        await asyncio.sleep(0)
    assert closed
    assert Pieces.open == before


async def test_frames_a_little_apart_start_at_most_two_tasks(monkeypatch: pytest.MonkeyPatch):
    started = 0
    real = model_pieces.spawn

    def counting(coro, *, name, context=None):
        nonlocal started
        started += 1
        return real(coro, name=name, context=context)

    monkeypatch.setattr(model_pieces, "spawn", counting)
    parts = _parts()
    async with _Burst(parts, 0.01) as server:
        before = set(asyncio.all_tasks())
        texts: list[str] = []
        mid: int | None = None
        async for chunk in _model(server.url).astream("안녕"):
            if not chunk.content:
                continue
            texts.append(chunk.content)
            if mid is None and len(server.sent_at) >= 20:
                mid = len(set(asyncio.all_tasks()) - before)
    assert "".join(texts) == "".join(parts)
    assert started <= 2
    assert mid is not None and mid <= 2


async def test_frames_in_one_write_pause_once_and_leave_in_a_few_pieces(
        monkeypatch: pytest.MonkeyPatch):
    pauses = 0
    real = model_pieces.pause

    def counting() -> float:
        nonlocal pauses
        pauses += 1
        return real()

    monkeypatch.setattr(model_pieces, "pause", counting)
    parts = _parts(100)
    async with _Burst(parts, 0) as server:
        texts, _elapsed, _first = await _read(server.url)
    assert "".join(texts) == "".join(parts)
    assert pauses <= 1
    assert len(texts) <= 4


def _tls_pair(directory):
    """A self-signed pair, or None when neither cryptography nor openssl can make one."""
    import datetime
    import shutil
    import ssl
    import subprocess
    from ipaddress import IPv4Address
    from pathlib import Path

    cert_path = Path(directory) / "cert.pem"
    key_path = Path(directory) / "key.pem"
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID

        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
        now = datetime.datetime.now(datetime.UTC)
        cert = (
            x509.CertificateBuilder()
            .subject_name(name)
            .issuer_name(name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now)
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(
                x509.SubjectAlternativeName([
                    x509.DNSName("localhost"),
                    x509.IPAddress(IPv4Address("127.0.0.1")),
                ]),
                critical=False,
            )
            .sign(key, hashes.SHA256())
        )
        key_path.write_bytes(key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        ))
        cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    except Exception:
        openssl = shutil.which("openssl")
        if openssl is None:
            return None
        try:
            subprocess.run(
                [openssl, "req", "-x509", "-newkey", "rsa:2048", "-keyout", str(key_path),
                 "-out", str(cert_path), "-days", "1", "-nodes", "-subj", "/CN=localhost",
                 "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
                check=True, capture_output=True)
        except (OSError, subprocess.CalledProcessError):
            return None
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(cert_path, key_path)
    client = ssl.create_default_context(cafile=str(cert_path))
    return server, client


async def _pieces_already_in_hand(monkeypatch: pytest.MonkeyPatch) -> None:
    """First part after a real wait, then twenty with no turn of the loop."""
    pauses = 0
    real = model_pieces.pause

    def counting() -> float:
        nonlocal pauses
        pauses += 1
        return real()

    monkeypatch.setattr(model_pieces, "pause", counting)
    frames = [_frame(part) for part in _parts(21)]
    sent = 0.05

    async def source():
        await asyncio.sleep(sent)
        yield frames[0]
        for frame in frames[1:]:
            yield frame

    loop = asyncio.get_running_loop()
    started = loop.time()
    out: list[bytes] = []
    async for part in Pieces(source()):
        out.append(part)
    assert "".join(
        item["choices"][0]["delta"]["content"]
        for item in _parsed(b"".join(out))
        if item.get("choices") and item["choices"][0]["delta"].get("content")
    ) == "".join(_parts(21))
    assert pauses <= 1
    assert loop.time() - started < sent + 0.5


async def test_one_record_at_a_time_finishes_with_the_send(tmp_path, monkeypatch: pytest.MonkeyPatch):
    pair = _tls_pair(tmp_path)
    if pair is None:
        await _pieces_already_in_hand(monkeypatch)
        return
    server_ctx, client_ctx = pair
    from langchain_openai.chat_models import _client_utils as sdk

    monkeypatch.setattr(sdk, "_default_ssl_context", lambda: client_ctx)
    parts = _parts(100)
    async with _Burst(parts, 0, each=True, tls=server_ctx) as server:
        texts, elapsed, _first = await _read(server.url)
    sending = server.sent_at[-1] - server.sent_at[0]
    assert "".join(texts) == "".join(parts)
    assert elapsed < sending + 0.5
