"""The job that asks is not other work, on a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.personal.upcoming import active_work_lines
from app.harness.tools import ToolContext
from tests import test_bot_tasks_pg as tasks_pg

_UPSERT = next(tool for tool in PERSONAL_TOOLS if tool.name == "upsert_task")
db, person, conversation = tasks_pg.db, tasks_pg.person, tasks_pg.conversation
pytestmark = tasks_pg.pytestmark


async def agreed(db):
    user = await person(db)
    await db.q().execute(
        "INSERT INTO user_consents "
        "(user_id, terms_version, age14_at, service_terms_at, privacy_at) "
        "VALUES ($1, '1.4', now(), now(), now())",
        user,
    )
    return user


async def job(db, user, conv, status="RUNNING", kind="chat"):
    job_id = uuid4()
    await db.q().execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, status, attempts, max_attempts, "
        "payload, conversation_id) VALUES ($1, $2, $3, $4, $5, 0, 4, '{}', $6)",
        job_id,
        kind,
        "q:" + kind,
        user,
        status,
        conv,
    )
    return job_id


async def call(db, user, conv, job_id, **args):
    ctx = ToolContext(
        user_id=str(user),
        company_id=None,
        conversation_id=str(conv),
        job_id=str(job_id),
        tool_call_id=str(uuid4()),
        db=db,
        core=SimpleNamespace(),
    )
    return await _UPSERT.run(ctx, _UPSERT.args_model(**args))


async def two_turns(db):
    """Turn 1 makes a task and ends. Turn 2 of the same conversation is running."""
    user = await agreed(db)
    conv = await conversation(db, user)
    first = await job(db, user, conv)
    made = await call(db, user, conv, first, title="서류 보내기")
    await db.q().execute("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1", first)
    return user, conv, await job(db, user, conv), made["task"]["id"]


async def done(db, user, conv, job_id, task_id):
    return await call(db, user, conv, job_id, task_id=task_id, status="done", expected_revision=1)


async def test_the_running_turn_closes_its_task(db):
    result = await done(db, *await two_turns(db))
    assert (result["task"]["status"], result["task"]["revision"]) == ("done", 2)


async def test_a_push_send_does_not_block(db):
    user, conv, own, task_id = await two_turns(db)
    await job(db, user, conv, "RETRY", "notify")
    result = await done(db, user, conv, own, task_id)
    assert (result["task"]["status"], result["task"]["revision"]) == ("done", 2)


async def test_another_running_chat_job_blocks(db):
    user, conv, own, task_id = await two_turns(db)
    await job(db, user, conv)
    result = await done(db, user, conv, own, task_id)
    assert result["error"] == "TASK_BLOCKED"
    assert result["blockers"]["active_jobs"] == 1


async def test_the_running_turn_renames_and_moves_the_due_date(db):
    user, conv, own, task_id = await two_turns(db)
    result = await call(
        db,
        user,
        conv,
        own,
        task_id=task_id,
        title="새 제목",
        due_at="2027-02-01T09:00:00+09:00",
        expected_revision=1,
    )
    task = result["task"]
    assert (task["title"], task["due_at"], task["revision"]) == (
        "새 제목",
        "2027-02-01T00:00:00Z",
        2,
    )


async def test_active_work_leaves_out_the_own_job_and_push_sends(db):
    user = await person(db)
    conv = await conversation(db, user)
    own = await job(db, user, conv)
    await job(db, user, conv, "RETRY", "notify")
    assert await active_work_lines(db, user, job_id=str(own)) is None
    await job(db, user, conv, "QUEUED", "analysis")
    block = await active_work_lines(db, user, job_id=str(own))
    assert block is not None
    assert block.count("진행 중인 작업") == 1
    assert "analysis (QUEUED)" in block
