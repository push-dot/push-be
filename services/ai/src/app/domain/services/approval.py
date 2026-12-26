from __future__ import annotations

import json
from typing import Any
from uuid import UUID, uuid4

from app.clock import utcnow
from app.db import DB, NotFoundError
from app.domain import entities as ent
from app.domain.errors import (
    DomainError,
    approval_required,
    approval_stale,
    internal,
    invalid_transition,
    map_revision_err,
    not_found,
    revision_conflict,
    validation_field,
)
from app.domain.pagination import Page, PageRequest
from app.domain.validators import hash_bytes
from app.framework.log_event import APPROVAL_CONSUMED, log_event
from app.infrastructure.store_applications import ApplicationStore, SubmissionStore
from app.infrastructure.store_documents import DocumentStore
from app.infrastructure.store_evidence import EvidenceStore
from app.infrastructure.store_operations import ApprovalStore
from app.infrastructure.store_projects import ProjectStore
from app.jsonutil import to_jsonable


def hash_json(v: object) -> str:
    return hash_bytes(json.dumps(to_jsonable(v), separators=(",", ":"),
                                 sort_keys=True).encode())


class ApprovalService:
    def __init__(self, db: DB):
        self.db = db
        self.approvals = ApprovalStore(db)
        self.applications = ApplicationStore(db)
        self.evidence = EvidenceStore(db)
        self.documents = DocumentStore(db)
        self.submissions = SubmissionStore(db)
        self.projects = ProjectStore(db)

    async def list(self, user_id: UUID, application_id: UUID | None,
                   status: str | None, page: PageRequest) -> Page[ent.Approval]:
        try:
            return await self.approvals.list(user_id, application_id, status, page)
        except Exception as err:
            raise internal() from err

    async def get(self, user_id: UUID, id_: UUID) -> tuple[ent.Approval, dict[str, Any]]:
        try:
            a = await self.approvals.get(user_id, id_)
        except NotFoundError:
            raise not_found() from None
        except Exception as err:
            raise internal() from err
        return a, await self._target_summary(user_id, a)

    async def _target_summary(self, user_id: UUID, a: ent.Approval) -> dict[str, Any]:
        try:
            if a.kind == ent.APPROVAL_EVIDENCE_USE:
                e = await self.evidence.get(user_id, a.target_id)
                return {"type": "EVIDENCE", "id": str(e.id), "title": e.title, "kind": e.kind}
            if a.kind == ent.APPROVAL_DOCUMENT_FINALIZE:
                v = await self.documents.get_version(user_id, UUID(int=0), a.target_id)
                return {"type": "DOCUMENT_VERSION", "id": str(v.id),
                        "documentId": str(v.document_id), "number": v.number}
            if a.kind == ent.APPROVAL_APPLICATION_SUBMIT:
                d = await self.submissions.get_draft(user_id, a.target_id)
                return {"type": "SUBMISSION_DRAFT", "id": str(d.id), "mode": d.mode,
                        "documentVersionIds": [str(x) for x in d.document_version_ids]}
            if a.kind in (ent.APPROVAL_CLI_EXECUTE, ent.APPROVAL_PROJECT_RUN):
                r = await self.projects.get_run(user_id, UUID(int=0), a.target_id)
                return {"type": "CLI_RUN", "id": str(r.id), "provider": r.provider,
                        "workingDirectory": r.working_directory, "executable": r.executable,
                        "arguments": r.arguments, "prompt": r.prompt}
        except NotFoundError:
            return {}
        except Exception as err:
            raise internal() from err
        return {}

    async def create(self, user_id: UUID, kind: str,
                     application_id: UUID | None,
                     target_id: UUID, target_revision: int | None) -> ent.Approval:
        if not ent.valid_approval_kind(kind):
            raise validation_field("kind", "unsupported kind")
        if application_id is not None:
            try:
                await self.applications.get(user_id, application_id)
            except NotFoundError:
                raise not_found() from None
            except Exception as err:
                raise internal() from err
        h = await self._hash_target(user_id, kind, application_id, target_id)
        now = utcnow()
        a = ent.Approval(
            id=uuid4(), user_id=user_id, revision=1, kind=kind,
            application_id=application_id, target_id=target_id,
            target_revision=target_revision, payload_hash=h,
            status=ent.APPROVAL_PENDING, expires_at=now + ent.DEFAULT_APPROVAL_TTL,
            created_at=now, updated_at=now)
        try:
            await self.approvals.create(a)
        except Exception as err:
            raise internal() from err
        return a

    async def _hash_target(self, user_id: UUID, kind: str,
                           application_id: UUID | None,
                           target_id: UUID) -> str:
        nil = UUID(int=0)
        try:
            if kind == ent.APPROVAL_EVIDENCE_USE:
                e = await self.evidence.get(user_id, target_id)
                if e.archived:
                    raise invalid_transition(
                        "cannot approve archived evidence for new use")
                return hash_json({"kind": kind, "evidenceId": e.id,
                                  "contentHash": e.provenance.content_hash})
            if kind == ent.APPROVAL_DOCUMENT_FINALIZE:
                v = await self.documents.get_version(user_id, nil, target_id)
                if v.application_id != application_id:
                    raise not_found()
                return hash_json({"kind": kind, "versionId": v.id,
                                  "content": v.content, "blocks": v.blocks})
            if kind == ent.APPROVAL_APPLICATION_SUBMIT:
                d = await self.submissions.get_draft(user_id, target_id)
                if d.application_id != application_id:
                    raise not_found()
                return d.payload_hash
            if kind == ent.APPROVAL_CLI_EXECUTE:
                r = await self.projects.get_run(user_id, nil, target_id)
                if r.application_id != application_id:
                    raise not_found()
                return r.payload_hash
            if kind == ent.APPROVAL_PROJECT_RUN:
                r = await self.projects.get_run(user_id, nil, target_id)
                if application_id is not None and r.application_id != application_id:
                    raise not_found()
                return r.payload_hash
        except NotFoundError:
            raise not_found() from None
        except DomainError:
            raise
        except Exception as err:
            raise internal() from err
        raise validation_field("kind", "unsupported kind")

    async def decide(self, user_id: UUID, id_: UUID, expected: int,
                     decision: str) -> ent.Approval:
        if decision not in (ent.APPROVAL_APPROVED, ent.APPROVAL_DENIED):
            raise validation_field("decision", "must be APPROVED or DENIED")
        out = None

        async def work() -> None:
            nonlocal out
            try:
                a = await self.approvals.get(user_id, id_)
            except NotFoundError:
                raise not_found() from None
            # Chat cards (TOOL_ACTION, DOCUMENT_EDIT, ...) are decided through core's
            # conversation approval route, which also enqueues the resume job.
            if not ent.valid_approval_kind(a.kind):
                raise not_found()
            if a.revision != expected:
                raise revision_conflict(a.revision)
            now = utcnow()
            if a.status == ent.APPROVAL_PENDING and a.expired(now):
                a.status = ent.APPROVAL_EXPIRED
                a.updated_at = now
                try:
                    await self.approvals.update(a, expected)
                except Exception as err:
                    raise map_revision_err(err) from err
                a.revision = expected + 1
                return
            if a.status != ent.APPROVAL_PENDING:
                raise invalid_transition("approval already decided")
            a.status = decision
            a.decided_at = now
            a.updated_at = now
            try:
                await self.approvals.update(a, expected)
            except Exception as err:
                raise map_revision_err(err) from err
            a.revision = expected + 1
            out = a

        await self.db.run(work)
        if out is None:
            raise invalid_transition("approval expired")
        return out

    async def consume(self, user_id: UUID, approval_id: UUID, kind: str,
                      application_id: UUID | None, target_id: UUID,
                      expected_hash: str) -> ent.Approval:
        try:
            a = await self.approvals.get(user_id, approval_id)
        except NotFoundError:
            raise approval_required("approval not found") from None
        except Exception as err:
            raise internal() from err
        if (a.kind != kind or a.application_id != application_id
                or a.target_id != target_id):
            raise approval_required("approval does not cover this target")
        if a.expired(utcnow()):
            raise approval_required("approval expired")
        if a.status != ent.APPROVAL_APPROVED:
            raise approval_required("approval is not approved")
        if expected_hash and a.payload_hash != expected_hash:
            raise approval_stale("approved content has changed")
        if ent.one_shot_approval(kind):
            now = utcnow()
            a.status = ent.APPROVAL_CONSUMED
            a.consumed_at = now
            a.updated_at = now
            try:
                await self.approvals.update(a, a.revision)
            except Exception as err:
                raise map_revision_err(err) from err
            a.revision += 1
            log_event(
                APPROVAL_CONSUMED,
                approval_id=str(approval_id),
                user_id=str(user_id),
                decision=ent.APPROVAL_CONSUMED,
                kind=kind,
            )
        return a

    async def denied_evidence(self, user_id: UUID, application_id: UUID) -> set[UUID]:
        """Evidence the user explicitly refused for this application."""
        # shortcut: reads the newest 100 DENIED approvals, page through them if users deny more.
        try:
            page = await self.approvals.list(
                user_id, application_id, ent.APPROVAL_DENIED, PageRequest(limit=100))
        except Exception as err:
            raise internal() from err
        return {a.target_id for a in page.items if a.kind == ent.APPROVAL_EVIDENCE_USE}

    async def require_evidence_use(self, user_id: UUID,
                                   application_id: UUID | None,
                                   evidence_id: UUID) -> None:
        try:
            a = await self.approvals.find_active(
                user_id, ent.APPROVAL_EVIDENCE_USE, application_id, evidence_id, utcnow())
        except NotFoundError:
            raise approval_required(
                "EVIDENCE_USE approval required for evidence " + str(evidence_id)) from None
        except Exception as err:
            raise internal() from err
        if a.status != ent.APPROVAL_APPROVED:
            raise approval_required(
                "EVIDENCE_USE approval required for evidence " + str(evidence_id))
