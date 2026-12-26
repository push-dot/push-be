from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import Any
from uuid import UUID

from app.db import DB, NotFoundError
from app.domain.pagination import Cursor, Page, PageRequest, new_page

# A company reads only what was sent with the apply button; the same words as sentByApply("a") in core.
SENT_BY_APPLY = (
    "EXISTS (SELECT 1 FROM application_events ae "
    "WHERE ae.application_id = a.id AND ae.type = 'APPLIED')"
)


class Store:
    def __init__(self, db: DB):
        self.d = db

    def q(self) -> Any:
        return self.d.q()

    async def one(self, sql: str, *args: object) -> Any:
        row = await self.q().fetchrow(sql, *args)
        if row is None:
            raise NotFoundError()
        return row

    async def guard_update(self, table: str, id_: UUID, user_id: UUID, sql: str, *args: object) -> None:
        tag = await self.q().execute(sql, *args)
        if tag.split()[-1] == "0":
            await self.d.revision_guard(table, id_, user_id)


def like_contains(text: str) -> str:
    """ILIKE pattern matching ``text`` literally; pair with ESCAPE '\\'."""
    return "%" + text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def to_model(cls: type[Any], row: Any) -> Any:
    return cls(**dict(row))


def list_page(rows: Iterable[Any], page: PageRequest, cls: type[Any], cursor_of: Callable[[Any], Cursor]) -> Page[Any]:
    items = [to_model(cls, r) for r in rows]
    return new_page(items, page.effective_limit(), cursor_of)


class Conds:
    def __init__(self) -> None:
        self.where: list[str] = []
        self.args: list[Any] = []

    def add(self, clause: str, *vals: object) -> None:
        self.args.extend(vals)
        n = len(self.args)
        self.where.append(clause.format(*["$" + str(i) for i in range(n - len(vals) + 1, n + 1)]))

    def cursor(self, page: PageRequest) -> None:
        if page.cursor is not None:
            self.args.extend([page.cursor.created_at, page.cursor.id])
            n = len(self.args)
            self.where.append(f"(created_at, id) < (${n - 1}, ${n})")

    def query(self, cols: str, table: str, limit: int) -> tuple[str, list[Any]]:
        self.args.append(limit + 1)
        return (f"SELECT {cols} FROM {table} WHERE {' AND '.join(self.where)} "
                f"ORDER BY created_at DESC, id DESC LIMIT ${len(self.args)}"), self.args


def m(cls: type[Any]) -> Callable[[Any], Any]:
    def conv(row: Any) -> Any:
        return cls(**dict(row))
    return conv
