from __future__ import annotations

import asyncio
import logging

from langchain_core.messages import HumanMessage

from app.harness.memory import _invoke
from app.harness.tool_results import message_text

logger = logging.getLogger(__name__)

# A reply that answers a waiting card in words rather than by tap.
_ANSWER_WORDS = ("피드백만", "그만", "취소", "중단", "닫기")
_FLOW_TIMEOUT_S = 5


def obvious_flow_reply(text: str, labels: list[str]) -> bool:
    said = text.strip()
    lowered = said.lower()
    if said.startswith(_ANSWER_WORDS) or lowered.startswith(
            ("cancel", "stop", "close", "never mind")):
        return True
    return any(str(label).strip() and str(label).strip().lower() in lowered for label in labels)


async def about_flow(llm: object, title: str, labels: list[str], text: str) -> bool | None:
    """Whether the typed text answers or adjusts the open document work.

    None when nobody can say (unclear output, a timeout, any error): the ordinary turn then decides, with the card named.
    """
    options = ", ".join(str(label).strip() for label in labels if str(label).strip()) or "없음"
    prompt = (
        "사용자 메시지가 이력서 작업 카드에 대한 것인지 판정해. "
        "메시지가 카드 질문에 답하거나 이 문서 작업을 조정하면 FLOW, "
        "다른 요청이면 OTHER로만 답해.\n"
        f"카드 질문: {title}\n"
        f"선택지: {options}\n"
        f"사용자 메시지: {text}"
    )
    try:
        reply = await asyncio.wait_for(
            _invoke(llm, [HumanMessage(content=prompt)]),
            _FLOW_TIMEOUT_S,
        )
    except Exception as err:
        logger.warning("flow check failed: %s", type(err).__name__)
        return None
    answer = message_text(reply).strip().upper()
    if not answer.startswith(("FLOW", "OTHER")):
        logger.warning("flow check gave no clear answer")
        return None
    return answer.startswith("FLOW")
