import re
from pathlib import Path

from app.config import _ORIGINS, _SECRETS

VPS = Path(__file__).resolve().parents[3] / "infra/vps"
AI_SRC = Path(__file__).resolve().parents[1] / "src"
ENV_EXAMPLE = VPS / "env.example"

KEY_AT_START = re.compile(r"^#?\s*([A-Z][A-Z0-9_]+)=")
KEY_IN_LINE = re.compile(r"\b([A-Z][A-Z0-9_]+)=")
COMPOSE_KEY = re.compile(r"\$\{([A-Z][A-Z0-9_]+)")
# Any quoted all-caps name: also catches helper reads (db.py _env_non_negative_int) and the
# queue/config.py HEARTBEAT_LIMIT table, which a literal env("KEY") pattern would miss.
CODE_KEY = re.compile(r"""["']([A-Z][A-Z0-9_]{2,})["']""")
UNCOMMENTED = re.compile(r"^([A-Z][A-Z0-9_]+)=(.*)$")
SECRET_PREFIXES = ("sk-", "ghp_", "github_pat_", "AKIA", "xox")
TOKEN_SHAPED = re.compile(r"^[A-Za-z0-9+=_-]{20,}$")


def example_keys() -> set[str]:
    keys: set[str] = set()
    for line in ENV_EXAMPLE.read_text().splitlines():
        match = KEY_AT_START.match(line)
        if not match:
            continue
        keys.add(match.group(1))
        # A commented line can name a second key, e.g. "# BOT_REVIEW_PHONE= BOT_REVIEW_CODE=".
        if line.startswith("#"):
            keys.update(KEY_IN_LINE.findall(line))
    return keys


def worker_keys() -> set[str]:
    text = ENV_EXAMPLE.read_text()
    return set(KEY_IN_LINE.findall(text[text.index("--- Gateway and core Workers") :]))


def compose_keys() -> set[str]:
    keys: set[str] = set()
    for name in ("compose.yaml", "compose.staging.yaml"):
        keys.update(COMPOSE_KEY.findall(VPS.joinpath(name).read_text()))
    return keys


def code_keys() -> set[str]:
    keys = set(_SECRETS) | set(_ORIGINS)
    for path in AI_SRC.rglob("*.py"):
        keys.update(CODE_KEY.findall(path.read_text()))
    return keys


def test_every_compose_key_is_in_env_example():
    missing = compose_keys() - example_keys()
    assert not missing, f"compose keys missing from env.example: {sorted(missing)}"


def test_every_env_example_key_is_used():
    unused = (example_keys() - worker_keys()) - compose_keys() - code_keys()
    assert not unused, f"env.example keys no compose file or AI code reads: {sorted(unused)}"


def test_example_values_look_like_placeholders():
    bad = []
    for line in ENV_EXAMPLE.read_text().splitlines():
        match = UNCOMMENTED.match(line)
        if not match:
            continue
        key, value = match.group(1), match.group(2)
        if value.startswith(SECRET_PREFIXES) or TOKEN_SHAPED.match(value):
            bad.append(key)
    assert not bad, f"env.example values must be placeholders, check: {sorted(bad)}"
