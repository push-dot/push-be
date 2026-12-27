"""One picture to an answer. The server process does not import this: it would load the model."""
from __future__ import annotations

from typing import Any

from reader.app import MAX_BYTES
from reader.bands import bands, read_again, read_lines
from reader.mask import mask_picture
from reader.read import MAX_DOUBLE_SIDE, MAX_SIDE, Reader, Refused, decode
from reader.sure import judge


def read_picture(reader: Reader, data: bytes) -> dict[str, Any]:
    if len(data) > MAX_BYTES:
        raise Refused("TOO_LARGE")
    picture = decode(data)
    shown = picture.copy()
    shown.thumbnail((MAX_SIDE, MAX_SIDE))
    width = picture.width
    # The full picture is not held while the model reads.
    del picture
    lines = judge(
        shown,
        read_lines(reader, shown),
        lambda small: read_again(reader, shown, small, MAX_DOUBLE_SIDE),
        lambda: any(reader.shows_writing(band) for band in bands(shown)),
    )
    masked, kinds = mask_picture([line.text for line in lines])
    back = width / shown.width
    boxes = [
        [round(value * back) for value in line.box]
        for line, hidden in zip(lines, masked, strict=True)
        if hidden != line.text
    ]
    return {"ok": True, "text": "\n".join(masked), "maskedKinds": kinds, "boxes": boxes}
