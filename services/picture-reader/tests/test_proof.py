"""The counting of the proof, with the service in this process instead of in a container."""
from __future__ import annotations

import time

from made import Case, hard, packed, page
from reader.app import Pictures
from reader.read import Reader, decode
from run import measure


def test_the_proof_counts_every_picture() -> None:
    reader = Reader()
    pictures = Pictures(reader)

    def ask(data: bytes) -> tuple[float, dict]:
        started = time.monotonic()
        answer = pictures.answer(data)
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
