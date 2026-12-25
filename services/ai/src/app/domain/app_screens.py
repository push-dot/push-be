"""Push Bot's screens by the names its users see: strings/{ko,en}.json and the My screen in push-bot.

The one place the backend takes a screen name from. Rename a screen there, then here.
"""
# ruff: noqa: RUF001 - menu paths as the app writes them
from typing import Final, NamedTuple


class Screen(NamedTuple):
    about: str
    ko: str
    en: str


SCREENS: Final[dict[str, Screen]] = {
    "plan": Screen("플랜, 결제, 구독 해지", "마이 › 구독관리", "My › Subscription"),
    "notifications": Screen("알림 켜고 끄기", "마이 › 알림 설정", "My › Notifications"),
    "connections": Screen(
        "Google 캘린더, Notion, GitHub 같은 서비스 연결과 해제", "마이 › 연결", "My › Connections"),
    "language": Screen("앱 언어", "마이 › 언어", "My › Language"),
    "theme": Screen("라이트, 다크 테마", "마이 › 테마", "My › Theme"),
    "delete_account": Screen(
        "회원 탈퇴. 마이 맨 위의 내 이름을 누르면 계정이 열려요",
        "마이 › 계정 › 회원 탈퇴", "My › Account › Delete account"),
    "account": Screen(
        "이름, 전화번호, 자료 제공과 혜택 알림 동의, 로그아웃", "마이 › 계정", "My › Account"),
    "profile": Screen("내 프로필, 프로필 공개", "마이 › 내 프로필", "My › My profile"),
    "applications": Screen(
        "지원한 공고", "마이 › 내 프로필 › 지원 내역", "My › My profile › Applications"),
    "logins": Screen("저장한 로그인 정보", "마이 › 로그인 정보", "My › Saved logins"),
    "tone": Screen("Bot 말투", "마이 › 말투", "My › Tone"),
    "access": Screen(
        "실행 방식(항상 묻기, 자동, 바로 실행)", "마이 › 권한", "My › Permissions"),
    "memory": Screen("채팅에서 메모리 만들기", "마이 › 메모리", "My › Memory"),
    "support": Screen("문의", "마이 › 고객센터", "My › Contact us"),
    "documents": Screen("올린 서류와 만든 서류", "보관함 › 서류", "Library › Documents"),
    "bookmarks": Screen("저장한 공고", "보관함 › 북마크", "Library › Bookmarks"),
}


def screens_note() -> str:
    lines = "\n".join(f"- {s.about}: {s.ko} (영어: {s.en})" for s in SCREENS.values())
    return (
        "앱 화면은 아래 이름으로만 말해요. 목록에 없는 화면은 지어내지 말고 모른다고 말해요.\n"
        f"{lines}"
    )
