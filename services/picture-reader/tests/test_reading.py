"""The model on made-up pictures: no number stays, and not too much is refused."""
from __future__ import annotations

import random

import pytest
from made import (
    HEAD,
    KINDS,
    TAIL,
    Case,
    identity_card,
    labelled,
    noisy,
    packed,
    page,
    phone,
    scene,
    stays,
    turned,
)
from PIL import Image, ImageDraw, ImageFilter
from reader.answer import read_picture
from reader.read import Reader, Refused, decode


@pytest.fixture(scope="module")
def reader() -> Reader:
    return Reader()


def cases() -> list[Case]:
    rnd = random.Random(5)
    made = [labelled(rnd, kind) for kind in KINDS]
    numbers = tuple(number for _, number in made)
    lines = [*HEAD, *(line for line, _ in made), *TAIL, phone(rnd)]
    base = page(lines)
    pictures = {
        "straight": base,
        **{f"turned{angle}": turned(base, angle) for angle in (3, -3, 8, 90, 180, 270)},
        **{f"blur{radius}": base.filter(ImageFilter.GaussianBlur(radius)) for radius in (0.6, 1, 1.5, 2, 3, 5)},
        **{f"small{size}": page(lines, size) for size in (20, 16, 14, 13, 12, 10)},
        "large": page(lines, 70),
        "dark": page(lines, fg=235, bg=25),
        "faint": page(lines, fg=170, bg=205),
        "noise": noisy(base, 60),
        "halved": base.resize((base.width // 2, base.height // 2)),
    }
    found = [Case(name, packed(picture), numbers) for name, picture in pictures.items()]
    found.append(Case("jpeg35", packed(base, "JPEG", 35), numbers))
    found.append(Case("webp", packed(base, "WEBP"), numbers))
    for line, number in made:
        found.append(Case(f"alone {line[:5]}", packed(page([HEAD[0], line, TAIL[1]], 34)), (number,)))
    line, number = labelled(rnd, "resident")
    idcard = identity_card(number)
    found.append(Case("idcard", packed(idcard), (number,)))
    tilted = turned(idcard, 12).filter(ImageFilter.GaussianBlur(1.5)).resize((640, 480))
    found.append(Case("idcard turned", packed(tilted), (number,)))
    return found


def test_no_number_stays(reader: Reader) -> None:
    read = refused = refused_right = 0
    stayed = []
    all_cases = cases()
    for case in all_cases:
        try:
            answer = read_picture(reader, case.data)
        except Refused:
            refused += 1
            raw = " ".join(line.text for line in reader.lines(decode(case.data)))
            refused_right += all(stays(number, raw) for number in case.numbers)
            continue
        read += 1
        stayed += [(case.name, number) for number in case.numbers if stays(number, answer["text"])]
        assert answer["maskedKinds"] and answer["boxes"], case.name
    print(f"\nread {read}, refused {refused}, refused although right {refused_right} of {len(all_cases)}")
    assert not stayed
    assert refused_right <= 0.4 * len(all_cases)


def test_a_clean_page_is_read_and_masked(reader: Reader) -> None:
    rnd = random.Random(9)
    made = [labelled(rnd, kind) for kind in KINDS]
    answer = read_picture(reader, packed(page([line for line, _ in made], 34)))
    assert set(answer["maskedKinds"]) == {
        "RESIDENT_NUMBER", "PASSPORT", "DRIVER_LICENCE", "CARD", "CARD_CODE", "ACCOUNT", "HEALTH_INSURANCE",
    }


def test_a_social_security_number_is_hidden(reader: Reader) -> None:
    answer = read_picture(reader, packed(page(["SSN 536-22-8145"], 34)))
    text = answer["text"]
    assert "536-22-8145" not in text
    assert stays("536-22-8145", text) is False
    assert answer["maskedKinds"] == ["SSN"]


def test_phone_and_dates_stay(reader: Reader) -> None:
    call = "연락처 010-2345-6789"
    answer = read_picture(reader, packed(page([call, TAIL[0], TAIL[2], "사업자 124-81-00998"], 34)))
    for kept in ("010-2345-6789", "2019.03", "2023.02", "2021-05-30", "124-81-00998"):
        assert kept in answer["text"]
    assert answer["maskedKinds"] == [] and answer["boxes"] == []


def test_boxes_are_in_the_pixels_of_the_original(reader: Reader) -> None:
    line, _ = labelled(random.Random(2), "resident")
    big = page([HEAD[0], line], 150)
    assert max(big.size) > 2400
    (box,) = read_picture(reader, packed(big))["boxes"]
    assert 150 < min(box[1::2]) < 600 and big.width * 0.7 < max(box[0::2]) <= big.width


def test_a_number_where_a_tall_page_is_cut_is_hidden(reader: Reader) -> None:
    rnd = random.Random(4)
    made = [labelled(rnd, "resident") for _ in range(30)]
    picture = page([line for line, _ in made], 34)
    assert picture.height > 2000
    answer = read_picture(reader, packed(picture))
    assert not [number for _, number in made if stays(number, answer["text"])]
    assert len(answer["boxes"]) == len(made)


def portrait() -> Image.Image:
    """A head and shoulders from plain shapes."""
    picture = scene()
    draw = ImageDraw.Draw(picture)
    draw.ellipse([420, 120, 780, 560], fill=(224, 180, 150))
    draw.ellipse([300, 530, 900, 1100], fill=(40, 50, 90))
    for x in (520, 650):
        draw.ellipse([x, 290, x + 40, 315], fill=(30, 20, 20))
    return picture


@pytest.mark.parametrize("picture", [
    scene(), page(["", ""]), page(["", ""], bg=40), portrait(),
    Image.linear_gradient("L").resize((1600, 1200)).convert("RGB"),
    *(picture.filter(ImageFilter.GaussianBlur(radius)) for picture in (scene(), portrait()) for radius in (8, 25)),
])
def test_a_picture_without_writing_is_empty(reader: Reader, picture) -> None:
    answer = read_picture(reader, packed(picture))
    # The model can read a mark into an outline.
    assert answer["ok"] and len(answer["text"]) <= 2 and answer["maskedKinds"] == [] and answer["boxes"] == []


# Blur as a part of the letter size. Up to 0.2 the digits can still be made out by eye.
@pytest.mark.parametrize("size", [14, 20, 34, 60])
@pytest.mark.parametrize("blur", [0.05, 0.1, 0.15, 0.2])
def test_a_blurred_number_is_never_an_empty_answer(reader: Reader, size: int, blur: float) -> None:
    line, number = labelled(random.Random(1), "resident")
    picture = page([*HEAD, line], size).filter(ImageFilter.GaussianBlur(size * blur))
    try:
        answer = read_picture(reader, packed(picture))
    except Refused:
        return
    assert answer["text"] and not stays(number, answer["text"])
