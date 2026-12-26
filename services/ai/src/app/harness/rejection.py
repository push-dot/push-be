"""What the model reads when the user declines an approval card.

One place for the wording, so every declined tool says the same thing.
"""

from typing import Any

DECLINED = "USER_DECLINED"
# Two declines in one turn end tool use for the rest of that turn.
MAX_DECLINES = 2
NOTE = (
    "사용자가 이 작업을 거절했어요. 같은 작업을 다시 요청하거나 다른 도구로 같은 결과를 만들지 마세요. "
    "하지 않은 일을 한 문장으로 알려 주세요."
)
STOP_NOTE = (
    "사용자가 이번 요청에서 두 번 거절했어요. 이번 답에서는 도구를 쓰지 말고, "
    "한 일과 하지 않은 일만 짧게 알려 주세요."
)


def declined() -> dict[str, Any]:
    return {"rejected": True, "reason": DECLINED, "instruction": NOTE}
