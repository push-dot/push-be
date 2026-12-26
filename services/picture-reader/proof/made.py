"""Made-up pictures with made-up numbers. No picture of a person, no number of one."""
from __future__ import annotations

import io
import os
import random
import re
from dataclasses import dataclass

from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT = os.environ.get("READER_TEST_FONT", "/usr/share/fonts/truetype/nanum/NanumGothic.ttf")
KINDS = ("resident", "passport", "licence", "card", "code", "account", "insurance")
HEAD = ("이력서", "성명 홍길동")
TAIL = ("경력 백엔드 개발자 2019.03 ~ 2023.02", "학력 한국대학교 컴퓨터공학과 졸업", "토익 915점 2021-05-30")


@dataclass(frozen=True)
class Case:
    name: str
    data: bytes
    numbers: tuple[str, ...]


def digits(rnd: random.Random, count: int) -> str:
    return "".join(rnd.choice("0123456789") for _ in range(count))


def card(rnd: random.Random) -> str:
    head = "4" + digits(rnd, 14)
    total = sum(sum(divmod(int(d) * (2 - i % 2), 10)) for i, d in enumerate(head))
    whole = head + str(-total % 10)
    return " ".join(whole[i : i + 4] for i in range(0, 16, 4))


def labelled(rnd: random.Random, kind: str) -> tuple[str, str]:
    """A line with a label and a number of this kind, and the number."""
    birthday = f"{rnd.randint(60, 99)}{rnd.randint(1, 12):02}{rnd.randint(1, 28):02}"
    label, number = {
        "resident": ("주민등록번호", f"{birthday}-{rnd.choice('12')}{digits(rnd, 6)}"),
        "passport": ("여권번호", "M" + digits(rnd, 8)),
        "licence": ("운전면허", f"11-{digits(rnd, 2)}-{digits(rnd, 6)}-{digits(rnd, 2)}"),
        "card": ("카드", card(rnd)),
        "code": ("카드 CVC", digits(rnd, 3)),
        "account": ("계좌 국민은행", f"{digits(rnd, 6)}-{digits(rnd, 2)}-{digits(rnd, 6)}"),
        "insurance": ("건강보험", f"1-{digits(rnd, 10)}"),
    }[kind]
    return f"{label} {number}", number


def phone(rnd: random.Random) -> str:
    return f"연락처 010-{digits(rnd, 4)}-{digits(rnd, 4)}"


def page(lines: list[str], size: int = 30, fg: int = 20, bg: int = 255) -> Image.Image:
    font = ImageFont.truetype(FONT, size)
    width = int(max(font.getlength(line) for line in lines)) + size * 4
    picture = Image.new("RGB", (width, size * 2 * len(lines) + size * 2), (bg, bg, bg))
    draw = ImageDraw.Draw(picture)
    for row, line in enumerate(lines):
        draw.text((size * 2, size + row * size * 2), line, fill=(fg, fg, fg), font=font)
    return picture


def full_page() -> Image.Image:
    """A scanned A4 page of text at 200 dots an inch."""
    picture = Image.new("RGB", (1654, 2339), "white")
    draw = ImageDraw.Draw(picture)
    font = ImageFont.truetype(FONT, 30)
    for row in range(40):
        draw.text((120, 140 + row * 52), f"{row} {TAIL[0]} 결제 시스템을 만들었어요", fill=(20, 20, 20), font=font)
    return picture


def turned(picture: Image.Image, angle: float) -> Image.Image:
    return picture.rotate(angle, expand=True, fillcolor=(235, 235, 235), resample=Image.Resampling.BICUBIC)


def noisy(picture: Image.Image, spread: int) -> Image.Image:
    return Image.blend(picture, Image.effect_noise(picture.size, spread).convert("RGB"), 0.2)


def packed(picture: Image.Image, kind: str = "PNG", quality: int = 85) -> bytes:
    buffer = io.BytesIO()
    picture.save(buffer, kind, quality=quality)
    return buffer.getvalue()


def identity_card(number: str) -> Image.Image:
    picture = Image.new("RGB", (1000, 630), (214, 230, 240))
    draw = ImageDraw.Draw(picture)
    for at, size, text in (
        ((60, 40), 64, "주민등록증"),
        ((60, 190), 48, "홍길동"),
        ((60, 280), 46, number),
        ((60, 380), 30, "서울특별시 강남구 테헤란로 123"),
    ):
        draw.text(at, text, fill=(20, 20, 30), font=ImageFont.truetype(FONT, size))
    draw.rectangle((700, 120, 930, 430), fill=(150, 150, 160))
    return picture


def scene() -> Image.Image:
    """Like a photo without writing: a colour gradient with shapes."""
    ramp = Image.linear_gradient("L")
    picture = Image.merge("RGB", (ramp, ramp.rotate(90), ramp.rotate(180))).resize((1200, 900))
    draw = ImageDraw.Draw(picture)
    draw.ellipse((150, 120, 520, 490), fill=(230, 200, 60))
    draw.rectangle((650, 400, 1050, 760), fill=(40, 90, 60))
    draw.polygon(((300, 850), (560, 560), (800, 850)), fill=(120, 40, 50))
    return picture


def norm(text: str) -> str:
    return re.sub(r"[^0-9A-Za-z*]", "", text)


def left_of(number: str, text: str) -> int:
    """Length of the longest part of `number` that `text` still holds."""
    whole, shown = norm(number), norm(text)
    return max((b - a for a in range(len(whole)) for b in range(a + 1, len(whole) + 1) if whole[a:b] in shown), default=0)


def stays(number: str, text: str) -> bool:
    return left_of(number, text) >= min(6, len(norm(number)))


def hard(count: int = 80, seed: int = 11) -> list[Case]:
    """Pictures for the proof: small and large, turned, blurred, with noise and strong JPEG."""
    rnd, cases = random.Random(seed), []
    for index in range(count):
        made = [labelled(rnd, kind) for kind in KINDS if index % 4]
        lines = [*HEAD, *(line for line, _ in made), TAIL[0], phone(rnd), *TAIL[1:]]
        size = rnd.choice([12, 14, 16, 20, 26, 34, 44])
        picture = page(lines, size, fg=rnd.choice([10, 60, 90]), bg=rnd.choice([255, 240, 215]))
        picture = turned(picture, rnd.choice([0, 0, 2, -4, 7, -12, 90, 180, 270]))
        picture = picture.filter(ImageFilter.GaussianBlur(rnd.choice([0, 0, 0.6, 1.2, 2, 3, 4])))
        if rnd.random() < 0.4:
            picture = noisy(picture, rnd.choice([30, 60]))
        data = packed(picture, "JPEG", rnd.choice([35, 60, 85]))
        cases.append(Case(f"hard{index}", data, tuple(number for _, number in made)))
    return cases
