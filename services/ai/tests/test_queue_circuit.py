from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest

from app.framework.provider_failure import AUTH, CREDIT, ProviderHttpError
from app.queue.circuit import FAIL_WINDOW_S, ProviderCircuit
from tests.queue_redis import GroupCheckedRedis as FakeRedis
from tests.test_queue_worker import CONV, MemoryJobs, queued, worker

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)
IDS = [
    UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"),
    UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"),
    UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3"),
    UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4"),
    UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5"),
]


def circuit_on(redis):
    return ProviderCircuit(redis, now=lambda: NOW)


class BlockDB:
    def __init__(self):
        self.blocks = {}
        self.calls = []

    def q(self):
        return self

    async def execute(self, sql, *args):
        self.calls.append((sql, args))
        if sql.startswith("INSERT INTO provider_blocks"):
            self.blocks[args[0]] = args[1]
        elif sql.startswith("DELETE FROM provider_blocks"):
            self.blocks.pop(args[0], None)
        return "OK"

    async def fetch(self, sql, *args):
        self.calls.append((sql, args))
        return [{"provider": p} for p in self.blocks]


class BrokenBlockDB:
    def q(self):
        return self

    async def execute(self, sql, *args):
        raise RuntimeError("db down")

    async def fetch(self, sql, *args):
        raise RuntimeError("db down")


@pytest.mark.asyncio
async def test_five_failures_in_two_minutes_open_the_circuit():
    redis = FakeRedis(decode_responses=True)
    circuit = circuit_on(redis)
    for _ in range(4):
        assert await circuit.record_failure("OPENAI", NOW) is False
    assert await circuit.is_open("OPENAI") is False
    assert await circuit.record_failure("OPENAI", NOW) is True
    assert await circuit.is_open("OPENAI") is True


@pytest.mark.asyncio
async def test_failures_older_than_the_window_do_not_open_it():
    redis = FakeRedis(decode_responses=True)
    circuit = circuit_on(redis)
    old = NOW - timedelta(seconds=FAIL_WINDOW_S + 1)
    for _ in range(4):
        await circuit.record_failure("OPENAI", old)
    assert await circuit.record_failure("OPENAI", NOW) is False
    assert await circuit.is_open("OPENAI") is False


@pytest.mark.asyncio
async def test_probe_closes_the_circuit_after_success():
    redis = FakeRedis(decode_responses=True)
    circuit = circuit_on(redis)
    for _ in range(5):
        await circuit.record_failure("OPENAI", NOW)
    assert await circuit.probe_open(lambda _provider: _false()) is False
    assert await circuit.is_open("OPENAI") is True
    # The failed probe holds the per-provider probe key for 30s; let it expire.
    await redis.delete("circuit:provider:OPENAI:probe")

    async def healthy(_provider):
        return True

    assert await circuit.probe_open(healthy) is True
    assert await circuit.is_open("OPENAI") is False


@pytest.mark.asyncio
async def test_opening_the_circuit_records_the_block_and_close_clears_it():
    redis = FakeRedis(decode_responses=True)
    db = BlockDB()
    circuit = ProviderCircuit(redis, now=lambda: NOW, db=db)
    for _ in range(4):
        assert await circuit.record_failure("OPENAI", NOW, cause=CREDIT) is False
    assert db.blocks == {}
    assert await circuit.record_failure("OPENAI", NOW, cause=CREDIT) is True
    assert db.blocks == {"OPENAI": "provider_credit"}
    assert db.calls[-1][1][2] == NOW
    await circuit.close("OPENAI")
    assert db.blocks == {}


@pytest.mark.asyncio
async def test_a_provider_block_db_failure_does_not_break_the_worker():
    redis = FakeRedis(decode_responses=True)
    circuit = ProviderCircuit(redis, now=lambda: NOW, db=BrokenBlockDB())
    for _ in range(4):
        await circuit.record_failure("OPENAI", NOW, cause=AUTH)
    assert await circuit.record_failure("OPENAI", NOW, cause=AUTH) is True
    assert await circuit.is_open("OPENAI") is True
    await circuit.close("OPENAI")
    assert await circuit.is_open("OPENAI") is False


async def _false():
    return False


async def _run_job(box, db, job_id):
    await box.queue.add("q:chat", job_id)
    msg = (await box.queue.read("ai", "worker-a", ["q:chat"], 1, 0))[0]
    return await box.process(msg)


@pytest.mark.asyncio
async def test_open_circuit_holds_the_job_queued_instead_of_failed():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[IDS[0]] = queued(IDS[0], conversation_id=CONV)
    circuit = circuit_on(redis)
    for _ in range(5):
        await circuit.record_failure("OPENAI", NOW)

    async def should_not_run(_ctx):
        raise AssertionError("a held job must not call the provider")

    box = worker(redis, db, {"chat": should_not_run})
    box.circuit = circuit
    outcome = await _run_job(box, db, IDS[0])
    assert outcome == "delayed"
    assert db.jobs[IDS[0]]["status"] == "QUEUED"
    assert db.jobs[IDS[0]]["attempts"] == 0
    assert await redis.zcard("q:delayed") == 1


@pytest.mark.asyncio
async def test_fifth_auth_failure_opens_the_circuit_and_holds_that_job():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    circuit = circuit_on(redis)
    box = worker(redis, db, {"chat": _auth_failure})
    box.circuit = circuit
    for job_id in IDS[:4]:
        db.jobs[job_id] = queued(job_id, conversation_id=CONV)
        assert await _run_job(box, db, job_id) == "failed"
        assert db.jobs[job_id]["status"] == "FAILED"
    db.jobs[IDS[4]] = queued(IDS[4], conversation_id=CONV)
    assert await _run_job(box, db, IDS[4]) == "delayed"
    assert db.jobs[IDS[4]]["status"] == "QUEUED"
    assert db.jobs[IDS[4]]["attempts"] == 0
    assert await circuit.is_open("OPENAI") is True


async def _auth_failure(_ctx):
    raise ProviderHttpError(401, "bad key")


@pytest.mark.asyncio
async def test_held_job_runs_after_a_successful_probe():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    job_id = IDS[0]
    db.jobs[job_id] = queued(job_id, conversation_id=CONV)
    circuit = circuit_on(redis)
    for _ in range(5):
        await circuit.record_failure("OPENAI", NOW)
    box = worker(redis, db, {"chat": _auth_failure})
    box.circuit = circuit
    assert await _run_job(box, db, job_id) == "delayed"
    assert db.jobs[job_id]["status"] == "QUEUED"

    async def healthy(_provider):
        return True

    await redis.delete("circuit:provider:OPENAI:probe")
    assert await circuit.probe_open(healthy) is True
    assert await box.queue.promote_due(NOW + timedelta(seconds=60)) == 1

    async def ok(_ctx):
        return {"operationId": "op-1"}

    box.handlers["chat"] = ok
    msg = (await box.queue.read("ai", "worker-a", ["q:chat"], 1, 0))[0]
    assert await box.process(msg) == "done"
    assert db.jobs[job_id]["status"] == "DONE"


@pytest.mark.asyncio
async def test_a_block_row_without_its_redis_key_is_probed_and_cleared():
    redis = FakeRedis(decode_responses=True)
    db = BlockDB()
    db.blocks["OPENAI"] = "provider_credit"
    circuit = ProviderCircuit(redis, now=lambda: NOW, db=db)
    assert await circuit.open_providers() == ["OPENAI"]

    async def healthy(provider):
        return True

    assert await circuit.probe_open(healthy, NOW) is True
    assert db.blocks == {}


@pytest.mark.asyncio
async def test_open_providers_survives_a_db_read_failure():
    redis = FakeRedis(decode_responses=True)
    circuit = ProviderCircuit(redis, now=lambda: NOW, db=BrokenBlockDB())
    assert await circuit.open_providers() == []


@pytest.mark.asyncio
async def test_one_open_circuit_is_found_among_fifty_other_keys_without_a_scan():
    redis = FakeRedis(decode_responses=True)
    scans = 0

    def scan_iter(*_args, **_kwargs):
        nonlocal scans
        scans += 1
        return iter(())

    redis.scan_iter = scan_iter
    for n in range(50):
        await redis.set(f"rate:{n}", "1")
    await redis.set("circuit:provider:GROK:open", "1")
    circuit = ProviderCircuit(redis, now=lambda: NOW)
    assert await circuit.open_providers() == ["GROK"]
    assert scans == 0


def ingest_job(id_, payload):
    return {**queued(id_, queue="q:ingest"), "type": "ingest", "payload": payload}


@pytest.mark.asyncio
async def test_an_ingest_of_a_source_waits_a_day_without_a_try_and_runs_once():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    job_id = IDS[0]
    db.jobs[job_id] = ingest_job(job_id, {"sourceId": "s"})
    circuit = circuit_on(redis)
    for _ in range(5):
        await circuit.record_failure("OPENAI", NOW)
    runs = []

    async def ingest(ctx):
        runs.append(ctx.job["id"])
        return {"nodes": 1}

    clock = [NOW]
    box = worker(redis, db, {"ingest": ingest}, queues=["q:ingest"])
    box.circuit = circuit
    box.now = lambda: clock[0]
    await box.queue.add("q:ingest", job_id)
    for _ in range(24):
        msg = (await box.queue.read("ai", "worker-a", ["q:ingest"], 1, 0))[0]
        assert await box.process(msg) == "delayed"
        clock[0] += timedelta(hours=1)
        assert await box.queue.promote_due(clock[0]) == 1
    assert (db.jobs[job_id]["status"], db.jobs[job_id]["attempts"], runs) == ("QUEUED", 0, [])

    await circuit.close("OPENAI")
    msg = (await box.queue.read("ai", "worker-a", ["q:ingest"], 1, 0))[0]
    assert await box.process(msg) == "done"
    assert runs == [job_id]
    assert await box.queue.promote_due(clock[0] + timedelta(days=1)) == 0
    assert await box.queue.read("ai", "worker-a", ["q:ingest"], 1, 0) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [{"jobId": "j"}, {"postingId": "p"}, {"documentId": "d"}, {"evidenceId": "e"},
                                     {"attachmentId": "a"}])
async def test_an_ingest_that_needs_no_provider_runs_while_the_circuit_is_open(payload):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[IDS[0]] = ingest_job(IDS[0], payload)
    circuit = circuit_on(redis)
    for _ in range(5):
        await circuit.record_failure("OPENAI", NOW)

    async def ingest(_ctx):
        return {"nodes": 1}

    box = worker(redis, db, {"ingest": ingest}, queues=["q:ingest"])
    box.circuit = circuit
    await box.queue.add("q:ingest", IDS[0])
    msg = (await box.queue.read("ai", "worker-a", ["q:ingest"], 1, 0))[0]
    assert await box.process(msg) == "done"
