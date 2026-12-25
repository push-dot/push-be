"""A card that cannot be read while its tap runs fails the job, which is tried again; it is not taken for another card."""
from types import SimpleNamespace

import pytest

from app.harness.runtime import HarnessRuntime


class _Down:
    def q(self):
        return self

    async def fetchrow(self, *args):
        raise ConnectionError("database away")


@pytest.mark.parametrize("read", ["_stored_card", "_stored_gate"])
async def test_the_card_of_a_tap_is_not_guessed(read):
    runtime = HarnessRuntime(SimpleNamespace(db=_Down()))
    with pytest.raises(ConnectionError):
        await getattr(runtime, read)("00000000-0000-4000-8000-000000000007")
