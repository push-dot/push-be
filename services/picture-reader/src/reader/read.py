"""A picture to lines of text. Nothing is kept or written."""
from __future__ import annotations

import io
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageOps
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
}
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
        found = self._engine(np.asarray(picture)[:, :, ::-1])
        if found.boxes is None or found.txts is None:
            return []
        return [
            Line(text, float(score), tuple(float(v) for point in box for v in point))
            for box, text, score in zip(found.boxes, found.txts, found.scores, strict=True)
            # The model reads marks into the outlines of shapes; without a letter or digit there is nothing.
            if any(char.isalnum() for char in text)
        ]
