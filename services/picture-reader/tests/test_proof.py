"""The counting of the proof, with the service in this process instead of in a container."""
from __future__ import annotations

import time

from made import Case, hard, packed, page
from reader import app
from reader.answer import read_picture
from reader.read import Reader, Refused, decode
from run import body_of, measure, settled, too_much


def test_the_proof_counts_every_picture() -> None:
    reader = Reader()

    def ask(data: bytes) -> tuple[float, dict]:
        started = time.monotonic()
        try:
            answer = read_picture(reader, data)
        except Refused as refused:
            answer = {"ok": False, "why": refused.why}
        return time.monotonic() - started, answer

    result = measure(hard(4), ask, lambda data: " ".join(line.text for line in reader.lines(decode(data))))
    assert result["read"] + result["refused"] == 4
    assert result["left in full"] == result["left in part"] == 0


def test_a_number_that_stays_is_counted() -> None:
    case = Case("x", packed(page(["1"])), ("900101-1234567",))
    answer = {"ok": True, "text": "주민 900101-1234567"}
    assert measure([case], lambda data: (1.0, answer), str)["left in full"] == 1
    answer = {"ok": True, "text": "주민 900101-*******"}
    assert measure([case], lambda data: (1.0, answer), str)["left in part"] == 1
    # Six digits of the number also stand in a phone number, which stays.
    case = Case("x", case.data, ("910213-2473491",))
    answer = {"ok": True, "text": "연락처 010-2132-1807 주민 ******-*******"}
    assert measure([case], lambda data: (1.0, answer), str)["left in part"] == 0


def test_memory_is_back_when_one_model_remains() -> None:
    assert settled(3, 800_000_000, 3, 810_000_000)
    assert settled(3, 800_000_000, 3, 700_000_000)
    assert not settled(3, 800_000_000, 4, 800_000_000)
    assert not settled(3, 800_000_000, 3, 800_000_000 + 500_000_000)


def test_the_limits_of_the_proof() -> None:
    fine = {"left in full": 0, "left in part": 0, "highest memory MB": 1100, "seconds of 5 pages": 55}
    assert too_much(fine) == []
    assert too_much({**fine, "highest memory MB": 1101}) == ["highest memory MB"]
    assert too_much({**fine, "seconds of 5 pages": 55.1, "left in part": 1}) == ["left in part", "seconds of 5 pages"]
    assert app.parts("multipart/form-data; boundary=edge", body_of([b"one", b"two"])) == [b"one", b"two"]
