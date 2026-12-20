from __future__ import annotations

from typing import Optional
from uuid import UUID, uuid4

from app.clock import utcnow
from app.db import NotFoundError
from app.domain import entities as ent


class FakeDB:
    async def do(self, fn):
        return await fn()

    async def run(self, fn):
        return await fn()

    def q(self):
        raise NotImplementedError


class StubApplicationStore:
    def __init__(self, app: Optional[ent.Application] = None,
                 update_err: Optional[Exception] = None):
        self.app = app
        self.update_err = update_err
        self.events = []
        self.update_calls = 0

    async def create(self, a):
        return None

    async def get(self, user_id: UUID, id_: UUID):
        if self.app is None or self.app.id != id_ or self.app.user_id != user_id:
            raise NotFoundError()
        return self.app

    async def update(self, a, expected: int):
        self.update_calls += 1
        if self.update_err is not None:
            raise self.update_err

    async def add_event(self, e):
        self.events.append(e)

    async def list_events(self, user_id, application_id, page):
        return self.events


class StubJobStore:
    def __init__(self, job=None):
        self.job = job

    async def get(self, user_id: UUID, id_: UUID):
        if self.job is None or self.job.id != id_ or self.job.user_id != user_id:
            raise NotFoundError()
        return self.job


class StubConversationStore:
    def __init__(self, conv: Optional[ent.Conversation] = None,
                 update_err: Optional[Exception] = None):
        self.conv = conv
        self.messages = []
        self.created = []
        self.update_err = update_err

    async def create(self, c):
        self.created.append(c)

    async def get(self, user_id: UUID, id_: UUID):
        if self.conv is None or self.conv.id != id_ or self.conv.user_id != user_id:
            raise NotFoundError()
        return self.conv

    async def update(self, c, expected: int):
        if self.update_err is not None:
            raise self.update_err

    async def create_message(self, m):
        self.messages.append(m)

    async def message_exists(self, message_id):
        return any(getattr(m, "id", None) == message_id for m in self.messages)

    async def upsert_user_message(self, m):
        await self.create_message(m)

    async def delete_unlinked_user_message(self, message_id):
        self.messages = [m for m in self.messages
                         if getattr(m, "id", None) != message_id]

    async def list_messages(self, user_id, conversation_id, page):
        return self.messages

    async def evidence_ids_in(self, user_id, conversation_id):
        return getattr(self, "cascade_ids", [])

    async def evidence_refs_elsewhere(self, user_id, conversation_id, evidence_id):
        return getattr(self, "elsewhere", {}).get(evidence_id, 0)


class StubDocumentStore:
    def __init__(self, doc=None, version=None):
        self.doc = doc
        self.version = version

    async def get(self, user_id: UUID, id_: UUID):
        if self.doc is None or self.doc.id != id_ or self.doc.user_id != user_id:
            raise NotFoundError()
        return self.doc

    async def get_version(self, user_id: UUID, document_id: UUID, version_id: UUID):
        if (self.version is None or self.version.id != version_id
                or (document_id != UUID(int=0)
                    and self.version.document_id != document_id)):
            raise NotFoundError()
        return self.version

    async def get_version_by_id(self, user_id: UUID, version_id: UUID):
        if (self.version is None or self.version.id != version_id
                or self.version.user_id != user_id):
            raise NotFoundError()
        return self.version

    async def update(self, d, expected: int):
        pass


class StubEvidenceStore:
    def __init__(self, items: Optional[dict] = None):
        self.items = items or {}

    async def get(self, user_id: UUID, id_: UUID):
        e = self.items.get(id_)
        if e is None or e.user_id != user_id:
            raise NotFoundError()
        return e

    async def update(self, e, expected: int):
        pass


class StubOperationStore:
    def __init__(self):
        self.created = []

    async def create(self, o):
        self.created.append(o)


class StubUserStore:
    def __init__(self, user: Optional[ent.User] = None):
        self.user = user

    async def get(self, id_: UUID) -> ent.User:
        if self.user is None:
            raise NotFoundError
        return self.user


class StubChatCompleter:
    def __init__(self, text: str = "", in_tokens: int = 0,
                 out_tokens: int = 0, err: Optional[Exception] = None,
                 tokens: Optional[list] = None):
        self.text = text
        self.in_tokens = in_tokens
        self.out_tokens = out_tokens
        self.err = err
        self.tokens = tokens if tokens is not None else [text]
        self.got = {}

    async def chat(self, api_key: str, model: str, system: str, user: str,
                   reasoning: str = "", extra_headers=None):
        if self.err is not None:
            raise self.err
        self.got = {"key": api_key, "model": model, "system": system,
                    "user": user, "reasoning": reasoning}
        return ent.AICompletion(text=self.text, input_tokens=self.in_tokens,
                                output_tokens=self.out_tokens)

    async def chat_stream(self, api_key: str, model: str, system: str,
                          user: str, usage: dict, reasoning: str = "",
                          extra_headers=None, assistant_prefix: str = ""):
        if self.err is not None:
            raise self.err
        self.got = {"key": api_key, "model": model, "system": system,
                    "user": user, "reasoning": reasoning}
        for tok in self.tokens:
            yield tok
        usage["input_tokens"] = self.in_tokens
        usage["output_tokens"] = self.out_tokens


class StubCipher:
    def __init__(self, plaintext: str = "", err: Optional[Exception] = None):
        self.plaintext = plaintext
        self.err = err

    def decrypt(self, ciphertext: bytes, nonce: bytes, user_id: UUID,
                purpose: str) -> str:
        if self.err is not None:
            raise self.err
        return self.plaintext

    def encrypt(self, plaintext: str, user_id: UUID, purpose: str):
        return b"ct:" + plaintext.encode(), b"n"


class StubChatJobStore:
    def __init__(self, events: Optional[list] = None,
                 status: str = "RUNNING"):
        self.job_id = uuid4()
        self.events = events or []
        self._status = status
        self.finished = []
        self.requeued = []

    async def emit(self, job_id: UUID, type_: str, payload: dict):
        self.events.append({"id": len(self.events) + 1, "type": type_,
                            "payload": payload})

    async def emit_many(self, job_id: UUID, batch) -> None:
        for kind, payload in batch:
            await self.emit(job_id, kind, payload)

    async def delete_events_after(self, job_id: UUID, event_id: int) -> None:
        keep = int(event_id)
        self.events = [event for event in self.events if event["id"] <= keep]

    async def max_event_id(self, job_id: UUID) -> int:
        if not self.events:
            return 0
        return self.events[-1]["id"]

    async def enqueue_started(self, user_id: UUID, conversation_id: UUID,
                              payload: dict, status_text: str = "대기 중"):
        self.payload = payload
        self.status_text = status_text
        self.events.append({
            "id": len(self.events) + 1, "type": "status",
            "payload": {"text": status_text},
        })
        return self.job_id

    async def finish(self, job_id: UUID, status: str, error=None):
        self.finished.append((status, error))
        self._status = status

    async def requeue(self, job_id: UUID, delay_s: float):
        self.requeued.append(job_id)

    async def active_for_conversation(self, user_id: UUID,
                                      conversation_id: UUID):
        return self.job_id

    async def events_since(self, job_id: UUID, after_id: int):
        return [e for e in self.events if e["id"] > after_id]

    async def status(self, job_id: UUID):
        return self._status


class StubAiUsageStore:
    def __init__(self, items: Optional[list] = None):
        self.items = items or []

    async def create(self, u):
        self.items.append(u)

    async def sum_cost_since(self, user_id: UUID, since):
        return sum(u.cost_micro_credits for u in self.items
                   if u.user_id == user_id and u.managed
                   and u.status in (ent.USAGE_SETTLED, ent.USAGE_RESERVED))

    async def lock_user(self, user_id: UUID):
        pass

    async def settle(self, id_, input_tokens, output_tokens, cost, generation=None):
        for u in self.items:
            if u.id == id_ and u.status == ent.USAGE_RESERVED:
                u.input_tokens = input_tokens
                u.output_tokens = output_tokens
                u.cost_micro_credits = cost
                u.status = ent.USAGE_SETTLED

    async def release(self, id_, generation=None):
        for u in self.items:
            if u.id == id_ and u.status == ent.USAGE_RESERVED and (
                    generation is None or getattr(u, "reservation_gen", generation) == generation):
                u.cost_micro_credits = 0
                u.status = ent.USAGE_RELEASED

    async def fail(self, id_, error_cause, provider_request_id, generation=None):
        for u in self.items:
            if u.id == id_ and u.status == ent.USAGE_RESERVED and (
                    generation is None
                    or getattr(u, "reservation_gen", generation) == generation):
                u.cost_micro_credits = 0
                u.status = ent.USAGE_FAILED
                u.error_cause = error_cause
                u.provider_request_id = provider_request_id
                return True
        return False

    async def record_failure(self, user_id, model, error_cause,
                             provider_request_id, provider="OPENAI"):
        u = ent.AiUsage(
            id=uuid4(), user_id=user_id, provider=provider, model=model,
            managed=True, input_tokens=0, output_tokens=0,
            cost_micro_credits=0, status=ent.USAGE_FAILED, created_at=utcnow(),
            error_cause=error_cause, provider_request_id=provider_request_id)
        self.items.append(u)
        return u.id

    async def attach_operations(self, op_id, usage_ids):
        n = 0
        for u in self.items:
            if (u.id in usage_ids and u.status == ent.USAGE_SETTLED
                    and u.operation_id is None):
                u.operation_id = op_id
                n += 1
        return n

    async def expire_stale(self):
        pass

    async def list(self, user_id: UUID, from_, to, page):
        from app.domain.pagination import new_page
        items = [u for u in self.items if u.user_id == user_id]
        return new_page(items, len(items) + 1, lambda u: None)
