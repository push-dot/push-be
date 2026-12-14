"""Compact Korean UX-writing rules for prompts that generate user-facing text.

The long form lives in the personal and employer prompt.md files. Python-built prompts
(resume phases, quick starts, the Code plan) append these so every surface follows the same
rules without copying the whole guide.
"""

REPLY_STYLE = (
    "사용자에게 보이는 한국어는 해요체로 짧게 써요. 한 문장에 하나만 말해요. "
    '"~할 수 있습니다", "~하도록 하겠습니다", "~하시기 바랍니다"로 맺지 않아요. '
    '"~에 대해", "~를 통해", "~에 의해", "~되어지다", "다양한", "효과적인", '
    '"중요한", "그리고 또한"은 쓰지 않아요. "수행/진행/처리" 대신 실제 동작을 말하고, '
    '이모지와 불릿은 꼭 필요할 때만 써요. 버튼은 "지원하기"처럼 짧은 동작으로, 에러는 무엇이 '
    "안 됐는지와 다음에 할 일을 함께 써요."
)

PLAN_STYLE = (
    "각 항목은 `- `로 한 줄씩, 한 줄에 하나만 써요. 중첩 목록과 긴 문단은 쓰지 않아요. "
    '문장은 해요체로 짧게 쓰고, "~에 대해", "~를 통해", "다양한", "중요한", '
    '"~할 수 있습니다", "~되어지다"는 쓰지 않아요. 끝에 인사나 다른 말은 붙이지 않아요.'
)
