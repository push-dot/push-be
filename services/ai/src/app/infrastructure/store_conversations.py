from __future__ import annotations
from datetime import datetime
from typing import Optional
from uuid import UUID

from app.domain.entities import Conversation, Message
from app.domain.pagination import Cursor, Page, new_page
from app.jsonutil import dump
from app.infrastructure.store_common import Conds, Store, list_page, to_model

_CONV_COLS = ("id, user_id, revision, application_id, title, pinned, archived, "
              "created_at, updated_at, company_id")
_MSG_COLS = ("id, user_id, conversation_id, role, text, attachments, operation_id, created_at")


def _msg(row) -> Message:
    m = dict(row)
    m["attachments"] = m.get("attachments") or []
    return Message(**m)


def _markdown_face(attachment: dict) -> bool:
    labels = (
        attachment.get("title"),
        attachment.get("name"),
        attachment.get("fileName"),
        attachment.get("file_name"),
    )
    if any(isinstance(label, str) and label.lower().endswith(".md") for label in labels):
        return True
    mime = attachment.get("mime") or attachment.get("mimeType") or attachment.get("mime_type") or ""
    return isinstance(mime, str) and mime.lower() == "text/markdown"


def _artifact_item(attachment):
    if not isinstance(attachment, dict):
        return None
    if _markdown_face(attachment):
        return None
    document_id = attachment.get("documentId") or attachment.get("document_id")
    if attachment.get("type") != "DOCUMENT_VERSION" and not document_id:
        return None
    return {
        "type": attachment.get("type"),
        "id": attachment.get("id"),
        "title": attachment.get("title") or "",
    }


class ConversationStore(Store):
    async def create(self, c: Conversation) -> None:
        await self.q().execute(
            f"INSERT INTO conversations ({_CONV_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
            c.id, c.user_id, c.revision, c.application_id, c.title, c.pinned, c.archived,
            c.created_at, c.updated_at, c.company_id)

    async def get(self, user_id: UUID, id_: UUID) -> Conversation:
        return to_model(Conversation, await self.one(
            # A company conversation is reached only by current members, its author included.
            f"SELECT {_CONV_COLS} FROM conversations WHERE id = $1 AND ("
            "(company_id IS NULL AND user_id = $2) OR (company_id IS NOT NULL AND EXISTS ("
            "SELECT 1 FROM company_members m WHERE m.user_id = $2 "
            "AND m.company_id = conversations.company_id)))",
            id_, user_id))

    async def list(self, user_id: UUID, application_id: Optional[UUID], page) -> Page:
        c = Conds()
        c.add("user_id = {}", user_id)
        c.add("archived = {}", False)
        if application_id:
            c.add("application_id = {}", application_id)
        c.cursor(page)
        sql, args = c.query(_CONV_COLS, "conversations", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        return list_page(rows, page, Conversation, lambda c: Cursor(c.created_at, c.id))

    async def company_plan(self, company_id: UUID) -> str | None:
        row = await self.one("SELECT plan FROM companies WHERE id = $1", company_id)
        plan = row["plan"]
        if plan is None or str(plan).strip() == "":
            return None
        return str(plan)

    async def update(self, c: Conversation, expected: int) -> None:
        await self.guard_update(
            "conversations", c.id, c.user_id,
            "UPDATE conversations SET revision = revision + 1, application_id = $3, "
            "title = $4, pinned = $5, archived = $6, updated_at = $7 "
            "WHERE id = $1 AND user_id = $2 AND revision = $8",
            c.id, c.user_id, c.application_id, c.title, c.pinned, c.archived,
            c.updated_at, expected)

    async def create_message(self, m: Message) -> None:
        await self.q().execute(
            f"INSERT INTO messages ({_MSG_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) "
            "ON CONFLICT (id) DO NOTHING",
            m.id, m.user_id, m.conversation_id, m.role, m.text, dump(m.attachments),
            m.operation_id, m.created_at)

    async def message_exists(self, message_id: UUID) -> bool:
        return await self.q().fetchval(
            "SELECT 1 FROM messages WHERE id = $1", message_id) is not None

    async def upsert_user_message(self, m: Message) -> None:
        """Insert the user message, or fill in the row written at enqueue.

        ``created_at`` stays at the enqueue time so the list order does not
        jump when the assistant reply is stored. ``attachments`` stays too:
        core stores them at enqueue, and the turn that ends here does not know them.
        """
        await self.q().execute(
            f"INSERT INTO messages ({_MSG_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) "
            "ON CONFLICT (id) DO UPDATE SET "
            "operation_id = EXCLUDED.operation_id, text = EXCLUDED.text",
            m.id, m.user_id, m.conversation_id, m.role, m.text, dump(m.attachments),
            m.operation_id, m.created_at)

    async def delete_unlinked_user_message(self, message_id: UUID) -> None:
        """Drop a USER row that never became part of a finished operation."""
        await self.q().execute(
            "DELETE FROM messages WHERE id = $1 AND role = 'USER' "
            "AND operation_id IS NULL",
            message_id)

    async def list_messages(self, user_id: UUID, conversation_id: UUID, page) -> Page:
        c = Conds()
        c.add("conversation_id = {}", conversation_id)
        c.add(
            "((user_id = {} AND EXISTS (SELECT 1 FROM conversations pv "
            "WHERE pv.id = {} AND pv.company_id IS NULL)) "
            "OR EXISTS (SELECT 1 FROM conversations cv "
            "JOIN company_members m ON m.company_id = cv.company_id "
            "AND m.user_id = {} WHERE cv.id = {} AND cv.company_id IS NOT NULL))",
            user_id, conversation_id, user_id, conversation_id)
        c.cursor(page)
        sql, args = c.query(_MSG_COLS, "messages", page.effective_limit())
        rows = await self.q().fetch(sql, *args)
        return new_page([_msg(r) for r in rows], page.effective_limit(),
                        lambda m: Cursor(m.created_at, m.id))

    async def evidence_ids_in(self, user_id: UUID, conversation_id: UUID) -> list[UUID]:
        rows = await self.q().fetch(
            "SELECT DISTINCT (a->>'id')::uuid AS eid FROM messages, "
            "jsonb_array_elements(attachments) a "
            "WHERE user_id = $1 AND conversation_id = $2 AND a->>'type' = 'EVIDENCE'",
            user_id, conversation_id)
        return [r["eid"] for r in rows]

    async def evidence_refs_elsewhere(self, user_id: UUID, conversation_id: UUID,
                                      evidence_id: UUID) -> int:
        return await self.q().fetchval(
            "SELECT count(*) FROM messages, jsonb_array_elements(attachments) a "
            "WHERE user_id = $1 AND conversation_id <> $2 "
            "AND a->>'type' = 'EVIDENCE' AND a->>'id' = $3",
            user_id, conversation_id, str(evidence_id))

    async def put_share(self, conversation_id: UUID, token_hash: str,
                        shared_at: datetime, expires_at: datetime) -> None:
        await self.q().execute(
            "INSERT INTO conversation_shares "
            "(conversation_id, token_hash, shared_at, expires_at) "
            "VALUES ($1, $2, $3, $4) "
            "ON CONFLICT (conversation_id) DO UPDATE SET "
            "token_hash = EXCLUDED.token_hash, shared_at = EXCLUDED.shared_at, "
            "expires_at = EXCLUDED.expires_at",
            conversation_id, token_hash, shared_at, expires_at)

    async def delete_share(self, conversation_id: UUID) -> None:
        await self.q().execute(
            "DELETE FROM conversation_shares WHERE conversation_id = $1",
            conversation_id)

    async def share_by_hash(self, token_hash: str, now: datetime):
        return await self.q().fetchrow(
            "SELECT s.conversation_id, s.shared_at, c.title "
            "FROM conversation_shares s "
            "JOIN conversations c ON c.id = s.conversation_id "
            "WHERE s.token_hash = $1 AND s.expires_at > $2 "
            # Only the author shares; a company thread's link dies when they leave the company.
            "AND (c.company_id IS NULL OR EXISTS (SELECT 1 FROM company_members m "
            "WHERE m.company_id = c.company_id AND m.user_id = c.user_id))",
            token_hash, now)

    async def list_share_messages(self, conversation_id: UUID, shared_at: datetime):
        return await self.q().fetch(
            "SELECT role, text, created_at, id FROM ("
            "SELECT role, text, created_at, id FROM messages "
            "WHERE conversation_id = $1 AND created_at <= $2 "
            "ORDER BY created_at DESC, id DESC LIMIT 500"
            ") recent ORDER BY created_at ASC, id ASC",
            conversation_id, shared_at)

    async def list_artifacts(self, conversation_id: UUID) -> list[dict]:
        rows = await self.q().fetch(
            "SELECT id, attachments FROM messages "
            "WHERE conversation_id = $1 "
            "ORDER BY created_at ASC, id ASC",
            conversation_id)
        items = []
        for row in rows:
            raw = row.get("attachments") or []
            if not isinstance(raw, list):
                continue
            for attachment in raw:
                item = _artifact_item(attachment)
                if item is not None:
                    items.append(item)
        return items
