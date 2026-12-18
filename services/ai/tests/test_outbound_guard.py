from __future__ import annotations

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
