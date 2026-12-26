from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast
from uuid import UUID, uuid4

from app.clock import utcnow
from app.db import DB, NotFoundError
from app.domain import entities as ent
from app.domain.content import code_point_slice
from app.domain.errors import internal, not_found, revision_conflict
from app.domain.services.ai import AIGate
from app.domain.validators import code_point_len
from app.infrastructure.store_applications import ApplicationStore
from app.infrastructure.store_calendar import InterviewStore
from app.infrastructure.store_evidence import EvidenceStore
from app.infrastructure.store_jobs import JobStore
from app.infrastructure.store_operations import OperationStore
from app.jsonutil import _ts

if TYPE_CHECKING:
    from langchain_core.language_models import BaseChatModel


class InterviewService:
    def __init__(self, db: DB, ai: AIGate):
        self.db = db
        self.interviews = InterviewStore(db)
        self.applications = ApplicationStore(db)
        self.jobs = JobStore(db)
        self.evidence = EvidenceStore(db)
        self.ops = OperationStore(db)
        self.ai = ai

    async def prepare(self, user_id: UUID, id_: UUID, expected: int,
                      ai: ent.AiOptions | None, model: BaseChatModel | None = None) -> ent.Operation:
        """``model`` is the chat turn's model; None (the REST path) keeps the rule-based output."""
        await self.ai.check(user_id, ai)

        async def load() -> tuple[ent.InterviewSession, ent.JobPosting, list[ent.CareerEvidence], dict[str, Any]]:
            try:
                v = await self.interviews.get(user_id, id_)
            except NotFoundError:
                raise not_found() from None
            if v.revision != expected:
                raise revision_conflict(v.revision)
            try:
                app = await self.applications.get(user_id, v.application_id)
                job = await self.jobs.get(user_id, app.job_id)
            except Exception as err:
                raise internal() from err
            eids = [str(e) for e in v.evidence_ids]
            questions = [
                {"question": "Describe your experience with: " + req,
                 "requirement": req, "evidenceIds": eids}
                for req in job.requirements
            ]
            star_answers = []
            rows = []
            for eid in v.evidence_ids:
                try:
                    e = await self.evidence.get(user_id, eid)
                except NotFoundError:
                    raise not_found() from None
                rows.append(e)
                star_answers.append({
                    "evidenceIds": [str(eid)], "situation": e.title,
                    "task": "", "action": "", "result": "",
                    "needsInput": ["task", "action", "result"]})
            research = []
            for cs in v.company_sources:
                claim = cs.source_text
                if code_point_len(claim) > 200:
                    claim = cast("str", code_point_slice(claim, 0, 200))
                research.append({
                    "claim": claim, "sourceUrl": cs.source_url,
                    "accessedAt": _ts(cs.accessed_at),
                    "verificationStatus": ent.VERIFICATION_USER_PROVIDED})
            value = {"questions": questions, "starAnswers": star_answers,
                     "research": research}
            return v, job, rows, value

        async def save(application_id: UUID, value: dict[str, Any]) -> ent.Operation:
            now = utcnow()
            op = ent.Operation(
                id=uuid4(), user_id=user_id, type=ent.OP_INTERVIEW_PREPARE,
                application_id=application_id, status=ent.OP_SUCCEEDED,
                result=ent.OperationResult(
                    kind=ent.OP_INTERVIEW_PREPARE, value=value),
                created_at=now, updated_at=now)
            await self.ops.create(op)
            return op

        if model is None:
            async def work() -> ent.Operation:
                v, _, _, value = await load()
                return await save(v.application_id, value)

            return await self.db.run(work)
        # Model calls run outside the transaction, so no connection is held while they run.
        from app.harness.personal.interview_prep import prepare as prepare_with_model

        v, job, rows, value = await self.db.run(load)
        value = await prepare_with_model(
            model, list(job.requirements), rows, list(v.company_sources), value)
        return await self.db.run(lambda: save(v.application_id, value))
