from __future__ import annotations

import math
import re

_CJK = re.compile(r"[ᄀ-ᇿ㄰-㆏가-힣一-鿿]+")
# Tokens per Korean or CJK character, fitted on tests/fixtures/korean_token_samples.json
# (DeepSeek tokenizer).
HANGUL_TOKENS = 0.85


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    rest = _CJK.sub("", text)
    cjk = len(text) - len(rest)
    return math.ceil(cjk * HANGUL_TOKENS) + math.ceil(len(rest.encode("utf-8")) / 3)
