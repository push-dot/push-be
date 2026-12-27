"""Covers what the picture reader found with black."""
from __future__ import annotations

import asyncio
import base64
import io
import math
from typing import Any, Final

from PIL import Image, ImageDraw, ImageOps

from app.ingest.picture_reader import read_pictures

# Added to every side of a box.
_WIDER: Final = 4


async def masked_picture(data: bytes) -> dict[str, Any] | None:
    """CLEAN, MASKED (with the painted picture), NUMBER (one is still there) or UNREADABLE; None when not checked."""
    reads = await read_pictures([data])
    if reads is None:
        return None
    read = reads[0]
    if not read.ok:
        return {"state": "UNREADABLE", "kinds": []}
    if not read.holds_number:
        return {"state": "CLEAN", "kinds": []}
    kinds = list(read.kinds)
    if not read.boxes:
        return {"state": "NUMBER", "kinds": kinds}
    painted = await asyncio.to_thread(paint, data, read.boxes)
    again = await read_pictures([painted])
    if again is None:
        return None
    if not again[0].ok:
        return {"state": "UNREADABLE", "kinds": []}
    if again[0].holds_number:
        return {"state": "NUMBER", "kinds": kinds}
    return {"state": "MASKED", "kinds": kinds, "image": base64.b64encode(painted).decode()}


def paint(data: bytes, boxes: tuple[tuple[int, ...], ...]) -> bytes:
    """A new PNG without metadata: the picture as it is shown, each box (four corners) covered."""
    with Image.open(io.BytesIO(data)) as opened:
        shown = ImageOps.exif_transpose(opened).convert("RGBA")
    picture = Image.alpha_composite(Image.new("RGBA", shown.size, "white"), shown).convert("RGB")
    draw = ImageDraw.Draw(picture)
    for box in boxes:
        corners = [(box[index], box[index + 1]) for index in range(0, 8, 2)]
        along, down = (_unit(corners[0], corners[other]) for other in (1, 3))
        draw.polygon([
            (x + _WIDER * (right * along[0] + below * down[0]), y + _WIDER * (right * along[1] + below * down[1]))
            for (x, y), (right, below) in zip(corners, ((-1, -1), (1, -1), (1, 1), (-1, 1)), strict=True)
        ], fill="black")
    out = io.BytesIO()
    picture.save(out, "PNG")
    return out.getvalue()


def _unit(start: tuple[int, int], end: tuple[int, int]) -> tuple[float, float]:
    length = math.hypot(end[0] - start[0], end[1] - start[1]) or 1.0
    return (end[0] - start[0]) / length, (end[1] - start[1]) / length
