import json
import logging

from app.framework import error_log
from app.observability import sanitize_event

# One of each of the seven kinds, as a line would carry it.
NUMBERS = (
    "주민번호는 900101-1234567", "카드 4111-1111-1111-1111", "여권 M12345678", "계좌 110-123-456789",
    "면허 11-12-123456-78", "CVC 123", "건강보험증 번호 1-1234567890",
)
FULL = ("900101-1234567", "4111-1111-1111-1111", "M12345678", "110-123-456789", "11-12-123456-78", "CVC 123", "1-1234567890")
READABLE = json.dumps({
    "request_id": "req_ec576925-8faa-4ab2-8051-04dcdc9b2dde", "trace_id": "569496f63430517722180ad993987998",
    "at": "2026-12-26T10:11:12.345Z", "duration_ms": 12345678, "count": 900101, "version": "1.19.6"})


def _record(name: str, msg: object, args: tuple) -> logging.LogRecord:
    error_log.install()
    return logging.getLogger(name).makeRecord(name, logging.ERROR, __file__, 1, msg, args, None)


def test_every_kind_is_masked_in_a_log_line_and_ids_stay():
    for text in NUMBERS:
        written = _record("app.test", "row %s", (text,)).getMessage()
        assert not any(number in written for number in FULL), written
    assert _record("app.test", READABLE, ()).getMessage() == READABLE


def test_a_request_line_of_the_server_keeps_its_arguments():
    record = _record("uvicorn.access", '%s - "%s %s HTTP/%s" %d', ("1.2.3.4:5", "GET", "/a?rrn=900101-1234567", "1.1", 200))
    assert len(record.args) == 5 and "900101-1234567" not in record.getMessage()


def test_every_kind_is_masked_in_an_error_report():
    line = " / ".join(NUMBERS)
    event = {
        "event_id": "569496f63430517722180ad993987998", "message": line, "logentry": {"message": "%s", "params": [line]},
        "extra": {"note": line}, "tags": {"note": line}, "request": {"url": "http://a.test/?rrn=900101-1234567"},
        "breadcrumbs": {"values": [{"type": "log", "message": line}]},
    }
    sent = json.dumps(sanitize_event(event), ensure_ascii=False)
    assert not any(number in sent for number in FULL), sent
    assert "569496f63430517722180ad993987998" in sent
