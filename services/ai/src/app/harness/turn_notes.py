"""The notes and texts for the model and the user."""
from __future__ import annotations

import re
from typing import Any

from app.domain.errors import INSUFFICIENT_CREDITS, DomainError
from app.framework.models import _content

_CAP_NOTE = "도구 호출 한도"
# The last answer of a capped turn hands the rest back to the user instead of stopping mid-task.
_OVER_NOTE = (
    "이번 요청에서 쓸 수 있는 도구 호출을 다 썼어요. 도구를 더 부르지 말고, 지금까지 확인한 내용으로 답해요. "
    "남은 일이 있을 때만 무엇이 남았는지 말하고, \"이어서 해 줘\"라고 보내면 이어서 한다고 알려요. "
    "도구, 호출, 한도 같은 말은 쓰지 않아요."
)
_EMPTY_NOTE = (
    "방금 답이 비어 있었어요. 도구를 부르지 말고, "
    "지금까지 확인한 내용으로 사용자에게 보낼 답을 글로 써요."
)
# The credits cannot cover another full call: one short answer without tools ends the turn.
_CLOSING_NOTES = {
    "RUNNING_TURNS": "지금 만들고 있는 다른 답변이 크레딧을 잡고 있어서 이번 답은 여기서 끝내야 해요. ",
    "BALANCE": "이번 달 사용량을 모두 써서 이번 답은 여기서 끝내야 해요. ",
}
_CLOSING_RULE = ("도구를 부르지 말고, 지금까지 확인한 내용으로 세 문장 안에 답해요. "
                 "크레딧과 사용량 안내는 답 뒤에 따로 붙으니 답에 쓰지 않아요.")
# Always the last words of such a turn. The first sentence of BALANCE is the one the app shows for an empty balance.
_CLOSING_TEXTS = {
    "RUNNING_TURNS": "크레딧이 부족해서 여기까지 확인했어요. 다른 답변이 끝나면 다시 보내 주세요.",
    "BALANCE": "이번 달 사용량을 모두 썼어요. 사용량은 다음 지급일에 다시 채워져요.",
}


# A blank answer is retried once, and the retry is still a blank answer when it has no text.
def _blank(reply: Any) -> bool:
    return reply is None or (
        not getattr(reply, "tool_calls", None) and not _content(reply).strip()
    )


def _short_of(err: DomainError) -> str:
    """Why the hold could not grow, "" for any other error."""
    return str((err.details or {}).get("reason") or "") if err.code == INSUFFICIENT_CREDITS else ""


_REPEAT_NOTE = (
    "같은 읽기 도구를 세 번 불렀어요. 이번에는 실행하지 않았어요. "
    "도구를 더 부르지 말고 지금 가진 자료로 답해요."
)
UPLOAD_READ_ONLY = "UPLOADED_FILE_READ_ONLY"
_ANSWER_FIRST = (
    "업로드한 파일을 고치지 못한 답이 먼저예요. 도구를 더 부르지 말고, 파일은 그대로 둔다고 말한 뒤 "
    "이 내용으로 새 서류를 만들지 물어봐요. 사용자가 그러자고 하면 그때 start_document를 불러요."
)
# A Markdown link "[..](..)" and a check box "[ ]" / "[x]" are not placeholders.
# ASCII boundaries: a Korean suffix such as "OOO님" must not hide the word.
_PLACEHOLDER = re.compile(
    r"\[(?![ x]\])[^\]\n]{1,40}\](?!\()|(?<![A-Za-z0-9_])(?:OOO|TODO)(?![A-Za-z0-9_])")
# Under ALWAYS_ASK the app asks with a card that shows the change, so a reply that asks "넣을까요?" in plain
# text makes the user answer twice. Such a reply gets one more, silent try to call the tool instead.
_TEXT_CONFIRM = re.compile(
    r"(바꿀|고칠|저장할|추가할|넣을|지울|삭제할|등록할|수정할|반영할|적용할|보낼|지원할|수락할|거절할|올릴|남길|"
    r"팔로우할|업데이트할|진행할|드릴|이대로 할|그대로 할|이렇게 할)까요\s*[?？]?\s*$")
_MARKUP = re.compile(r"[*_`~#>|]+")
_SENTENCE_END = re.compile(r"(?<=[.?!？。])\s+|\n+")
_CARD_NOTE = (
    "바꾸는 일은 글로 묻지 말고 그 도구를 바로 불러요. 앱이 바꿀 내용을 담은 승인 카드로 사용자에게 물어요. "
    "무엇을 바꿀지 아직 모르면 도구를 부르지 말고 그대로 끝내요."
)
_CARRY = ("inputs", "analysis", "drafts", "artifacts", "output_targets", "tone")
_CARD_NOTES = {
    True: "사용자가 카드에서 승인했고 이미 끝난 일이에요. 카드에서 확인해 달라고 말하지 않아요.",
    False: "사용자가 승인했지만 실행되지 않았어요. 됐다고 말하지 말고 이유를 짧게 말해요.",
    None: "실행됐는지 확인되지 않았어요. 됐다고 말하지 말고 다시 하지도 말고, "
          "확인되지 않았다고 말해요.",
}
_RESUME_FIX = ("고쳐", "고치", "맞춰", "맞추", "개선", "tailor", "improve")
REFUSAL_NOTICE = "이 요청은 AI 제공사가 답하지 않았어요"
LENGTH_NOTICE = "답변이 길어 일부가 잘렸어요."
STALL_NOTICE = "응답이 멈춰 잠시 중단됐어요. 다시 시도해 주세요."
ATTACHED_NOTE = (
    "사용자가 바로 다음 메시지에 붙인 파일이에요. '이 파일'은 이 파일이에요. 내용이 아래에 있으니 서류 목록에서 "
    "다시 찾거나 어느 파일인지 묻지 말고 이 내용으로 답해요. 이름이 같은 파일이 더 있어도 document_id로 구분해요. "
    "뒷부분이 잘렸으면 그 id로 get_document를 불러요.\n"
)
CONTINUATION_NOTE = (
    "앞선 답변이 중간에 끊겼고, 사용자는 앞부분을 이미 봤어요. 끊긴 곳의 바로 다음 글자부터 이어서 써요. "
    "단어 중간에서 끊겼으면 그 단어의 남은 글자부터 써요. 이어 쓴다는 안내나 인사말 없이, 이미 쓴 내용을 반복하지 않고, "
    "말투와 형식은 앞부분과 똑같이 해요."
)
