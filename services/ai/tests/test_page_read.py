"""Whether a page read asks, which hosts it may reach, and what its card offers."""

from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest

from app.domain.access_mode import AccessMode
from app.harness.approval import CARDS, DEFAULT_CARD, normalize_url, site_host
from app.harness.policy import Decision, Tier, decide
from app.harness.write_gate import write_needs_approval
from app.ingest import web_browser, web_http, web_page, web_text
from tests.test_cov_ingest_web_page import _dns, _pinned


def fake_web(monkeypatch, pages: dict) -> list[str]:
    """Every host of `pages` resolves to a public address. A value is the body, or
    ("redirect", location).
    Returns the URLs fetched, in order."""
    hosts = {httpx.URL(url).host for url in pages} | {
        httpx.URL(value[1]).host for value in pages.values() if isinstance(value, tuple)
    }
    _dns(monkeypatch, {host: ["93.184.216.34"] for host in hosts})
    fetched: list[str] = []

    async def no_pause(_host):
        return None

    monkeypatch.setattr(web_http, "_pause_site", no_pause)

    def handler(request: httpx.Request) -> httpx.Response:
        value = pages.get(str(request.url))
        # robots.txt is a metadata check, not a page the test asked to read.
        if request.url.path == "/robots.txt" and value is None:
            return httpx.Response(404)
        fetched.append(str(request.url))
        if value is None:
            return httpx.Response(404)
        if isinstance(value, tuple):
            return httpx.Response(302, headers={"location": value[1]})
        return httpx.Response(200, headers={"content-type": "text/plain"}, text=value)

    _pinned(monkeypatch, handler)
    return fetched


@pytest.mark.parametrize("mode", list(AccessMode))
def test_a_page_the_user_gave_or_a_granted_host_is_read_in_every_mode(mode):
    for facts in ({"supplied": True}, {"granted": True}):
        assert decide(mode, Tier.EXTERNAL_READ, "read_page", **facts) is Decision.EXECUTE
        assert (
            decide(mode, Tier.EXTERNAL_READ, "read_page", quick_start=True, **facts)
            is Decision.EXECUTE
        )


def test_a_page_the_bot_chose_asks_unless_the_mode_is_run_at_once():
    asked = {
        mode for mode in AccessMode if decide(mode, Tier.EXTERNAL_READ, "read_page") is Decision.ASK
    }
    assert asked == {AccessMode.ALWAYS_ASK, AccessMode.AUTO}
    assert not write_needs_approval(
        AccessMode.BYPASS, Tier.EXTERNAL_READ, {"intent": "applications"}, "read_page"
    )


@pytest.mark.parametrize("mode", list(AccessMode))
def test_an_outward_write_in_a_quick_start_still_asks_in_every_mode(mode):
    assert decide(mode, Tier.RISKY_WRITE, quick_start=True) is Decision.ASK
    assert write_needs_approval(mode, Tier.RISKY_WRITE.value, {"intent": "calendar"})
    assert not write_needs_approval(mode, Tier.READ, {"intent": "calendar"})


@pytest.mark.parametrize("mode", [AccessMode.AUTO, AccessMode.BYPASS])
def test_a_recommended_fix_in_a_quick_start_runs_without_a_card(mode):
    assert not write_needs_approval(mode, Tier.SAFE_WRITE.value, {"intent": "calendar"})
    assert not write_needs_approval(mode, Tier.RISKY_WRITE.value, {"intent": "hub_profile"}, "update_my_profile")


def test_the_page_card_has_three_answers_and_no_lifetime():
    card = CARDS["read_page"]
    assert [(o["id"], o["label"], o.get("desc")) for o in card.options] == [
        ("approve", "한 번 허용", None),
        ("approve_always", "항상 허용", "이 Bot이 이 사이트를 읽을 때 다시 묻지 않아요"),
        ("reject", "거절", None),
    ]
    assert not hasattr(card, "ttl") and card.foot is None


def test_other_tool_cards_keep_two_answers():
    for name in ("apply_to_posting", "delete_calendar_event"):
        card = CARDS.get(name, DEFAULT_CARD)
        assert [o["id"] for o in card.options] == ["approve", "reject"]
        assert not hasattr(card, "ttl")
        assert not card.site


def test_a_grant_is_one_host_and_a_supplied_url_is_one_page():
    assert site_host("https://WWW.Moapay.co.kr./jobs/1") == "moapay.co.kr"
    assert site_host("https://careers.moapay.co.kr/jobs") == "careers.moapay.co.kr"
    same = (
        "HTTPS://Careers.Moapay.co.kr:443/jobs/1/?a=1#top",
        "https://careers.moapay.co.kr/jobs/1?a=1",
    )
    assert normalize_url(same[0]) == normalize_url(same[1])
    assert normalize_url("https://a.example/jobs/1?a=1") != normalize_url(
        "https://a.example/jobs/1?a=2"
    )
    assert normalize_url("https://a.example/jobs/1") != normalize_url("https://a.example/jobs/2")
    assert (
        normalize_url("https://[::1/x") is None
        and normalize_url("https://a.example:99999/") is None
    )


def test_a_link_in_a_korean_sentence_ends_where_the_particle_starts():
    assert web_text.find_urls("https://careers.moapay.example/jobs/1을 요약해 줘") == [
        "https://careers.moapay.example/jobs/1"
    ]
    found = web_text.find_urls("https://moapay.example에서 찾아 줘, https://x.example/채용/1 봐 줘")
    assert found == [
        "https://moapay.example",
        "https://x.example/채용/1",
    ]
    assert web_text.find_urls("https://x.example/search?q=개발자 결과") == [
        "https://x.example/search?q=개발자"
    ]


def test_hangul_that_is_a_value_after_a_letter_or_digit_stays_in_the_link():
    assert web_text.find_urls("https://x.example/a?q=react개발자 봐 줘") == [
        "https://x.example/a?q=react개발자"
    ]
    assert web_text.find_urls("https://x.example/2024년 공고") == ["https://x.example/2024년"]
    assert web_text.find_urls("https://x.example/jobs/1에서 찾아 줘") == [
        "https://x.example/jobs/1"
    ]


@pytest.mark.parametrize(
    "ending", ["에서는", "에는", "으로만", "보다는", "이고", "인데", "이나", "이라서", "을요", "을(를)"]
)
def test_a_chain_of_particles_after_a_link_is_not_part_of_it(ending):
    assert web_text.find_urls(f"https://x.example/jobs/1{ending} 봐줘") == [
        "https://x.example/jobs/1"
    ]


def test_a_korean_path_typed_as_text_is_the_same_page_as_the_encoded_link():
    typed = normalize_url("https://x.example/채용/1?q=개발자")
    assert typed == normalize_url(
        "https://x.example/%EC%B1%84%EC%9A%A9/1?q=%EA%B0%9C%EB%B0%9C%EC%9E%90"
    )
    assert typed == normalize_url(
        "https://x.example/%ec%b1%84%ec%9a%a9/1/?q=%ea%b0%9c%eb%b0%9c%ec%9e%90"
    )
    assert normalize_url("https://x.example/a%2Fb") != normalize_url("https://x.example/a/b")


async def test_a_redirect_to_a_host_the_permission_does_not_cover_reads_nothing_of_it(monkeypatch):
    fetched = fake_web(
        monkeypatch,
        {
            "https://moapay.example/jobs": ("redirect", "https://other-site.example/jobs"),
            "https://other-site.example/jobs": "다른 사이트",
        },
    )
    with pytest.raises(web_http.LeftSite) as left:
        await web_page.fetch_page(
            "https://moapay.example/jobs", allow_hop=lambda u: site_host(u) == "moapay.example"
        )
    assert left.value.to == "https://other-site.example/jobs"
    assert fetched == ["https://moapay.example/jobs"]


async def test_without_a_hop_limit_a_redirect_is_followed_and_the_page_names_where_it_ended(
    monkeypatch,
):
    fetched = fake_web(
        monkeypatch,
        {
            "https://short.example/x": ("redirect", "https://careers.moapay.example/jobs/1"),
            "https://careers.moapay.example/jobs/1": "백엔드 엔지니어",
        },
    )
    page = await web_page.fetch_page("https://short.example/x")
    assert page == web_page.Page("https://careers.moapay.example/jobs/1", "백엔드 엔지니어")
    assert fetched == ["https://short.example/x", "https://careers.moapay.example/jobs/1"]
    assert await web_page.fetch_page_text("https://short.example/x") == "백엔드 엔지니어"


async def test_the_browser_render_does_not_navigate_to_a_host_the_permission_does_not_cover(
    monkeypatch,
):
    seen = {}

    async def browser(url, guard):
        seen["guard"] = guard
        return ""

    monkeypatch.setattr(web_browser, "_render_with_browser", browser)
    monkeypatch.setattr(web_browser, "_assert_public_sync", lambda url: ["93.184.216.34"])
    await web_browser._render_text(
        "https://moapay.example/", lambda u: site_host(u) == "moapay.example"
    )

    class Route:
        def __init__(self, url, navigation):
            self.request = SimpleNamespace(url=url, is_navigation_request=lambda: navigation)
            self.done = ""

        async def continue_(self):
            self.done = "continued"

        async def abort(self):
            self.done = "aborted"

    routes = [
        Route("https://other-site.example/", True),
        Route("https://moapay.example/jobs", True),
        Route("https://cdn.other.example/app.js", False),
    ]
    for route in routes:
        await seen["guard"](route)
    assert [route.done for route in routes] == ["aborted", "continued", "continued"]
