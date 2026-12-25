"""A pasted posting link of any of Push's web hosts is read from the database."""

import pytest

from app.harness.personal.resume.material import _PUSH_POSTING

_PATH = "/postings/21212121-2121-4121-8121-212121212121"


@pytest.mark.parametrize("host", ["push", "personal.push", "company.push"])
def test_a_link_of_a_web_host_is_known(host):
    assert _PUSH_POSTING.fullmatch(f"https://{host}.devcyjoon.tech{_PATH}")


@pytest.mark.parametrize("host", [
    "other.push.devcyjoon.tech", "personalpush.devcyjoon.tech", "a.personal.push.devcyjoon.tech",
    "personal.push.devcyjoon.tech.example.com", "personal.push.devcyjoonxtech",
])
def test_a_look_alike_host_is_not(host):
    assert not _PUSH_POSTING.fullmatch(f"https://{host}{_PATH}")
