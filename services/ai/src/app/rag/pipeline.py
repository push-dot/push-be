from __future__ import annotations

import re
from collections.abc import Callable
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

from app.rag.tenant import Tenant

if TYPE_CHECKING:
    from llama_index.core.schema import BaseNode

    from app.embedding.port import EmbeddingPort
    from app.rag.store import RagNodeStore

CHUNK_SIZE = 512
CHUNK_OVERLAP = 64
# Every chunk's vector is held in memory at once; this keeps one source well
# under the ingest worker's memory limit (~600 chunks).
MAX_INGEST_CHARS = 300_000

_TOKEN = re.compile(r"[가-힣]|[A-Za-z0-9]+|[^\sA-Za-z0-9가-힣]")


def approx_tokens(text: str) -> list[str]:
    # shortcut: one Hangul syllable or one Latin word per token, offline; swap for the bge-m3 tokenizer if chunk sizes drift
    return _TOKEN.findall(text)


def split_nodes(text: str, metadata: dict[str, Any], tokenizer: Callable[[str], list[str]] = approx_tokens) -> list[BaseNode]:
    from llama_index.core import Document
    from llama_index.core.ingestion import IngestionPipeline
    from llama_index.core.node_parser import SentenceSplitter

    pipeline = IngestionPipeline(
        transformations=[SentenceSplitter(
            chunk_size=CHUNK_SIZE, chunk_overlap=CHUNK_OVERLAP, tokenizer=tokenizer)],
        disable_cache=True,
    )
    return list(pipeline.run(documents=[Document(text=text, metadata=metadata)]))


class Ingestor:
    def __init__(self, store: RagNodeStore, embedder: EmbeddingPort, tokenizer: Callable[[str], list[str]] = approx_tokens):
        self.store = store
        self.embedder = embedder
        self.tokenizer = tokenizer

    async def ingest_text(self, tenant: Tenant, source_type: str, source_id: UUID, text: str,
                          *, document_id: UUID | None = None, plan: str | None = None) -> int:
        metadata = {
            "user_id": str(tenant.user_id) if tenant.user_id else None,
            "company_id": str(tenant.company_id) if tenant.company_id else None,
            "source_type": source_type,
            "kind": source_type,
            "source_id": str(source_id),
            "document_id": str(document_id) if document_id else None,
            "plan": plan,
        }
        text = text.strip()[:MAX_INGEST_CHARS]
        nodes = split_nodes(text, metadata, self.tokenizer) if text else []
        vectors = await self.embedder.embed([n.get_content() for n in nodes]) if nodes else []
        rows = [{
            "id": uuid4(),
            "user_id": tenant.user_id,
            "company_id": tenant.company_id,
            "source_type": source_type,
            "source_id": source_id,
            "document_id": document_id,
            "plan": plan,
            "seq": seq,
            "text": node.get_content(),
            "metadata": {**metadata, "node_id": node.node_id},
            "embedding": vector,
        } for seq, (node, vector) in enumerate(zip(nodes, vectors, strict=False))]
        await self.store.replace(source_type, source_id, self.embedder.model, rows)
        return len(rows)
