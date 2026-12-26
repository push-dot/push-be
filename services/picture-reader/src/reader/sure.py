"""Whether a read can be trusted. A picture that cannot is refused, never answered half."""
from __future__ import annotations

from collections.abc import Callable

import cv2
import numpy as np
from PIL import Image
from reader.read import Line, Refused

# A line with this many digits, or this long, may hold a number.
MIN_DIGITS = 3
LONG_LINE = 8
# Such a line read with less than this is not trusted.
MIN_SCORE = 0.80
# Such a line lower than this many pixels is read once more at double size.
MIN_HEIGHT = 13
# Variance of the Laplace filter at 1000 px width under which letters can be there and not be found.
MIN_SHARPNESS = 30.0
# Grey levels between darkest and lightest under which a picture is one colour.
FLAT_RANGE = 16
# A step this big between two neighbours is an edge.
EDGE_STEP = 40
# Letters cross a square of this side many times; the outline of a shape does so once or twice.
TILE = 32
ROW_EDGES = 4
EDGE_ROWS = 8


def _grey(picture: Image.Image) -> np.ndarray:
    grey = picture.convert("L")
    if grey.width > 1000:
        grey = grey.resize((1000, max(1, grey.height * 1000 // grey.width)))
    return np.asarray(grey)


def sharpness(grey: np.ndarray) -> float:
    return float(cv2.Laplacian(grey, cv2.CV_64F).var())


def letter_edges(grey: np.ndarray) -> bool:
    steps = np.abs(np.diff(grey.astype(np.int16), axis=1)) > EDGE_STEP
    for top in range(0, steps.shape[0], TILE // 2):
        for left in range(0, steps.shape[1], TILE // 2):
            rows = steps[top : top + TILE, left : left + TILE].sum(axis=1)
            if int((rows >= ROW_EDGES).sum()) >= EDGE_ROWS:
                return True
    return False


def _careful(lines: list[Line]) -> list[Line]:
    return [
        line for line in lines
        if sum(char.isdigit() for char in line.text) >= MIN_DIGITS or len(line.text.strip()) >= LONG_LINE
    ]


def judge(picture: Image.Image, lines: list[Line], read_double: Callable[[], list[Line]]) -> list[Line]:
    """The lines to answer with, or `Refused`."""
    grey = _grey(picture)
    if int(grey.max()) - int(grey.min()) >= FLAT_RANGE:
        if sharpness(grey) < MIN_SHARPNESS:
            raise Refused("BLURRED")
        if not lines and letter_edges(grey):
            raise Refused("NOTHING_READ")
    careful = _careful(lines)
    if any(line.height < MIN_HEIGHT for line in careful):
        lines = read_double()
        careful = _careful(lines)
        if not careful or any(line.height < MIN_HEIGHT for line in careful):
            raise Refused("UNSURE")
    if any(line.score < MIN_SCORE for line in careful):
        raise Refused("UNSURE")
    return lines
