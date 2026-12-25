"""One chat turn through the whole path: a queued job, the real worker, a fake provider on a
loopback HTTP server, Postgres (BILLING_PG_URL) and the events the app reads."""

from __future__ import annotations

import asyncio
import json
import os
from types import SimpleNamespace
from uuid import uuid4

from fakeredis.aioredis import FakeRedis
from langgraph.checkpoint.memory import MemorySaver

from app.clock import utcnow
from app.db import DB, _init_conn
from app.domain.services.ai import AIGate
from app.framework.permit import AiPermit
from app.harness import graph as graph_module
from app.harness import jobs
from app.harness import model as model_module
from app.harness.model import GateModel
from app.harness.runtime import HarnessRuntime
from app.infrastructure.store_chat_jobs import ChatJobStore, QueueJobs
from app.queue.circuit import ProviderCircuit
from app.queue.credits import available_micro, release_job, settle_job
from app.queue.streams import StreamQueue
from app.queue.worker import Worker
from tests.harness_fakes import Gate, service
from tests.permits import PERMIT

MODEL = "deepseek/deepseek-v4.1-flash-1017"
GRANT = 1_000_000
HOLD = 10_000
# 0.001 dollars, what one finished request costs (2 500 micro-credits).
USAGE = {
    "prompt_tokens": 100,
    "completion_tokens": 10,
    "total_tokens": 110,
    "cost": 0.001,
    "cost_details": {"upstream_inference_cost": 0.001},
}
COST = 2_500
ANSWER = "네, 도와드릴게요."


def shorten(patch) -> None:
    """The waits of production (60 s, 45 s, 180 s, 60 s), shortened in the test only."""
    from app.framework import models

    patch.setattr(models, "_TIMEOUT_SECONDS", 1.0)
    patch.setattr(graph_module, "FIRST_CHUNK_TIMEOUT_S", 1.0)
    patch.setattr(graph_module, "CHUNK_IDLE_TIMEOUT_S", 0.75)
    patch.setattr(model_module, "_CALL_TIMEOUT_SECONDS", 5)
    patch.setattr(GateModel, "permit", lambda self: PERMIT)
    patch.setenv("QUEUE_BACKEND", "redis")


# --- the provider ---------------------------------------------------------------------------------


def status(code: int, message: str = "busy") -> tuple:
    return ("status", code, message)


def answer(text: str = ANSWER) -> tuple:
    return ("stream", [{"content": text}], "stop", USAGE)


def tool_call(name: str, arguments: str) -> tuple:
    call = {
        "index": 0,
        "id": f"call_{uuid4().hex[:8]}",
        "type": "function",
        "function": {"name": name, "arguments": arguments},
    }
    return ("stream", [{"tool_calls": [call]}], "tool_calls", USAGE)


EMPTY = ("stream", [], "stop", USAGE)
SILENT = ("silent",)


def stalls(words: str) -> tuple:
    return ("partial", words, "stall")


def drops(words: str) -> tuple:
    return ("partial", words, "drop")


class Provider:
    """An OpenAI-compatible server on 127.0.0.1. A request takes the next step; the last repeats."""

    def __init__(self, *script):
        self.script = list(script)
        self.asked: list[dict] = []
        self.open: set[asyncio.StreamWriter] = set()

    async def __aenter__(self):
        self.server = await asyncio.start_server(self._serve, "127.0.0.1", 0)
        self.url = f"http://127.0.0.1:{self.server.sockets[0].getsockname()[1]}/v1"
        return self

    async def __aexit__(self, *_exc):
        self.server.close()
        for writer in list(self.open):
            writer.close()

    def then(self, *script) -> None:
        self.script = list(script)

    async def _serve(self, reader, writer):
        self.open.add(writer)
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode()
            length = next(
                int(line.split(":")[1])
                for line in head.split("\r\n")
                if line.lower().startswith("content-length")
            )
            self.asked.append(json.loads(await reader.readexactly(length)))
            step = self.script.pop(0) if len(self.script) > 1 else self.script[0]
            await self._answer(step, writer)
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()
            self.open.discard(writer)

    async def _answer(self, step, writer):
        kind = step[0]
        if kind == "silent":
            await asyncio.sleep(120)
            return
        if kind == "status":
            body = json.dumps({"error": {"message": step[2], "code": step[1]}}).encode()
            writer.write(
                f"HTTP/1.1 {step[1]} X\r\ncontent-type: application/json\r\nretry-after-ms: 10\r\n"
                f"content-length: {len(body)}\r\nconnection: close\r\n\r\n".encode()
                + body
            )
            await writer.drain()
            return
        writer.write(
            b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n"
            b"transfer-encoding: chunked\r\n\r\n"
        )
        chunk = {
            "id": f"gen-{len(self.asked)}",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "m",
        }

        async def send(data: str):
            body = f"data: {data}\n\n".encode()
            writer.write(f"{len(body):x}\r\n".encode() + body + b"\r\n")
            await writer.drain()

        def delta(part: dict, finish=None, usage=None) -> str:
            line = {
                **chunk,
                "choices": [
                    {"index": 0, "delta": {"role": "assistant", **part}, "finish_reason": finish}
                ],
            }
            return json.dumps({**line, "usage": usage} if usage else line)

        if kind == "partial":
            for word in step[1].split(" "):
                await send(delta({"content": word + " "}))
            if step[2] == "stall":
                await asyncio.sleep(120)
            return  # no closing chunk: the connection is cut
        _, deltas, finish, usage = step
        for part in deltas:
            if "pause" in part:
                await asyncio.sleep(part["pause"])
                continue
            if "until" in part:
                await part["until"]()
                continue
            await send(delta(part))
        await send(delta({}, finish, usage))
        await send("[DONE]")
        writer.write(b"0\r\n\r\n")
        await writer.drain()


# --- the app --------------------------------------------------------------------------------------


class _Charges(Gate):
    """The scripted gate with the real reservation, usage rows and charge."""

    def __init__(self, real, url):
        super().__init__()
        self.url = url
        self.db = real.db
        for name in ("_reserve", "raise_hold", "_settle", "_release", "charge_unreported", "usage"):
            setattr(self, name, getattr(real, name))

    async def check(self, user_id, ai):
        """Keep the model the job names."""

    def _levers_config(self):
        from app.config import Config

        return Config(managed_ai_key="k", ai_base_url=self.url)


class Chat:
    """One person's conversation with push-bot (kind "chat") or push-agent (kind "employer_ai")."""

    def __init__(self, pool, app_pool, user, company, conversation, kind, url, redis):
        self.pool, self.user, self.company, self.conversation = pool, user, company, conversation
        self.kind, self.redis = kind, redis
        self.db = DB(app_pool)
        self.app_pool = app_pool
        svc = service()
        svc.db = self.db
        svc.ai = _Charges(AIGate(self.db, "k", None), url)
        svc._checkpointer = MemorySaver()
        svc.graph = HarnessRuntime(svc)
        self.svc = svc
        queue = StreamQueue(redis)

        async def turn(ctx):
            async def cancelled(job_id):
                return await ChatJobStore(self.db).worker_status(job_id) == "CANCELLED"

            return await jobs.run_queue_turn(svc, ctx, cancelled)

        async def close(how, job_id):
            async with pool.acquire() as conn:
                await how(conn, job_id, utcnow())

        self.queue = queue
        self.queue_name = "q:chat" if kind == "chat" else "q:agent"
        self.worker = Worker(
            queue,
            QueueJobs(ChatJobStore(self.db)),
            "ai",
            "w",
            [self.queue_name],
            {kind: turn},
            1,
            settle=lambda _db, job_id: close(settle_job, job_id),
            release=lambda _db, job_id: close(release_job, job_id),
            circuit=ProviderCircuit(redis, db=self.db),
            block_ms=0,
        )

    @property
    def company_id(self):
        return self.company

    async def send(self, text: str = "안녕하세요"):
        """The job, hold and message core writes for one message."""
        job = uuid4()
        payload = {
            "text": text,
            "ai": {"provider": "OPENAI", "model": MODEL, "effort": "LOW"},
            "access_mode": "AUTO",
            "context": {},
        }
        await self.pool.execute(
            "INSERT INTO ai_jobs (id, type, queue, user_id, company_id, conversation_id, status, "
            "max_attempts, "
            "payload) VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 3, $7)",
            job,
            self.kind,
            self.queue_name,
            self.user,
            self.company,
            self.conversation,
            json.dumps(payload),
        )
        await self.pool.execute(
            "INSERT INTO credit_reservations (job_id, user_id, company_id, amount_micro, status) "
            "VALUES ($1, $2, $3, $4, 'RESERVED')",
            job,
            self.user,
            self.company,
            HOLD,
        )
        await self.queue.add(self.queue_name, job)
        return job

    async def work(self) -> str:
        messages = await self.worker.next_messages()
        return await self.worker.process(messages[0]) if messages else "nothing"

    async def seen(self, job) -> SimpleNamespace:
        """What the app and the books show for one job."""
        rows = await self.pool.fetch(
            "SELECT type, payload FROM chat_events WHERE job_id = $1 ORDER BY id", job
        )
        events = [(row["type"], json.loads(row["payload"])) for row in rows]
        row = await self.pool.fetchrow(
            "SELECT status, error, attempts FROM ai_jobs WHERE id = $1", job
        )
        hold = await self.pool.fetchrow(
            "SELECT status, settled_micro FROM credit_reservations WHERE job_id = $1", job
        )
        usage = await self.pool.fetch(
            "SELECT status, cost_micro_credits FROM ai_usage WHERE job_id = $1 ORDER BY created_at",
            job,
        )
        async with self.pool.acquire() as conn:
            balance = await available_micro(conn, self.user, self.company)
        return SimpleNamespace(
            status=row["status"],
            attempts=row["attempts"],
            code=(json.loads(row["error"]) if row["error"] else {}).get("code"),
            said="".join(body["text"] for kind, body in events if kind == "token"),
            errors=[
                (body["error"]["code"], body["error"]["message"])
                for kind, body in events
                if kind == "error"
            ],
            ends=[kind for kind, _ in events if kind in ("done", "error", "cancelled")],
            events=[kind for kind, _ in events if kind != "token"],
            hold=(hold["status"], hold["settled_micro"]),
            usage=[(line["status"], line["cost_micro_credits"]) for line in usage],
            balance=balance,
        )


async def chat(pool, url, *, kind="chat", redis=None, ids=None, app_pool=None) -> Chat:
    """A new person (and company for push-agent) with a balance and an empty conversation."""
    import asyncpg  # not installed in every CI job

    app_pool = app_pool or await asyncpg.create_pool(
        os.environ["BILLING_PG_URL"], min_size=0, max_size=4, init=_init_conn
    )
    if ids is None:
        user, company, conversation = uuid4(), None, uuid4()
        await pool.execute(
            "INSERT INTO users (id, provider, provider_subject, display_name) "
            "VALUES ($1, 'email', $2, 'a')",
            user,
            str(user),
        )
        await pool.execute(
            "INSERT INTO user_consents (user_id, ai_transfer_at, ai_transfer_version) "
            "VALUES ($1, now(), '1.0')",
            user,
        )
        if kind == "employer_ai":
            company = uuid4()
            await pool.execute("INSERT INTO companies (id, name) VALUES ($1, 'c')", company)
            await pool.execute(
                "INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')",
                company,
                user,
            )
            await pool.execute(
                "INSERT INTO conversations (id, user_id, company_id) VALUES ($1, $2, $3)",
                conversation,
                user,
                company,
            )
        else:
            bot = uuid4()
            await pool.execute(
                "INSERT INTO bots (id, user_id, kind, company_name, display_name) "
                "VALUES ($1, $2, 'push', '', 'Push Bot')",
                bot,
                user,
            )
            await pool.execute(
                "INSERT INTO conversations (id, user_id, bot_id) VALUES ($1, $2, $3)",
                conversation,
                user,
                bot,
            )
        await pool.execute(
            "INSERT INTO billing_ledger (id, user_id, company_id, type, amount_micro_credits, "
            "balance_after, "
            "reference_id) VALUES ($1, $2, $3, 'PURCHASE', $4, $4, $5)",
            uuid4(),
            None if company else user,
            company,
            GRANT,
            f"grant:{uuid4()}",
        )
    else:
        user, company, conversation = ids
    return Chat(
        pool,
        app_pool,
        user,
        company,
        conversation,
        kind,
        url,
        redis or FakeRedis(decode_responses=True),
    )


async def _agreed(_permit) -> bool:
    return True


def child(url: str, job: str, user: str, conversation: str, company: str = "") -> None:
    """A worker process of its own that takes one job and is killed by the test."""
    import pytest

    async def run():
        import asyncpg  # not installed in every CI job

        pool = await asyncpg.create_pool(os.environ["BILLING_PG_URL"], min_size=1, max_size=4)
        person = await chat(pool, url, kind="employer_ai" if company else "chat",
                            ids=(user, company or None, conversation))
        await person.queue.add(person.queue_name, job)
        await person.work()

    if company:
        # conftest registers what push-agent does at start; this process has no conftest.
        from push_agent.harness.spec import register

        register()
    patch = pytest.MonkeyPatch()
    shorten(patch)
    # conftest answers the agreement question for tests; this process has no conftest.
    patch.setattr(AiPermit, "_agreed", _agreed)
    patch.setattr(graph_module, "CHUNK_IDLE_TIMEOUT_S", 90.0)
    from app.framework import models

    patch.setattr(models, "_TIMEOUT_SECONDS", 90.0)
    patch.setattr(model_module, "_CALL_TIMEOUT_SECONDS", 90)
    asyncio.run(run())
