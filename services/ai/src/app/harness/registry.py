from __future__ import annotations

from app.harness.personal.prompt import fixed_prompt, identity_prompt
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.tools import HarnessSpec

REGISTRY: dict[str, HarnessSpec] = {
    "personal": HarnessSpec(
        id="personal",
        prompt=fixed_prompt(),
        tools=PERSONAL_TOOLS,
        identity=identity_prompt,
    ),
}


def register_harness(spec: HarnessSpec) -> None:
    """A service adds the harness it owns: push-agent registers `employer`."""
    REGISTRY[spec.id] = spec
