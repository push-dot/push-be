"""A large picture is read in bands, so that the memory of the model does not grow with the page."""
from __future__ import annotations

from collections.abc import Iterator

import cv2
import numpy as np
from PIL import Image
from reader.read import Line, Reader, Refused

BAND = 1200
# A band of a wide picture is lower, to hold no more pixels than this.
BAND_PIXELS = 2_000_000
MIN_OVERLAP = 160
# A box this close to a cut may hold only part of its line.
CUT_MARGIN = 3
# Height of the region around small letters that is read again at double size.
AGAIN = 368


def _size(picture: Image.Image, axis: int) -> int:
    return min(BAND, BAND_PIXELS // picture.size[1 - axis])


def _cut(picture: Image.Image, axis: int, start: int, end: int) -> Image.Image:
    return picture.crop((0, start, picture.width, end) if axis else (start, 0, end, picture.height))


def _moved(line: Line, x: float, y: float, scale: float = 1.0) -> Line:
    box = tuple(value / scale + (y if index % 2 else x) for index, value in enumerate(line.box))
    return Line(line.text, line.score, box)


def shared(one: Line, other: Line) -> float:
    """The part of the smaller box that the other covers."""
    a, b = (np.array(line.box, np.float32).reshape(4, 2) for line in (one, other))
    smaller = min(cv2.contourArea(a), cv2.contourArea(b))
    return cv2.intersectConvexConvex(a, b)[0] / smaller if smaller else 0.0


def bands(picture: Image.Image, axis: int = 1) -> Iterator[Image.Image]:
    """Plain bands with the smallest overlap, for looking and not for reading."""
    length, size = picture.size[axis], _size(picture, axis)
    for start in range(0, max(1, length - MIN_OVERLAP), size - MIN_OVERLAP):
        # The last band is as large as the others: a low one is enlarged by the detector.
        start = max(0, min(start, length - size))
        yield _cut(picture, axis, start, start + min(size, length))


def _read_along(reader: Reader, picture: Image.Image, axis: int) -> list[Line] | None:
    """None when a line is whole in no band."""
    length, size = picture.size[axis], _size(picture, axis)
    whole: list[Line] = []
    cut: list[Line] = []
    start = tallest = 0
    before: list[Line] = []
    while True:
        end = min(length, start + size)
        found = []
        for line in reader.lines(_cut(picture, axis, start, end)):
            along = line.box[axis::2]
            at_cut = (start > 0 and min(along) <= CUT_MARGIN) or (end < length and max(along) >= end - start - CUT_MARGIN)
            moved = _moved(line, 0 if axis else start, start if axis else 0)
            if at_cut:
                cut.append(moved)
            else:
                tallest = max(tallest, round(line.height))
                if all(shared(moved, other) < 0.6 for other in before):
                    found.append(moved)
        whole += found
        before = whole[-len(found) - len(before) :] if found or before else []
        if end == length:
            break
        start = min(length - size, end - min(size // 2, max(MIN_OVERLAP, 3 * tallest)))
    if any(all(shared(part, line) < 0.5 for line in whole) for part in cut):
        return None
    return sorted(whole, key=lambda line: (min(line.box[1::2]), min(line.box[0::2])))


def read_lines(reader: Reader, picture: Image.Image) -> list[Line]:
    """`reader.lines` of a picture of any size: cut across first, and lengthwise for text that runs downwards."""
    for axis in (1, 0):
        if picture.size[axis] <= _size(picture, axis):
            return reader.lines(picture)
        lines = _read_along(reader, picture, axis)
        if lines is not None:
            return lines
    raise Refused("UNSURE")


def read_again(reader: Reader, picture: Image.Image, small: list[Line], side: int) -> tuple[list[Line], float]:
    """What is around the small lines, read at double size; boxes in the pixels of `picture`, and the scale used."""
    regions: list[list[int]] = []
    for line in sorted(small, key=lambda line: min(line.box[1::2])):
        xs, ys = line.box[0::2], line.box[1::2]
        middle, half = (min(ys) + max(ys)) / 2, max(AGAIN / 2, max(ys) - min(ys))
        left, right = max(0, int(min(xs) - AGAIN / 2)), min(picture.width, int(max(xs) + AGAIN / 2))
        top, bottom = max(0, int(middle - half)), min(picture.height, int(middle + half) + 1)
        last = regions[-1] if regions else None
        if last and top < last[3] and bottom - last[1] <= AGAIN * 1.5:
            last[:] = min(left, last[0]), last[1], max(right, last[2]), max(bottom, last[3])
        else:
            regions.append([left, top, right, bottom])
    scale = min([2.0, *(side / (right - left) for left, _, right, _ in regions)])
    found: list[Line] = []
    for left, top, right, bottom in regions:
        part = picture.crop((left, top, right, bottom))
        part = part.resize((round(part.width * scale), round(part.height * scale)), Image.Resampling.BICUBIC)
        new = [_moved(line, left, top, scale) for line in reader.lines(part)]
        found += [line for line in new if all(shared(line, other) < 0.6 for other in found)]
    return found, scale
