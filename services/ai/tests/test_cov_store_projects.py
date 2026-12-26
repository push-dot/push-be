from uuid import UUID, uuid4

import pytest

from app.db import ConflictError, NotFoundError
from app.domain.entities import BLUEPRINT_ARCHIVED, CliRun, ProjectBlueprint, ProjectEvidence
from app.infrastructure.store_projects import (
    _BP_COLS,
    _PEV_COLS,
    _RUN_COLS,
    ProjectStore,
)
from tests.cov_fakes import USER, assert_scoped, entity, fake_db, row

PROJECT = uuid4()


async def test_blueprints():
    b = entity(ProjectBlueprint, user_id=USER, skills=["go"])
    r = row(_BP_COLS, ProjectBlueprint, user_id=USER, skills=None, tasks=None,
            completion_criteria=None, metrics=None,
            estimated_effort={"minHours": 1, "maxHours": 2})
    db, conn = fake_db(None, r, 3, "UPDATE 0", {"revision": 4})
    s = ProjectStore(db)
    await s.create_blueprint(b)
    assert conn.last[2][:2] == (b.id, USER) and conn.last[2][6] == ["go"]
    got = await s.get_blueprint(USER, r["id"])
    assert got.skills == [] and got.tasks == [] and got.estimated_effort.max_hours == 2
    assert_scoped(conn.last, USER)
    assert await s.count_blueprints(USER) == 3
    assert conn.last[2] == (USER, BLUEPRINT_ARCHIVED)
    with pytest.raises(ConflictError):
        await s.update_blueprint(b, 1)
    assert_scoped(conn.calls[-2], USER)


@pytest.mark.parametrize("effort", [None, {}])
async def test_blueprint_with_default_effort_loads(effort):
    r = row(_BP_COLS, ProjectBlueprint, user_id=USER, estimated_effort=effort)
    db, _ = fake_db(r)
    got = await ProjectStore(db).get_blueprint(USER, r["id"])
    assert got.estimated_effort.min_hours == 0 and got.estimated_effort.max_hours == 0


async def test_runs():
    run = entity(CliRun, user_id=USER, arguments=["-y"])
    r = row(_RUN_COLS, CliRun, user_id=USER, arguments=None)
    db, conn = fake_db(r, r, "UPDATE 0", None)
    s = ProjectStore(db)
    got = await s.get_run(USER, PROJECT, r["id"])
    assert got.arguments == []
    assert conn.last[2] == (r["id"], USER, PROJECT)
    assert_scoped(conn.last, USER)
    await s.get_run(USER, UUID(int=0), r["id"])
    assert conn.last[2] == (r["id"], USER) and "project_id" not in conn.last[1].split("WHERE")[1]
    with pytest.raises(NotFoundError):
        await s.update_run(run, 1)
    assert_scoped(conn.calls[-2], USER)


async def test_project_evidence():
    e = entity(ProjectEvidence, user_id=USER)
    r = row(_PEV_COLS, ProjectEvidence, user_id=USER, test_results=None, metrics=None)
    db, conn = fake_db(r, "UPDATE 1")
    s = ProjectStore(db)
    got = await s.get_evidence(USER, PROJECT, r["id"])
    assert got.metrics == []
    assert_scoped(conn.last, USER)
    assert conn.last[2] == (r["id"], USER, PROJECT)
    await s.update_evidence(e, 3)
    assert_scoped(conn.last, USER)
    assert conn.last[2][-1] == 3
