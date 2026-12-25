import json
from pathlib import Path

from app.framework.tokens import estimate_tokens

FIXTURE = Path(__file__).parent / "fixtures" / "korean_token_samples.json"
SAMPLES = json.loads(FIXTURE.read_text("utf-8"))


def test_korean_estimates_are_within_15_percent():
    assert len(SAMPLES) == 20
    for sample in SAMPLES:
        est, real = estimate_tokens(sample["text"]), sample["tokens"]
        assert abs(est - real) <= 0.15 * real, (sample["text"][:30], est, real)


def test_empty_text_is_zero():
    assert estimate_tokens("") == 0
