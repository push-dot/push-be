"""A card that cannot be read while its tap runs fails the job; it is not taken for another card."""

import pytest

from app.harness import runtime_cards


class _Down:
    def q(self):
        return self

    async def fetchrow(self, *args):
        raise ConnectionError("database away")


@pytest.mark.parametrize("read", ["_stored_card", "_stored_gate"])
async def test_the_card_of_a_tap_is_not_guessed(read):
    with pytest.raises(ConnectionError):
        await getattr(runtime_cards, read)(_Down(), "00000000-0000-4000-8000-000000000007")
