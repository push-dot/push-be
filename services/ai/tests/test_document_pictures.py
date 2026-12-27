"""Pictures of PDF and DOCX, and the painted picture of Code, with a reader that answers each way."""
import base64
import io
import zipfile
from typing import ClassVar

import pytest
from PIL import Image, ImageDraw
from pypdf import PdfWriter

from app.ingest import document_pictures, picture_paint, picture_reader
from app.ingest.docx_check import check_docx
from app.ingest.pdf_check import check_pdf
from app.ingest.picture_reader import PictureRead
from tests.test_files_inside import CARD, SHEET, _xlsx

CLEAN = PictureRead(True, text="clean words on a page of a resume with enough readable text to pass")
NUMBER = PictureRead(True, text="card **** **** **** 1111", kinds=("CARD",), boxes=((10, 10, 90, 10, 90, 30, 10, 30),))
UNSURE = PictureRead(False, why="UNSURE")
NOTHING = PictureRead(False, why="NOTHING_READ")
BODY = "Backend developer who built payment systems for several years and likes careful work."


@pytest.fixture
def reader(monkeypatch):
    """Answers every picture with `reader.answer`; None is not checked."""
    class Reader:
        answer: PictureRead | None = CLEAN
        asked: ClassVar[list[int]] = []

    async def read(pictures, transport=None):
        Reader.asked.append(len(pictures))
        return None if Reader.answer is None else [Reader.answer] * len(pictures)

    Reader.asked = []
    monkeypatch.setenv("PICTURE_READER_FROM", "2020-01-01")
    monkeypatch.setattr(picture_reader, "read_pictures", read)
    monkeypatch.setattr(picture_paint, "read_pictures", read)
    return Reader


def picture(width=400, height=200, shade=0) -> Image.Image:
    image = Image.new("RGB", (width, height), "white")
    ImageDraw.Draw(image).rectangle((20, 20, 60 + shade, 60), fill="black")
    return image


def scan(pages=1) -> bytes:
    """A PDF of pictures only."""
    images = [picture(800, 1100, index) for index in range(pages)]
    out = io.BytesIO()
    images[0].save(out, "PDF", save_all=True, append_images=images[1:])
    return out.getvalue()


def docx(*images: Image.Image, text: str = BODY, files: dict[str, bytes] | None = None) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("word/document.xml",
                         '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                         f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>")
        for index, image in enumerate(images):
            data = io.BytesIO()
            image.save(data, "PNG")
            archive.writestr(f"word/media/image{index}.png", data.getvalue())
        for name, content in (files or {}).items():
            archive.writestr(name, content)
    return out.getvalue()


async def test_a_clean_scan_is_read_and_kept_whole(reader):
    found = await check_pdf(scan(2))
    assert (found["scannedPage"], found["readable"], found["residentNumber"], found["text"]) == (False, True, False, None)
    assert found["scanText"].count("clean words") == 2 and reader.asked == [2]


async def test_a_scan_with_a_number_is_kept_as_its_masked_text(reader):
    reader.answer = NUMBER
    found = await check_pdf(scan())
    assert (found["scannedPage"], found["residentNumber"], found["kinds"]) == (False, True, ["CARD"])
    assert "card ****" in found["text"] and "scanText" not in found


@pytest.mark.parametrize("answer", [UNSURE, NOTHING, None])
async def test_a_scanned_page_that_is_not_certain_is_still_a_scan(reader, answer):
    reader.answer = answer
    assert (await check_pdf(scan()))["scannedPage"] is True


async def test_a_scan_the_reader_does_not_answer_stays_the_unchecked_scan(reader):
    reader.answer = None
    found = await check_pdf(scan())
    assert found == {
        "readable": False, "scannedPage": True, "residentNumber": False, "kinds": [],
        "holdsFiles": False, "text": None, "notRead": None,
    }


async def test_more_than_five_scanned_pages_are_not_read(reader):
    assert (await check_pdf(scan(6)))["scannedPage"] is True
    assert reader.asked == []


async def test_a_clean_picture_beside_text_leaves_the_file_whole(reader):
    found = await check_docx(docx(picture()))
    assert (found["text"], found["holdsFiles"], found["residentNumber"], reader.asked) == (None, False, False, [1])


async def test_a_number_in_a_picture_beside_text_leaves_the_masked_text_of_both(reader):
    reader.answer = NUMBER
    found = await check_docx(docx(picture()))
    assert (found["residentNumber"], found["kinds"]) == (True, ["CARD"])
    assert BODY in found["text"] and "card ****" in found["text"]


@pytest.mark.parametrize(("answer", "text_only"), [(UNSURE, True), (PictureRead(False, why="BLURRED"), True),
                                                   (None, True), (NOTHING, False)])
async def test_a_picture_that_may_be_a_document_leaves_only_the_text(reader, answer, text_only):
    reader.answer = answer
    found = await check_docx(docx(picture()))
    assert (found["holdsFiles"], found["text"] is not None) == (text_only, text_only)


async def test_small_pictures_are_left_out_and_more_than_ten_leave_the_text(reader):
    assert (await check_docx(docx(picture(100, 200), picture(300, 30))))["holdsFiles"] is False
    assert reader.asked == []
    found = await check_docx(docx(*(picture(shade=index) for index in range(11))))
    assert found["holdsFiles"] is True and reader.asked == [10]


async def test_a_file_without_its_own_text_is_not_read(reader):
    assert (await check_docx(docx(picture(), text="")))["readable"] is False
    assert reader.asked == []


async def test_a_picture_of_a_pdf_page_with_text_is_read(reader, monkeypatch):
    drawn = document_pictures.draw_pdf(scan(), scans=[])
    assert len(drawn["pictures"]) == 1 and not drawn["unread"]
    see_through = Image.new("RGBA", (300, 100), (0, 0, 0, 0))
    ImageDraw.Draw(see_through).rectangle((20, 20, 200, 60), fill=(0, 0, 0, 255))
    out = io.BytesIO()
    see_through.save(out, "PDF")
    (png,) = document_pictures.draw_pdf(out.getvalue(), scans=[])["pictures"]
    shown = Image.alpha_composite(Image.new("RGBA", (300, 100), "white"), Image.open(io.BytesIO(png)).convert("RGBA"))
    assert shown.convert("L").getextrema() == (0, 255)


async def test_off_nothing_is_read_and_the_answer_is_as_before(reader, monkeypatch):
    reader.answer = NUMBER
    monkeypatch.setenv("PICTURE_READER_FROM", "off")
    pdf, word = await check_pdf(scan()), await check_docx(docx(picture()))
    assert (pdf["scannedPage"], pdf["residentNumber"], "scanText" in pdf) == (True, False, False)
    assert (word["holdsFiles"], word["text"], reader.asked) == (False, None, [])


@pytest.mark.parametrize(("answers", "state"), [
    ([CLEAN], "CLEAN"), ([NUMBER, CLEAN], "MASKED"), ([NUMBER, NUMBER], "NUMBER"), ([NUMBER, UNSURE], "UNREADABLE"),
    ([UNSURE], "UNREADABLE"), ([None], None), ([NUMBER, None], None),
])
async def test_a_picture_of_code_is_painted_and_read_again(monkeypatch, answers, state):
    waiting, sent = list(answers), []

    async def read(pictures, transport=None):
        sent.extend(pictures)
        answer = waiting.pop(0)
        return None if answer is None else [answer]

    monkeypatch.setattr(picture_paint, "read_pictures", read)
    data = io.BytesIO()
    picture().save(data, "JPEG", exif=Image.Exif(), comment=b"secret")
    found = await picture_paint.masked_picture(data.getvalue())
    assert (found and found["state"]) == state
    if state == "MASKED":
        painted = Image.open(io.BytesIO(base64.b64decode(found["image"])))
        assert painted.format == "PNG" and painted.info == {}
        # The box (10,10)-(90,30), four pixels wider on every side.
        assert painted.getpixel((7, 7)) == painted.getpixel((93, 33)) == (0, 0, 0)
        assert painted.getpixel((97, 7)) == (255, 255, 255)


# ---- a file inside and a picture in one document


@pytest.mark.parametrize("card", [CARD, "1200"])
async def test_a_number_in_a_file_inside_is_not_forgotten_beside_a_picture(reader, card):
    found = await check_docx(docx(picture(), files={SHEET: _xlsx(card)}))
    assert reader.asked == [1] and found["holdsFiles"] is False
    if card == CARD:
        assert (found["residentNumber"], found["kinds"]) == (True, ["CARD"])
        assert BODY in found["text"] and CARD not in found["text"] and "sales" not in found["text"]
    else:
        assert (found["residentNumber"], found["text"]) == (False, None)


@pytest.mark.parametrize("card", [CARD, "1200"])
async def test_a_number_in_a_file_attached_to_a_scan_is_not_forgotten(reader, card):
    writer = PdfWriter(clone_from=io.BytesIO(scan()))
    writer.add_attachment("list.txt", f"sales {card}".encode())
    out = io.BytesIO()
    writer.write(out)
    found = await check_pdf(out.getvalue())
    assert reader.asked == [1] and (found["holdsFiles"], found["scannedPage"]) == (False, False)
    if card == CARD:
        assert (found["residentNumber"], found["kinds"]) == (True, ["CARD"])
        assert "clean words" in found["text"] and CARD not in found["text"] and "sales" not in found["text"]
    else:
        assert (found["residentNumber"], found["text"], "scanText" in found) == (False, None, True)
