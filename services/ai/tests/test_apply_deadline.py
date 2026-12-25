import json
from pathlib import Path
from uuid import uuid4

from app.harness.core_client import CoreError
from app.harness.personal.apply_deadline import apply_refusal
from app.harness.policy import Tier
from app.harness.tools import SAID_TO_MODEL, run_tool

CODES = json.loads((Path(__file__).resolve().parents[3] / "packages/contracts/error-codes.json").read_text(encoding="utf-8"))


def test_the_sentence_for_the_model_is_the_one_of_the_contract():
    assert {code: CODES[code]["ko"] for code in SAID_TO_MODEL} == SAID_TO_MODEL


async def test_a_refused_apply_reaches_the_model_with_its_sentence_and_others_stay_a_bare_code():
    async def refused(code):
        class Spec:
            name, tier, audit = "apply_to_posting", Tier.READ, None

            async def run(self, ctx, args):
                raise CoreError(409, code, "inner detail")

        return await run_tool(Spec(), None, None)

    assert await refused("POSTING_DEADLINE_PASSED") == (
        {"error": "POSTING_DEADLINE_PASSED", "message": "지원 기간이 끝났어요."}, False)
    assert await refused("APPLICATION_WITHDRAWN") == ({"error": "APPLICATION_WITHDRAWN"}, False)


async def test_no_card_for_a_posting_past_its_deadline():
    class Db:
        def __init__(self, late):
            self.late = late

        def q(self):
            return self

        async def fetchval(self, *_args):
            return self.late

    assert await apply_refusal(Db(True), str(uuid4()), uuid4()) == {
        "error": "POSTING_DEADLINE_PASSED", "message": "지원 기간이 끝났어요."}
    assert await apply_refusal(Db(False), str(uuid4()), uuid4()) is None
    assert await apply_refusal(None, str(uuid4()), uuid4()) is None
