"""The owner's prohibitions hold in code: no mail/SMS tools, no act-as route for them."""

from pathlib import Path

from app.harness.personal.tools import PERSONAL_TOOLS

SERVICES = Path(__file__).resolve().parents[2]
FORBIDDEN_TOOL_WORDS = ("mail", "gmail", "sms", "inbox")
FORBIDDEN_ACT_AS_WORDS = (
    "billing",
    "payment",
    "subscription",
    "consent",
    "withdraw",
    "account/delete",
    "company-verification",
    "verify-company",
)


def _act_as_routes() -> str:
    source = (SERVICES / "core-api" / "src" / "internal-auth.ts").read_text()
    start = source.index("const ACT_AS_ROUTES")
    return source[start : source.index("];", start)].replace(r"\/", "/")


def test_no_personal_tool_reads_mail_or_sms():
    names = [tool.name for tool in PERSONAL_TOOLS]

    assert names
    assert [name for name in names if any(w in name.lower() for w in FORBIDDEN_TOOL_WORDS)] == []


def test_act_as_allowlist_has_no_billing_consent_delete_or_company_verification():
    routes = _act_as_routes()

    assert "/api/v1/postings" in routes
    assert [word for word in FORBIDDEN_ACT_AS_WORDS if word in routes] == []
