"""Asks the picture reader (services/picture-reader) what text pictures hold.

Anything but a whole, well formed answer is "not checked" (None), never "clean".
On from 00:00 KST of PICTURE_READER_FROM. Empty or not a date stays off.
"""
from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Final

import httpx

from app.domain.sensitive_numbers import SENSITIVE_KINDS
from app.framework.tls import open_client
from app.ingest.picture_from import KST, on

logger = logging.getLogger(__name__)

_CONNECT_S: Final = 2.0
_WHOLE_S: Final = 60.0
# The reader takes no more in one request.
MAX_PICTURES: Final = 20


@dataclass(frozen=True)
class PictureRead:
    """One picture. Not `ok`: the reader could not be sure, `why` says why. `boxes` are the lines with something hidden."""

    ok: bool
    why: str = ""
    text: str = ""
    kinds: tuple[str, ...] = ()
    boxes: tuple[tuple[int, ...], ...] = ()

    @property
    def holds_number(self) -> bool:
        # The reader also hides a long run of digits that it can give no kind.
        return bool(self.kinds or self.boxes)


def picture_reader_on() -> bool:
    return on(os.environ.get("PICTURE_READER_FROM"), datetime.now(KST))


def _read_of(answer: Any) -> PictureRead | None:
    if not isinstance(answer, dict):
        return None
    if answer.get("ok") is False and isinstance(answer.get("why"), str):
        return PictureRead(False, why=answer["why"])
    text, kinds, boxes = answer.get("text"), answer.get("maskedKinds"), answer.get("boxes")
    if answer.get("ok") is not True or not isinstance(text, str) or not isinstance(kinds, list) or not isinstance(boxes, list):
        return None
    if not all(kind in SENSITIVE_KINDS for kind in kinds):
        return None
    if not all(isinstance(box, list) and len(box) == 8 and all(type(value) is int for value in box) for box in boxes):
        return None
    return PictureRead(True, text=text, kinds=tuple(kinds), boxes=tuple(tuple(box) for box in boxes))


async def read_pictures(pictures: list[bytes], transport: httpx.AsyncBaseTransport | None = None) -> list[PictureRead] | None:
    """One answer per picture, in order, or None when they were not checked."""
    url = os.environ.get("PICTURE_READER_URL", "").strip().rstrip("/")
    secret = os.environ.get("READER_SHARED_SECRET", "")
    if not url or not secret or not 0 < len(pictures) <= MAX_PICTURES:
        return None
    files = [("picture", (str(index), data, "application/octet-stream")) for index, data in enumerate(pictures)]
    try:
        timeout = httpx.Timeout(_WHOLE_S, connect=_CONNECT_S)
        async with open_client(transport, timeout) as client:
            response = await asyncio.wait_for(
                client.post(url + "/read", files=files, headers={"x-reader-secret": secret}), _WHOLE_S)
        answers = response.json()["pictures"] if response.status_code == 200 else None
    except (httpx.HTTPError, TimeoutError, ValueError, KeyError, TypeError) as error:
        logger.warning("picture reader gave no answer: %s", type(error).__name__)
        return None
    found = [_read_of(answer) for answer in answers] if isinstance(answers, list) else []
    reads = [read for read in found if read is not None]
    if len(reads) != len(pictures) or len(found) != len(pictures):
        logger.warning("picture reader did not check the pictures: status %s", response.status_code)
        return None
    return reads
