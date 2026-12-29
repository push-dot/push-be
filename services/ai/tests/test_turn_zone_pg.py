"""time_zone_of on a migrated Postgres (BILLING_PG_URL)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import uuid4

from app.harness.personal.upcoming import active_work_lines
from app.harness.turn_zone import SEOUL, turn_zone, zone_of_user
from tests import test_bot_tasks_pg as tasks_pg

db = tasks_pg.db
pytestmark = tasks_pg.pytestmark


async def _user(db, zone: str | None) -> object:
    user = uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name, time_zone) "
        "VALUES ($1, 'test', $2, 'zone', $3)",
        user,
        str(user),
        zone,
    )
    return user


async def _consent(db, user, version: str | None) -> None:
    at = None if version is None else datetime.now(UTC)
    await db.q().execute(
        "INSERT INTO user_consents (user_id, ai_transfer_at, ai_transfer_version) "
        "VALUES ($1, $2, $3)",
        user,
        at,
        version,
    )


async def test_zone_of_user_follows_the_notice(db):
    user = await _user(db, "America/New_York")
    await _consent(db, user, "2.0")
    assert await zone_of_user(db, user) is SEOUL
    for version in ("2.1", "2.10"):
        await db.q().execute(
            "UPDATE user_consents SET ai_transfer_version = $2 WHERE user_id = $1", user, version)
        assert (await zone_of_user(db, user)).key == "America/New_York"
    for version in ("1.9", "web-employer-1.1"):
        await db.q().execute(
            "UPDATE user_consents SET ai_transfer_version = $2 WHERE user_id = $1", user, version)
        assert await zone_of_user(db, user) is SEOUL
    await db.q().execute(
        "UPDATE user_consents SET ai_transfer_at = NULL, ai_transfer_version = NULL "
        "WHERE user_id = $1",
        user,
    )
    assert await zone_of_user(db, user) is SEOUL
    await db.q().execute(
        "UPDATE users SET time_zone = NULL WHERE id = $1", user)
    await db.q().execute(
        "UPDATE user_consents SET ai_transfer_at = now(), ai_transfer_version = '2.1' "
        "WHERE user_id = $1",
        user,
    )
    assert await zone_of_user(db, user) is SEOUL
    await db.q().execute("UPDATE users SET time_zone = 'America/New_York' WHERE id = $1", user)
    await db.q().execute("DELETE FROM user_consents WHERE user_id = $1", user)
    assert await zone_of_user(db, user) is SEOUL


async def test_an_interview_shows_the_new_york_hour(db):
    user = await _user(db, "America/New_York")
    await _consent(db, user, "2.1")
    zone = await zone_of_user(db, user)
    starts = datetime(2027, 1, 11, 20, 0, tzinfo=UTC)
    await db.q().execute(
        "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at) "
        "VALUES ($1, $2, 'INTERVIEW', 'onsite', $3, $4)",
        uuid4(),
        user,
        starts,
        starts + timedelta(hours=1),
    )
    token = turn_zone.set(zone)
    try:
        text = await active_work_lines(db, user, now=datetime(2027, 1, 11, 18, 0, tzinfo=UTC))
    finally:
        turn_zone.reset(token)
    assert text is not None
    assert "01-11 15:00" in text
    assert "01-12 05:00" not in text
