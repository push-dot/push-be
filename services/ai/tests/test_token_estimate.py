import json
import math
import random
import re
from pathlib import Path

from app.framework.tokens import estimate_tokens

_OLD_CJK = re.compile(r"[ᄀ-ᇿ㄰-㆏가-힣一-鿿]")


def _old_estimate(text: str) -> int:
    if not text:
        return 0
    cjk = len(_OLD_CJK.findall(text))
    rest = len(_OLD_CJK.sub("", text).encode("utf-8"))
    return math.ceil(cjk * 0.85) + math.ceil(rest / 3)

FIXTURE = Path(__file__).parent / "fixtures" / "korean_token_samples.json"
SAMPLES = json.loads(FIXTURE.read_text("utf-8"))


def test_korean_estimates_are_within_15_percent():
    assert len(SAMPLES) == 20
    for sample in SAMPLES:
        est, real = estimate_tokens(sample["text"]), sample["tokens"]
        assert abs(est - real) <= 0.15 * real, (sample["text"][:30], est, real)


def test_empty_text_is_zero():
    assert estimate_tokens("") == 0


def test_one_pass_matches_the_old_count():
    rng = random.Random(0)
    pieces = ["hello", "world", "안녕", "하세요", "漢字", "😀", " ", "  ", "\n", "A가", ""]
    texts = ["".join(rng.choice(pieces) for _ in range(rng.randint(0, 30))) for _ in range(300)]
    texts[0], texts[1], texts[2] = "", " ", "   "
    texts.extend(sample["text"] for sample in SAMPLES)
    for text in texts:
        assert estimate_tokens(text) == _old_estimate(text), text
