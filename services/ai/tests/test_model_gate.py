import json
import re
from pathlib import Path
from types import SimpleNamespace

import httpx
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from pydantic import BaseModel

from app.domain import entities as ent
from app.embedding.tei import TeiEmbedder, TeiReranker
from app.framework import outgoing
from app.framework.models import chat_model
from app.framework.permit import AiPermit
from app.harness import Tier, ToolSpec
from app.harness import model as harness_model
from app.harness.tools import to_structured_tool
from app.infrastructure.openai_client import OpenAIClient

RRN = "900101-1234567"
HIDDEN = "900101-1******"
MODEL = "deepseek/deepseek-v4.1-flash-1017"


class _Agreed(AiPermit):
    def __init__(self) -> None:
        super().__init__(None, None)

    async def check(self) -> None:
        return None


def _sse(*deltas: dict, finish: str = "stop") -> str:
    chunks = [{"id": "r1", "object": "chat.completion.chunk", "model": "m", "choices": [{"index": 0, "delta": delta}]}
              for delta in deltas]
    chunks.append({"id": "r1", "object": "chat.completion.chunk", "model": "m",
                   "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]})
    return "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"


def _model(sent: list, answer: httpx.Response, *, streaming: bool = True):
    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return answer

    return chat_model(permit=_Agreed(), api_key="k", model=MODEL, base_url="http://model.test", streaming=streaming,
                      http_async_client=httpx.AsyncClient(transport=httpx.MockTransport(handle)))


def _history() -> list:
    return [
        HumanMessage(content=[{"type": "text", "text": f"번호 {RRN}"},
                              {"type": "image_url", "image_url": {"url": "data:image/png;base64,9001011234567"}}]),
        AIMessage(content="", tool_calls=[{"id": "call-9001011234567", "name": "write", "args": {"text": RRN}}]),
        ToolMessage(content=f"파일: {RRN}", tool_call_id="call-9001011234567"),
    ]


async def test_what_is_sent_is_masked_and_the_callers_list_stays():
    sent: list = []
    history = _history()
    async for _ in _model(sent, httpx.Response(200, text=_sse({"content": "ok"}))).astream(history):
        pass
    body = json.dumps(sent[0], ensure_ascii=False)
    assert RRN not in body and body.count(HIDDEN) == 3
    assert "data:image/png;base64,9001011234567" in body and body.count("call-9001011234567") == 2
    assert history == _history()


async def test_a_streamed_answer_and_its_tool_arguments_are_masked_across_parts():
    call = {"index": 0, "id": "c1", "type": "function", "function": {"name": "write", "arguments": '{"text": "9001'}}
    rest = {"index": 0, "function": {"arguments": '01-1234567"}'}}
    answer = _sse({"content": "번호는 90010"}, {"content": "1-1234567"}, {"content": " 끝"},
                  {"tool_calls": [call]}, {"tool_calls": [rest]}, finish="tool_calls")
    parts = [chunk async for chunk in _model([], httpx.Response(200, text=answer)).astream("hi")]
    assert parts[0].content == "번호는 "
    whole = parts[0]
    for part in parts[1:]:
        whole += part
    assert whole.content == f"번호는 {HIDDEN} 끝"
    assert whole.tool_calls[0]["args"] == {"text": HIDDEN}


async def test_a_whole_answer_is_masked():
    message = {"role": "assistant", "content": RRN, "tool_calls": [
        {"id": "c1", "type": "function", "function": {"name": "write", "arguments": json.dumps({"name": RRN})}}]}
    answer = httpx.Response(200, json={"id": "r1", "object": "chat.completion", "created": 0, "model": "m",
                                       "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls"}]})
    reply = await _model([], answer, streaming=False).ainvoke("hi")
    assert reply.content == HIDDEN and reply.tool_calls[0]["args"] == {"name": HIDDEN}


async def test_the_raw_client_masks_both_ways():
    sent: list = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request.content.decode())
        if json.loads(request.content).get("stream"):
            return httpx.Response(200, text=_sse({"content": "90010"}, {"content": "1-1234567"}))
        return httpx.Response(200, json={"choices": [{"message": {"content": RRN}}]})

    client = OpenAIClient("http://model.test")
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    assert (await client.chat("k", MODEL, RRN, RRN)).text == HIDDEN
    assert "".join([part async for part in client.chat_stream("k", MODEL, "", RRN, {})]) == HIDDEN
    assert not any(RRN in body for body in sent)


async def test_embedding_and_rerank_are_masked():
    sent: list = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request.content.decode())
        return httpx.Response(200, json=[{"index": 0, "score": 1}])

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    await TeiEmbedder("http://model.test", client).embed([RRN])
    await TeiReranker("http://model.test", client).rerank(RRN, [RRN])
    assert len(sent) == 2 and not any(RRN in body for body in sent)


def test_a_number_cut_anywhere_is_masked():
    text = f"앞 문장입니다. 주민번호 {RRN} 입니다. 2024년 3월, 카드 4111-1111-1111-1111 끝"
    expected = outgoing.masked(text)
    for size in (1, 3, 7, 40):
        stream = outgoing.StreamText()
        parts = [stream.feed(text[i:i + size]) for i in range(0, len(text), size)]
        assert "".join(parts) + stream.end() == expected


# A path a model host answers on, or a client of one. A file with one of these calls a model.
_CALLS_A_MODEL = re.compile(
    r"""["']/(chat/completions|completions|embed|embeddings|rerank|responses|messages)["']|\b(Async)?OpenAI\(|"""
    r"""\bChatOpenAI\b|\bOpenAIEmbeddings\b|\bChatAnthropic\b|\b(Async)?Anthropic\(""")


def test_no_file_calls_a_model_host_without_the_gate():
    src = Path(__file__).resolve().parents[1] / "src"
    calling = {str(path.relative_to(src)): path.read_text() for path in src.rglob("*.py")
               if _CALLS_A_MODEL.search(path.read_text())}
    assert {"app/framework/models.py", "app/infrastructure/openai_client.py", "app/embedding/tei.py"} <= set(calling)
    assert [name for name, text in calling.items() if "outgoing." not in text] == []


async def test_tools_are_formatted_once_and_sent_as_bind_tools_sends_them(monkeypatch):
    async def run(ctx, args):
        return {}

    class Query(BaseModel):
        q: str

    specs = [ToolSpec(name, Tier.READ, Query, run, lambda _args: "찾아요") for name in ("lookup", "search")]
    made: list = []
    real = harness_model.convert_to_openai_tool
    monkeypatch.setattr(harness_model, "convert_to_openai_tool",
                        lambda tool: made.append(tool.name) or real(tool))
    sent: list = []
    lc = _model(sent, httpx.Response(200, text=_sse({"content": "ok"})))
    monkeypatch.setattr(harness_model, "chat_model_for", lambda *_args, **_kwargs: lc)
    ai = ent.AiOptions(provider="openai", model=MODEL, effort="")

    async def call(tools: list) -> list:
        model = harness_model.GateModel(SimpleNamespace(), None, ai, None, {}, tools)
        runnable, invoke = await model._open([HumanMessage("hi")], hold=False)
        await runnable.ainvoke([HumanMessage("hi")], **invoke)
        return sent[-1]["tools"]

    first = await call(specs)
    assert await call(specs) == first
    assert made == ["lookup", "search"]
    await lc.bind_tools([to_structured_tool(spec) for spec in specs]).ainvoke([HumanMessage("hi")])
    assert json.dumps(sent[-1]["tools"]) == json.dumps(first)
    assert [tool["function"]["name"] for tool in await call(specs[:1])] == ["lookup"]
