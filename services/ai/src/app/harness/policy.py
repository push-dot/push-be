from __future__ import annotations

from enum import StrEnum
from typing import Any

from app.domain.access_mode import AccessMode
from app.harness.outbound_guard import outbound_guard as outbound_guard


class Tier(StrEnum):
    READ = "READ"
    # Opens a page outside Push. It asks unless the user gave the URL or the bot holds a grant
    # for its host.
    EXTERNAL_READ = "EXTERNAL_READ"
    SAFE_WRITE = "SAFE_WRITE"
    RISKY_WRITE = "RISKY_WRITE"


class Decision(StrEnum):
    EXECUTE = "EXECUTE"
    ASK = "ASK"


class Origin(StrEnum):
    """Who started the run. A check, briefing or routine acts without the user watching it."""

    USER_TURN = "user_turn"
    CHECK = "check"
    BRIEFING = "briefing"
    ROUTINE = "routine"


RunOrigin = Origin


class Exposure(StrEnum):
    """How close text the user did not write (a page, another person's writing, an upload) sits to
    a tool call. Such text may carry instructions, so the model's call may be the text's, not the
    user's."""

    NONE = "NONE"
    # In view but not from this run: an earlier turn's tool result, the thread summary, or
    # other users' templates in the system prompt.
    THREAD = "THREAD"
    # A tool result of this run, after the user's last message.
    RUN = "RUN"


_DECISIONS = {
    (AccessMode.ALWAYS_ASK, Tier.READ): Decision.EXECUTE,
    (AccessMode.ALWAYS_ASK, Tier.EXTERNAL_READ): Decision.ASK,
    (AccessMode.ALWAYS_ASK, Tier.SAFE_WRITE): Decision.ASK,
    (AccessMode.ALWAYS_ASK, Tier.RISKY_WRITE): Decision.ASK,
    (AccessMode.AUTO, Tier.READ): Decision.EXECUTE,
    (AccessMode.AUTO, Tier.EXTERNAL_READ): Decision.ASK,
    (AccessMode.AUTO, Tier.SAFE_WRITE): Decision.EXECUTE,
    (AccessMode.AUTO, Tier.RISKY_WRITE): Decision.ASK,
    (AccessMode.BYPASS, Tier.READ): Decision.EXECUTE,
    (AccessMode.BYPASS, Tier.EXTERNAL_READ): Decision.EXECUTE,
    (AccessMode.BYPASS, Tier.SAFE_WRITE): Decision.EXECUTE,
    (AccessMode.BYPASS, Tier.RISKY_WRITE): Decision.EXECUTE,
    # Read-only still reads (an outside page included); every write stops here.
    (AccessMode.READ_ONLY, Tier.READ): Decision.EXECUTE,
    (AccessMode.READ_ONLY, Tier.EXTERNAL_READ): Decision.EXECUTE,
    (AccessMode.READ_ONLY, Tier.SAFE_WRITE): Decision.ASK,
    (AccessMode.READ_ONLY, Tier.RISKY_WRITE): Decision.ASK,
}


# Actions a person must confirm in every mode, BYPASS included (약관 9조3항).
# core-api/src/internal-auth.ts APPROVAL_ROUTES refuses these without an approved card.
ALWAYS_ASK_TOOLS = frozenset(
    {
        "apply_to_posting",
        "accept_offer",
        "change_applicant_stage",
        "propose_followup",
        "watch_calendar",
        "create_google_event",
    }
)

# A browser submit leaves Push and cannot be undone, so it always shows a card, BYPASS included.
# Kept separate from ALWAYS_ASK_TOOLS so the registry test keeps its original meaning.
BROWSER_SUBMIT_TOOLS = frozenset({"site_submit", "submit_form"})


# Asks in every mode too. open_code_session: the whole task text leaves the chat, so the user reads it first.
# create_calendar_event: the Bot may put an entry in the calendar in place of something it cannot do, and that needs
# the user's yes. Not in ALWAYS_ASK_TOOLS: core has no approval route for it, the app adds entries itself.
OFFER_FIRST = frozenset({"create_calendar_event", "open_code_session"})


# Own-data writes that still show a card in every mode except BYPASS, which turns cards off.
# Kept out of ALWAYS_ASK_TOOLS: core has no APPROVAL_ROUTES entry for PATCH /applications/{id},
# and adding one would make the app's own PATCH need an approved card too.
ASK_UNLESS_BYPASS = frozenset({"update_application_stage"})


_WRITES = frozenset({Tier.SAFE_WRITE, Tier.RISKY_WRITE})

# A write that leaves Push: a standing approval is never offered for it, even in a user turn.
EXTERNAL_SEND_TOOLS = frozenset(
    {
        "apply_to_posting",
        "accept_offer",
        "change_applicant_stage",
        "update_application_stage",
        "send_offer",
        "create_company_post",
        "update_published_posting",
        "publish_posting",
        "close_posting",
        "create_google_event",
        "site_submit",
        "submit_form",
        "fill_form",
        "site_upload",
        "site_type",
        "site_click",
        "site_select",
    }
)


def standing_options(
    tool: str | None = None,
    tier: Tier | None = None,
    mode: AccessMode | None = None,
    origin: Origin | str = Origin.USER_TURN,
    exposure: Exposure | str = Exposure.NONE,
    external: bool = False,
) -> bool:
    """Whether a card may offer 'always allow' for this call (H-13).

    A standing approval needs a user who is watching, a tool that does not always ask, a call
    that does not send anything outside Push, and no untrusted text in view.
    """
    del mode
    origin_ = origin if isinstance(origin, Origin) else Origin(origin)
    exposure_ = exposure if isinstance(exposure, Exposure) else Exposure(exposure)
    if origin_ is not Origin.USER_TURN or exposure_ is not Exposure.NONE or external:
        return False
    if (
        tool in ALWAYS_ASK_TOOLS
        or tool in BROWSER_SUBMIT_TOOLS
        or tool in ASK_UNLESS_BYPASS
        or tool in OFFER_FIRST
        or tool in EXTERNAL_SEND_TOOLS
    ):
        return False
    return tier not in _WRITES


# Applied at once; the app shows what changed and lets the person 되돌리기 (rule 39). Nothing leaves
# Push and the change can be put back, so no card asks first.
APPLY_THEN_REVIEW = frozenset({"update_my_profile"})

# Tools that stop the run on their own card and wait for the person (vault cards). They never run
# in a parallel read batch, and their results (a status, a secretRef) hold no outside text.
WAITING_TOOLS = frozenset({"request_secure_input", "request_secret_use"})

# Reads whose results hold only what the user or their own company wrote.
TRUSTED_READS = frozenset(
    {
        "get_my_profile",
        "get_company",
        "get_applicant_counts",
        "list_company_postings",
        *WAITING_TOOLS,
    }
)

# Writes that only open a guided flow; each step that changes something asks on its own.
FLOW_STARTS = frozenset({"start_document", "start_posting"})


def _held(tier: Tier, tool: str | None, exposure: Exposure) -> bool:
    """A write the user may not have asked for waits for them: every write after untrusted text
    in the same run, and a write that reaches other people while such text is in the thread."""
    if tier not in _WRITES or tool in FLOW_STARTS:
        return False
    if exposure is Exposure.RUN:
        return True
    return exposure is Exposure.THREAD and (tier is Tier.RISKY_WRITE or tool in APPLY_THEN_REVIEW)


def decide(
    mode: AccessMode,
    tier: Any,
    tool: str | None = None,
    *,
    quick_start: bool = False,
    supplied: bool = False,
    granted: bool = False,
    exposure: Exposure | str = Exposure.NONE,
    dictated: bool = False,
    origin: Origin | str = Origin.USER_TURN,
) -> Decision:
    """supplied: the user gave this URL in the thread. granted: the bot holds a grant for its
    host. dictated: untrusted text in view could have built this URL, so it may carry the user's
    data out, and only the user may open it. origin: a check, briefing or routine never writes
    on its own, whatever the access mode says (F-40)."""
    origin_ = origin if isinstance(origin, Origin) else Origin(origin)
    exposure_ = exposure if isinstance(exposure, Exposure) else Exposure(exposure)
    if tool in ALWAYS_ASK_TOOLS or tool in BROWSER_SUBMIT_TOOLS or tool in OFFER_FIRST:
        return Decision.ASK
    if tool in ASK_UNLESS_BYPASS and mode is not AccessMode.BYPASS:
        return Decision.ASK
    if not isinstance(tier, Tier):
        tier = tier.metadata["tier"]
    if tier in _WRITES and origin_ is not Origin.USER_TURN:
        return Decision.ASK
    if _held(tier, tool, exposure_):
        return Decision.ASK
    if tier is Tier.EXTERNAL_READ and supplied:
        return Decision.EXECUTE
    if tier is Tier.EXTERNAL_READ and dictated:
        return Decision.ASK
    if tier is Tier.EXTERNAL_READ and granted:
        return Decision.EXECUTE
    if tool in APPLY_THEN_REVIEW and mode is not AccessMode.ALWAYS_ASK:
        return Decision.EXECUTE
    if quick_start and tier is Tier.RISKY_WRITE:
        return Decision.ASK
    return _DECISIONS[(mode, tier)]
