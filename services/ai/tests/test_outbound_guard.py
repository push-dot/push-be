from __future__ import annotations

import random
from uuid import UUID

import pytest
from pydantic import BaseModel

from app.harness.outbound_guard import outbound_guard, sensitive_kinds


class Args(BaseModel):
    text: str
    nested: dict | None = None


@pytest.mark.parametrize("value", [
    "주민번호는 900101-1234567 이야",
    "9001011234567",
    "900101 1234567",
])
def test_rrn_is_blocked(value):
    assert "rrn" in sensitive_kinds(Args(text=value))


def test_an_ssn_is_reported_as_rrn():
    assert sensitive_kinds("123-45-6789") == ["rrn"]


@pytest.mark.parametrize("value", [
    "4111 1111 1111 1111",
    "4111-1111-1111-1111",
    "378282246310005",
])
def test_card_number_is_blocked(value):
    assert "card" in sensitive_kinds({"text": value})


@pytest.mark.parametrize("value", [
    "계좌 110-123-456789 로 보내 줘",
    "123456-78-901234",
    "계좌번호 1234567890123",
])
def test_bank_account_is_blocked(value):
    assert "account" in sensitive_kinds(value)


@pytest.mark.parametrize("value", [
    "오늘 2026-12-19 에 만나요",
    "전화 010-1234-5678",
    "주문 123456789",
    "이력서 검토 부탁해요",
])
def test_ordinary_text_is_allowed(value):
    assert outbound_guard("create_post", {"text": value}) == []


def test_guard_reads_nested_values_and_supports_one_argument():
    assert outbound_guard({"outer": ["ok", {"memo": "900101-1234567"}]}) == ["rrn"]


_ID = "9c7d498a-8f76-4c87-9642-74036988f668"


def test_an_id_alone_is_not_an_account_number():
    rng = random.Random(1)
    ids = [str(UUID(int=rng.getrandbits(128), version=4)) for _ in range(20_000)]

    refused = [value for value in ids if outbound_guard("upsert_task", {"task_id": value})]

    assert refused == []
    assert outbound_guard("upsert_task", {"task_id": _ID.upper()}) == []


@pytest.mark.parametrize("value", [
    f"할 일 {_ID} 계좌 110-123-456789",
    f"할 일 {_ID}",
    "110-123-456789",
])
def test_an_account_number_or_an_id_inside_text_is_still_looked_at(value):
    assert outbound_guard("create_post", {"text": value}) == ["account"]
