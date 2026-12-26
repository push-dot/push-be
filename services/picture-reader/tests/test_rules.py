"""The picture rule and the certainty rule on lines, without the model."""
from __future__ import annotations

import pytest
from made import packed, page, scene
from PIL import Image, ImageFilter
from reader.mask import mask_picture
from reader.read import Line, Refused, decode
from reader.sure import judge


@pytest.mark.parametrize("line", [
    "900101-123456", "4111 1111 1111 111", "no. 12l4567", "M1234567", "12O45 67", "번호 123.456.78",
])
def test_a_run_of_digits_is_hidden(line: str) -> None:
    (masked,), _ = mask_picture([line])
    assert len(masked) == len(line) and "*" in masked and not any(char.isdigit() for char in masked)


@pytest.mark.parametrize("line", [
    "경력 2019.03 ~ 2023.02", "토익 915점 2021-05-30", "생일 2021. 05. 30", "010-1234-5678", "02-123-4567",
    "+82 10-1234-5678", "031-1234-5678", "사업자 124-81-00998", "12345",
])
def test_dates_phones_and_business_numbers_stay(line: str) -> None:
    assert mask_picture([line]) == ([line], [])


def test_a_long_number_is_not_kept_for_looking_like_a_date_inside() -> None:
    (masked,), _ = mask_picture(["2019.03.456789"])
    assert "456789" not in masked


def test_the_word_beside_a_run_names_its_kind() -> None:
    assert mask_picture(["카드", "4111 1111 1111 111"])[1] == ["CARD"]
    assert mask_picture(["1234567"]) == (["*******"], [])
    assert mask_picture([]) == ([], [])


def line(text: str, score: float = 0.99, height: float = 30) -> Line:
    return Line(text, score, (0, 0, 100, 0, 100, height, 0, height))


WRITTEN = decode(packed(page(["1234 5678"], 30)))


def why(lines: list[Line], again: list[Line] | None = None, picture: Image.Image = WRITTEN, faint: bool = False) -> str:
    try:
        judge(picture, lines, lambda small: (again or [], 2.0), lambda: faint)
    except Refused as refused:
        return refused.why
    return "ok"


def test_judge() -> None:
    assert why([line("번호 123", 0.79)]) == "UNSURE"
    assert why([line("abcdefgh", 0.79)]) == "UNSURE"
    assert why([line("ab 12", 0.2)]) == "ok"
    # The second read is at twice the size and its boxes come back in the pixels of the first.
    assert why([line("123", height=12)], [line("123", height=12)]) == "ok"
    assert why([line("123", height=12)], [line("123", 0.5, 12)]) == "UNSURE"
    assert why([line("123", height=6)], [line("123", height=6)]) == "UNSURE"
    assert why([line("123", height=12)], []) == "UNSURE"
    assert why([]) == "NOTHING_READ"
    assert why([], picture=scene()) == "ok"
    soft = scene().filter(ImageFilter.GaussianBlur(8))
    assert why([], picture=soft) == "ok"
    assert why([], picture=soft, faint=True) == "BLURRED"
    assert why([line("ab")], picture=soft) == "BLURRED"
    assert why([], picture=Image.new("RGB", (400, 300), "white")) == "ok"


@pytest.mark.parametrize(("data", "refused"), [
    (b"not a picture", "NOT_A_PICTURE"),
    (packed(Image.new("RGB", (10, 10)), "GIF"), "NOT_A_PICTURE"),
    (packed(Image.new("1", (8000, 5001))), "TOO_LARGE"),
    (packed(Image.new("1", (20000, 20000))), "TOO_LARGE"),
])
def test_what_is_not_read(data: bytes, refused: str) -> None:
    with pytest.raises(Refused) as error:
        decode(data)
    assert error.value.why == refused
