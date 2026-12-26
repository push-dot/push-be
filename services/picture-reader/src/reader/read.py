"""A picture to lines of text. Nothing is kept or written."""
from __future__ import annotations

import io
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageFilter, ImageOps
from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

MAX_PIXELS = 40_000_000
MAX_SIDE = 2400
# The second read of small letters may go past MAX_SIDE; this holds its memory.
MAX_DOUBLE_SIDE = 3600
_FORMATS = ("JPEG", "PNG", "WEBP")
_PARAMS = {
    "EngineConfig.onnxruntime.intra_op_num_threads": 2,
    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    "EngineConfig.onnxruntime.enable_cpu_mem_arena": False,
    "Rec.lang_type": LangRec.KOREAN,
    "Rec.ocr_version": OCRVersion.PPOCRV5,
    "Rec.model_type": ModelType.MOBILE,
    "Global.text_score": 0.0,
    "Global.max_side_len": MAX_DOUBLE_SIDE,
    "Global.log_level": "critical",
    # One line at a time: a batch costs memory for its widest line.
    "Rec.rec_batch_num": 1,
    "Cls.cls_batch_num": 1,
}
BOX_THRESH = 0.5
# Lower than for reading: what only might be a line of text, in a picture too soft to trust.
FAINT_BOX_THRESH = 0.3
# Smallest side the detector works on; it enlarges anything lower.
DETECTOR_SIDE = 736
# A picture more than this many times longer than it is high gets room added.
LONGEST = 3
# Shrunk by, and the unsharp mask (radius, percent, times). Each finds blurred text that the others miss.
_SHARPENED = ((1, 3, 400, 2), (1, 8, 500, 1), (1, 12, 300, 2), (2, 3, 400, 2))
# Letters and digits in one line that make it writing. Shapes and gradients give one or two.
WRITING = 3
Image.MAX_IMAGE_PIXELS = MAX_PIXELS


class Refused(Exception):
    def __init__(self, why: str) -> None:
        super().__init__(why)
        self.why = why


@dataclass(frozen=True)
class Line:
    text: str
    score: float
    box: tuple[float, ...]

    @property
    def height(self) -> float:
        x1, y1, x2, y2, _, _, x4, y4 = self.box
        return float(min(np.hypot(x2 - x1, y2 - y1), np.hypot(x4 - x1, y4 - y1)))


def decode(data: bytes) -> Image.Image:
    """The picture as it is shown: turned as its EXIF says, on white where it is see-through."""
    try:
        picture = Image.open(io.BytesIO(data), formats=_FORMATS)
        if picture.width * picture.height > MAX_PIXELS:
            raise Refused("TOO_LARGE")
        if getattr(picture, "n_frames", 1) > 1:
            raise Refused("UNSURE")
        shown = ImageOps.exif_transpose(picture).convert("RGBA")
    except Image.DecompressionBombError as error:
        raise Refused("TOO_LARGE") from error
    except (OSError, ValueError, SyntaxError) as error:
        raise Refused("NOT_A_PICTURE") from error
    return Image.alpha_composite(Image.new("RGBA", shown.size, "white"), shown).convert("RGB")


class Reader:
    def __init__(self) -> None:
        self._engine = RapidOCR(params=_PARAMS)

    def lines(self, picture: Image.Image) -> list[Line]:
        """Lines from top to bottom, boxes in the pixels of `picture`."""
        # The detector enlarges a low picture, and a long one then takes several times the memory. White below or
        # beside it stops that, and leaves the boxes where they are.
        least = max(picture.size) // LONGEST
        if min(picture.size) < min(least, DETECTOR_SIDE):
            room = Image.new("RGB", (max(picture.width, least), max(picture.height, least)), "white")
            room.paste(picture)
            picture = room
        found = self._engine(
            np.asarray(picture)[:, :, ::-1], use_det=True, use_cls=True, use_rec=True, box_thresh=BOX_THRESH
        )
        if found.boxes is None or found.txts is None:
            return []
        return [
            Line(text, float(score), tuple(float(v) for point in box for v in point))
            for box, text, score in zip(found.boxes, found.txts, found.scores, strict=True)
            # The model reads marks into the outlines of shapes; without a letter or digit there is nothing.
            if any(char.isalnum() for char in text)
        ]

    def shows_writing(self, picture: Image.Image) -> bool:
        """Whether something can be made out in a soft picture: the model reads sharpened copies of it."""
        for shrink, radius, percent, times in _SHARPENED:
            small = picture.resize((max(1, picture.width // shrink), max(1, picture.height // shrink)), Image.Resampling.BOX)
            small = ImageOps.autocontrast(small)
            for _ in range(times):
                small = small.filter(ImageFilter.UnsharpMask(radius=radius, percent=percent, threshold=0))
            # On a canvas as large as the detector wants: enlarging a small picture would enlarge its blur.
            fill = tuple(int(value) for value in np.median(np.asarray(small).reshape(-1, 3), axis=0))
            canvas = Image.new("RGB", (max(DETECTOR_SIDE, small.width), max(DETECTOR_SIDE, small.height)), fill)
            canvas.paste(small, ((canvas.width - small.width) // 2, (canvas.height - small.height) // 2))
            found = self._engine(
                np.asarray(canvas)[:, :, ::-1], use_det=True, use_cls=True, use_rec=True, box_thresh=FAINT_BOX_THRESH
            )
            if any(sum(char.isalnum() for char in text) >= WRITING for text in found.txts or ()):
                return True
        return False
