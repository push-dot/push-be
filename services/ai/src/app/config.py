from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass, field
from typing import Any, Final
from urllib.parse import urlsplit
from uuid import UUID

logger = logging.getLogger(__name__)

DEFAULT_DEV_USER_ID: Final = UUID("00000000-0000-4000-8000-000000000001")


def env(key: str, default: str = "") -> str:
    # A value of only spaces (an empty compose substitution, a stray quote) means unset.
    return (os.environ.get(key) or "").strip() or default


def env_int(key: str, default: int, *, minimum: int = 1, maximum: int = 65536) -> int:
    raw = env(key)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return max(minimum, min(value, maximum))


def env_json(key: str) -> list[Any]:
    raw = env(key)
    if not raw:
        return []
    try:
        out = json.loads(raw)
    except json.JSONDecodeError:
        return []
    return out if isinstance(out, list) else []


@dataclass(slots=True)
class Config:
    port: str = "8080"
    # Fail closed: DEV_AUTH_TOKEN works only where APP_ENV=development is set.
    app_env: str = "production"
    database_url: str = ""
    dev_auth_token: str = ""
    dev_user_id: UUID = DEFAULT_DEV_USER_ID
    managed_ai_key: str = ""
    ai_base_url: str = "https://openrouter.ai/api/v1"
    storage_dir: str = "./data/sources"
    gmail_beta: bool = False
    calendar_enabled: bool = False
    drive_enabled: bool = False
    notion_enabled: bool = False
    github_read_enabled: bool = False
    # N-105: Cloudflare browser-worker. Off unless BROWSER_BACKEND=cloudflare and both values exist.
    browser_backend: str = "local"
    browser_worker_origin: str = ""
    browser_worker_hmac_secret: str = ""
    job_site_adapters: dict[str, Any] = field(default_factory=dict)
    experiments: list[Any] = field(default_factory=list)
    model_free: str = "deepseek/deepseek-v4.1-flash-1017"
    model_fallback: str = ""
    model_pro: str = "anthropic/claude-sonnet-5-5"
    model_ultra: str = "anthropic/claude-opus-5-5"
    model_employer_ultra: str = "anthropic/claude-fable-5-1"
    core_origin: str = ""
    internal_api_secret: str = ""
    chat_max_output_tokens: int = 8192


def load_config() -> Config:
    try:
        dev_user = UUID(env("DEV_USER_ID", str(DEFAULT_DEV_USER_ID)))
    except ValueError:
        dev_user = DEFAULT_DEV_USER_ID
    db_url = os.environ.get("DATABASE_URL") or (
        "postgres://"
        + env("PGUSER", "push")
        + ":"
        + env("PGPASSWORD", "push")
        + "@"
        + env("PGHOST", "localhost")
        + ":"
        + env("PGPORT", "5432")
        + "/"
        + env("PGDATABASE", "push")
        + "?sslmode=disable"
    )
    return Config(
        port=env("PORT") or env("LISTEN_ADDR", "8080").lstrip(":"),
        app_env=env("APP_ENV", "production"),
        database_url=db_url,
        dev_auth_token=os.environ.get("DEV_AUTH_TOKEN", ""),
        dev_user_id=dev_user,
        managed_ai_key=os.environ.get("OPENROUTER_API_KEY", ""),
        ai_base_url=env("AI_BASE_URL", "https://openrouter.ai/api/v1"),
        storage_dir=env("STORAGE_DIR", "./data/sources"),
        # Turn on only after the agreement text and the privacy policy name Gmail again.
        gmail_beta=os.environ.get("GOOGLE_GMAIL_BETA_ENABLED") == "true",
        calendar_enabled=os.environ.get("GOOGLE_CALENDAR_ENABLED") == "true",
        drive_enabled=os.environ.get("GOOGLE_DRIVE_ENABLED") == "true",
        notion_enabled=os.environ.get("NOTION_ENABLED") == "true",
        github_read_enabled=os.environ.get("GITHUB_READ_ENABLED") == "true",
        browser_backend=env("BROWSER_BACKEND", "local"),
        browser_worker_origin=env("BROWSER_WORKER_ORIGIN"),
        browser_worker_hmac_secret=env("BROWSER_WORKER_HMAC_SECRET"),
        job_site_adapters={},
        experiments=env_json("EXPERIMENTS"),
        model_free=env("MODEL_FREE", "deepseek/deepseek-v4.1-flash-1017"),
        model_fallback=env("MODEL_FALLBACK", ""),
        model_pro=env("MODEL_PRO", "anthropic/claude-sonnet-5-5"),
        model_ultra=env("MODEL_ULTRA", "anthropic/claude-opus-5-5"),
        model_employer_ultra=env("MODEL_EMPLOYER_ULTRA", "anthropic/claude-fable-5-1"),
        core_origin=env("CORE_ORIGIN"),
        internal_api_secret=env("INTERNAL_API_SECRET"),
        chat_max_output_tokens=env_int("CHAT_MAX_OUTPUT_TOKENS", 8192, minimum=256),
    )


def site_writes_off() -> bool:
    """The terms say the Bot neither logs in, fills in nor submits anything on outside sites: off until
    BOT_SITE_ACTIONS_ENABLED=true, in Core and here together. With it goes what only those need: secure
    input, kept cookies and the site record. Reading a public page stays on."""
    return os.environ.get("BOT_SITE_ACTIONS_ENABLED") != "true"


def require_core_notify(cfg: Config) -> None:
    """Production workers must reach core's ai-done; missing values would skip every
    notice silently."""
    if cfg.app_env != "production":
        return
    values = {
        "CORE_ORIGIN": cfg.core_origin,
        "INTERNAL_JOB_TOKEN": env("INTERNAL_JOB_TOKEN"),
        "INTERNAL_API_SECRET": cfg.internal_api_secret,
    }
    missing = [k for k, v in values.items() if not v.strip()]
    if missing:
        raise RuntimeError("missing required env: " + ", ".join(missing))


APP_ENVS: Final = frozenset({"production", "staging", "development", "test"})
SECRET_MIN: Final = 16
_SECRETS: Final = ("INTERNAL_JOB_TOKEN", "INTERNAL_API_SECRET", "AI_SHARED_SECRET")
_ORIGINS: Final = ("CORE_ORIGIN", "AI_BASE_URL", "BROWSER_WORKER_ORIGIN")


def config_problems(cfg: Config) -> list[str]:
    """Format problems in the running env, each naming the variable and the fix, never its value."""
    problems: list[str] = []
    if cfg.app_env not in APP_ENVS:
        problems.append("APP_ENV: must be one of " + ", ".join(sorted(APP_ENVS)))
    for name in _SECRETS:
        value = env(name)
        if value and len(value) < SECRET_MIN:
            problems.append(
                f"{name}: must be at least {SECRET_MIN} characters; set a longer secret"
            )
    for name in _ORIGINS:
        value = env(name)
        if not value:
            continue
        parts = urlsplit(value)
        schemes = {"https"} if cfg.app_env == "production" else {"https", "http"}
        scheme = "https" if cfg.app_env == "production" else "http(s)"
        if parts.scheme not in schemes or not parts.hostname:
            problems.append(f"{name}: must be an {scheme} URL with a host")
    raw = env("CHAT_MAX_OUTPUT_TOKENS")
    if raw and (not raw.isdigit() or not 256 <= int(raw) <= 65536):
        problems.append("CHAT_MAX_OUTPUT_TOKENS: must be a whole number from 256 to 65536")
    return problems


def check_config(cfg: Config) -> None:
    """Production reports problems and keeps running; everywhere else a bad value stops start-up."""
    problems = config_problems(cfg)
    if not problems:
        return
    if cfg.app_env != "production":
        raise RuntimeError("bad config: " + "; ".join(problems))
    import sentry_sdk
    for problem in problems:
        logger.error("config problem: %s", problem)
        sentry_sdk.capture_message(f"config problem: {problem}", level="error")
