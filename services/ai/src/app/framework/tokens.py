from __future__ import annotations

import math
import re

_CJK = re.compile(r"[ᄀ-ᇿ㄰-㆏가-힣一-鿿]")
# Tokens per Korean or CJK character, fitted on tests/fixtures/korean_token_samples.json
# (DeepSeek tokenizer).
HANGUL_TOKENS = 0.85


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    cjk = len(_CJK.findall(text))
    rest = len(_CJK.sub("", text).encode("utf-8"))
    return math.ceil(cjk * HANGUL_TOKENS) + math.ceil(rest / 3)
