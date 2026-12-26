from __future__ import annotations

from uuid import UUID

from app.domain.entities import Application, ApplicationEvent, Submission, SubmissionDraft
from app.domain.pagination import Cursor, Page, PageRequest
from app.infrastructure.store_common import Conds, Store, like_contains, list_page, to_model
from app.jsonutil import dump

_APP_COLS = ("id, user_id, revision, job_id, company, title, stage, notes, "
             "applied_at, next_action_at, imported, created_at, updated_at")
_FIT_SCORE = ("(SELECT g.fit_score FROM gap_analyses g WHERE g.application_id = applications.id "
              "ORDER BY g.created_at DESC, g.id DESC LIMIT 1) AS fit_score")
_APP_SELECT = _APP_COLS + ", " + _FIT_SCORE
_EVENT_COLS = "id, user_id, application_id, type, payload, created_at"
_DRAFT_COLS = ("id, user_id, application_id, application_revision, mode, adapter, "
               "document_version_ids, confirmed_submitted, payload_hash, created_at")
_SUB_COLS = ("id, user_id, application_id, mode, adapter, status, document_version_ids, "
             "approval_id, receipt_url, error_code, created_at, updated_at")


class ApplicationStore(Store):
    async def create(self, a: Application) -> None:
        await self.q().execute(
            f"INSERT INTO applications ({_APP_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
            a.id, a.user_id, a.revision, a.job_id, a.company, a.title, a.stage, a.notes,
            a.applied_at, a.next_action_at, a.imported, a.created_at, a.updated_at)

    async def get(self, user_id: UUID, id_: UUID) -> Application:
        return to_model(Application, await self.one(
            f"SELECT {_APP_SELECT} FROM applications WHERE id = $1 AND user_id = $2", id_, user_id))

    async def list(self, user_id: UUID, stage: str | None, query: str, page: PageRequest) -> Page[Application]:
        c = Conds()
        c.add("user_id = {}", user_id)
        if stage:
            c.add("stage = {}", stage)
        if query:
            c.add("(company ILIKE {} ESCAPE '\\' OR title ILIKE {} ESCAPE '\\')",
                  like_contains(query), like_contains(query))
        c.cursor(page)
        sql, args = c.query(_APP_SELECT, "applications", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        return list_page(rows, page, Application, lambda a: Cursor(a.created_at, a.id))

    async def update(self, a: Application, expected: int) -> None:
        await self.guard_update(
            "applications", a.id, a.user_id,
            "UPDATE applications SET revision = revision + 1, stage = $3, notes = $4, "
            "applied_at = $5, next_action_at = $6, imported = $7, updated_at = $8 "
            "WHERE id = $1 AND user_id = $2 AND revision = $9",
            a.id, a.user_id, a.stage, a.notes, a.applied_at, a.next_action_at, a.imported,
            a.updated_at, expected)

    async def add_event(self, e: ApplicationEvent) -> None:
        await self.q().execute(
            "INSERT INTO application_events (id, user_id, application_id, type, payload, "
            "created_at) VALUES ($1,$2,$3,$4,$5,$6)",
            e.id, e.user_id, e.application_id, e.type, dump(e.payload), e.created_at)


class SubmissionStore(Store):
    async def get_draft(self, user_id: UUID, id_: UUID) -> SubmissionDraft:
        return to_model(SubmissionDraft, await self.one(
            f"SELECT {_DRAFT_COLS} FROM submission_drafts WHERE id = $1 AND user_id = $2",
            id_, user_id))

    async def create(self, s: Submission) -> None:
        await self.q().execute(
            f"INSERT INTO submissions ({_SUB_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
            s.id, s.user_id, s.application_id, s.mode, s.adapter, s.status,
            dump(s.document_version_ids), s.approval_id, s.receipt_url, s.error_code,
            s.created_at, s.updated_at)

    async def list(self, user_id: UUID, application_id: UUID, page: PageRequest) -> Page[Submission]:
        c = Conds()
        c.add("user_id = {}", user_id)
        c.add("application_id = {}", application_id)
        c.cursor(page)
        sql, args = c.query(_SUB_COLS, "submissions", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        return list_page(rows, page, Submission, lambda s: Cursor(s.created_at, s.id))
