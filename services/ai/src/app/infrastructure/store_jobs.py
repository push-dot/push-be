from __future__ import annotations

from typing import Optional
from uuid import UUID

from app.domain.entities import GapAnalysis, JobPosting
from app.domain.pagination import Cursor, Page
from app.infrastructure.store_common import SENT_BY_APPLY, Conds, Store, like_contains
from app.jsonutil import dump

_JOB_COLS = ("id, user_id, revision, company, title, source_kind, source_url, source_text, "
             "requirements, preferred, keywords, risks, deadline, language, archived, "
             "created_at, updated_at")
_ANALYSIS_COLS = ("id, user_id, application_id, job_id, job_revision, evidence_ids, matched, "
                  "missing, preferred_missing, risks, fit_score, method, stale, created_at")
_URL_SOURCE_KINDS = frozenset({"URL", "LINK", "DOM"})
_URL_SOURCE_TEXT_CAP = 2000


def stored_source_text(source_kind: str, source_text: str) -> str:
    """A fetched posting keeps its link and a short excerpt; pasted text stays whole."""
    if source_kind in _URL_SOURCE_KINDS:
        return source_text[:_URL_SOURCE_TEXT_CAP]
    return source_text


def _job(row) -> JobPosting:
    j = dict(row)
    for k in ("requirements", "preferred", "keywords", "risks"):
        j[k] = j.get(k) or []
    return JobPosting(**j)


class JobStore(Store):
    async def create(self, j: JobPosting) -> None:
        await self.q().execute(
            f"INSERT INTO jobs ({_JOB_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
            j.id, j.user_id, j.revision, j.company, j.title, j.source_kind, j.source_url,
            stored_source_text(j.source_kind, j.source_text),
            dump(j.requirements), dump(j.preferred), dump(j.keywords),
            dump(j.risks), j.deadline.date() if j.deadline else None, j.language, j.archived, j.created_at, j.updated_at)

    async def get(self, user_id: UUID, id_: UUID) -> JobPosting:
        return _job(await self.one(
            f"SELECT {_JOB_COLS} FROM jobs WHERE id = $1 AND user_id = $2", id_, user_id))

    async def find_by_source_url(self, user_id: UUID, source_url: str) -> Optional[JobPosting]:
        row = await self.q().fetchrow(
            f"SELECT {_JOB_COLS} FROM jobs WHERE user_id = $1 AND source_url = $2 "
            "ORDER BY created_at DESC LIMIT 1", user_id, source_url)
        return _job(row) if row else None

    async def list(self, user_id: UUID, archived: Optional[bool], query: str, page) -> Page:
        c = Conds()
        c.add("user_id = {}", user_id)
        if archived is not None:
            c.add("archived = {}", archived)
        if query:
            c.add("(company ILIKE {} ESCAPE '\\' OR title ILIKE {} ESCAPE '\\')",
                  like_contains(query), like_contains(query))
        c.cursor(page)
        sql, args = c.query(_JOB_COLS, "jobs", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        items = [_job(r) for r in rows]
        from app.domain.pagination import new_page
        return new_page(items, page.effective_limit(), lambda j: Cursor(j.created_at, j.id))

    async def update(self, j: JobPosting, expected: int) -> None:
        await self.guard_update(
            "jobs", j.id, j.user_id,
            "UPDATE jobs SET revision = revision + 1, company = $3, title = $4, "
            "source_kind = $5, source_url = $6, source_text = $7, requirements = $8, "
            "preferred = $9, keywords = $10, risks = $11, deadline = $12, language = $13, "
            "archived = $14, updated_at = $15 "
            "WHERE id = $1 AND user_id = $2 AND revision = $16",
            j.id, j.user_id, j.company, j.title, j.source_kind, j.source_url,
            stored_source_text(j.source_kind, j.source_text),
            dump(j.requirements), dump(j.preferred), dump(j.keywords), dump(j.risks),
            j.deadline.date() if j.deadline else None, j.language, j.archived, j.updated_at, expected)


def _analysis(row) -> GapAnalysis:
    g = dict(row)
    for k in ("evidence_ids", "matched", "missing", "preferred_missing", "risks"):
        g[k] = g.get(k) or []
    return GapAnalysis(**g)


class GapAnalysisStore(Store):
    async def create(self, g: GapAnalysis) -> None:
        await self.q().execute(
            f"INSERT INTO gap_analyses ({_ANALYSIS_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
            g.id, g.user_id, g.application_id, g.job_id, g.job_revision,
            dump(g.evidence_ids), dump(g.matched), dump(g.missing), dump(g.preferred_missing),
            dump(g.risks), g.fit_score, g.method, g.stale, g.created_at)

    async def get(self, user_id: UUID, id_: UUID) -> GapAnalysis:
        return _analysis(await self.one(
            f"SELECT {_ANALYSIS_COLS} FROM gap_analyses WHERE id = $1 AND user_id = $2",
            id_, user_id))

    async def list_by_job(self, user_id: UUID, job_id: UUID, page) -> Page:
        c = Conds()
        c.add("user_id = {}", user_id)
        c.add("job_id = {}", job_id)
        c.cursor(page)
        sql, args = c.query(_ANALYSIS_COLS, "gap_analyses", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        items = [_analysis(r) for r in rows]
        from app.domain.pagination import new_page
        return new_page(items, page.effective_limit(), lambda g: Cursor(g.created_at, g.id))

    async def mark_stale_for_job(self, user_id: UUID, job_id: UUID, except_id: UUID) -> None:
        await self.q().execute(
            "UPDATE gap_analyses SET stale = true WHERE user_id = $1 AND job_id = $2 AND id <> $3",
            user_id, job_id, except_id)

    async def count_by_application(self, user_id: UUID, application_id: UUID) -> int:
        return await self.q().fetchval(
            "SELECT count(*) FROM gap_analyses WHERE user_id = $1 AND application_id = $2",
            user_id, application_id)


# The same switch as REFERENCE_AVAILABLE in core-api consents.ts: while it is off nobody's sample is written or used.
REFERENCE_AVAILABLE = False


class ReferenceSampleStore(Store):
    # Only an agreement to the 2.0 text counts (core-api consents.ts REFERENCE_VERSION).
    # connected: the user has or had Calendar, Drive or Notion connected. The row stays after a disconnect.
    async def context(self, user_id: UUID):
        return await self.q().fetchrow(
            "SELECT u.plan AS plan, p.job_category AS job_category, "
            "p.tenure_years AS tenure_years, "
            "$2::boolean AND COALESCE(c.reference_data AND c.reference_version = '2.0', false) AS reference_data, "
            "EXISTS (SELECT 1 FROM connection_consents k WHERE k.user_id = u.id) AS connected "
            "FROM users u "
            "LEFT JOIN profiles p ON p.user_id = u.id "
            "LEFT JOIN user_consents c ON c.user_id = u.id "
            "WHERE u.id = $1",
            user_id, REFERENCE_AVAILABLE)

    async def insert(self, sample_id, source_user_id, job_category, tenure_years,
                     fit_score, band, plan, features, part_scores) -> None:
        await self.q().execute(
            "INSERT INTO reference_samples ("
            "id, source_user_id, job_category, tenure_years, fit_score, score_band, "
            "part_scores, plan, features) "
            "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
            sample_id, source_user_id, job_category, tenure_years, fit_score, band,
            dump(part_scores), plan, dump(features))

    async def application_owner(self, application_id, company_id):
        return await self.q().fetchval(
            "SELECT a.user_id FROM applications a "
            "JOIN jobs j ON j.id = a.job_id "
            "JOIN job_postings p ON p.id = j.source_posting_id "
            "WHERE a.id = $1 AND p.company_id = $2 AND " + SENT_BY_APPLY,
            application_id, company_id)

    async def latest_fit(self, application_id):
        return await self.q().fetchval(
            "SELECT fit_score FROM gap_analyses WHERE application_id = $1 "
            "ORDER BY created_at DESC, id DESC LIMIT 1",
            application_id)

    async def list_for_prompt(self, job_category):
        if not REFERENCE_AVAILABLE:
            return []
        rows = await self.q().fetch(
            "SELECT source_user_id, job_category, tenure_years, score_band, features "
            "FROM reference_samples WHERE job_category = $1 "
            "ORDER BY created_at DESC LIMIT 500",
            job_category)
        return [dict(row) for row in rows]

    async def conversation_application(self, user_id, conversation_id):
        return await self.q().fetchval(
            "SELECT application_id FROM conversations WHERE id = $1 AND user_id = $2",
            conversation_id, user_id)
