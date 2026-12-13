import pytest

from app.config import Config, load_config, require_core_notify


def test_app_env_defaults_to_production(monkeypatch):
    # A host that forgets APP_ENV must not accept DEV_AUTH_TOKEN.
    monkeypatch.delenv("APP_ENV", raising=False)
    assert load_config().app_env == "production"
    assert Config().app_env == "production"


def test_app_env_development_is_explicit(monkeypatch):
    monkeypatch.setenv("APP_ENV", "development")
    assert load_config().app_env == "development"


def test_chat_max_output_tokens_default_and_override(monkeypatch):
    monkeypatch.delenv("CHAT_MAX_OUTPUT_TOKENS", raising=False)
    assert load_config().chat_max_output_tokens == 8192
    monkeypatch.setenv("CHAT_MAX_OUTPUT_TOKENS", "4096")
    assert load_config().chat_max_output_tokens == 4096


def test_managed_key_comes_from_openrouter_only(monkeypatch):
    monkeypatch.setenv("OPENROUTER_API_KEY", "router-key")
    assert load_config().managed_ai_key == "router-key"


def test_missing_openrouter_key_leaves_managed_ai_unconfigured(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    assert load_config().managed_ai_key == ""


def test_bad_dev_user_id_and_experiments_fall_back(monkeypatch):
    monkeypatch.setenv("DEV_USER_ID", "nope")
    monkeypatch.setenv("EXPERIMENTS", '{"not": "a list"}')
    cfg = load_config()
    assert str(cfg.dev_user_id) == "00000000-0000-4000-8000-000000000001"
    assert cfg.experiments == []


def test_production_requires_core_notify_env(monkeypatch):
    monkeypatch.delenv("CORE_ORIGIN", raising=False)
    monkeypatch.delenv("INTERNAL_API_SECRET", raising=False)
    monkeypatch.delenv("INTERNAL_JOB_TOKEN", raising=False)
    ready = Config(app_env="production", core_origin="http://core", internal_api_secret="s")
    with pytest.raises(RuntimeError, match="INTERNAL_JOB_TOKEN"):
        require_core_notify(ready)
    require_core_notify(Config(app_env="development"))
    monkeypatch.setenv("INTERNAL_JOB_TOKEN", "x")
    require_core_notify(ready)
    with pytest.raises(RuntimeError, match="CORE_ORIGIN, INTERNAL_API_SECRET"):
        require_core_notify(Config(app_env="production"))


def test_missing_core_env_warns_once(monkeypatch, caplog):
    from app.queue import worker

    monkeypatch.delenv("CORE_ORIGIN", raising=False)
    monkeypatch.setattr(worker, "_warned_core_missing", False)
    assert worker.core_from_env() is None
    assert worker.core_from_env() is None
    assert sum("ai-done notifications are skipped" in r.message for r in caplog.records) == 1


def test_missing_internal_api_secret_skips_core(monkeypatch, caplog):
    from app.queue import worker

    monkeypatch.setenv("CORE_ORIGIN", "http://core")
    monkeypatch.setenv("INTERNAL_JOB_TOKEN", "x")
    monkeypatch.delenv("INTERNAL_API_SECRET", raising=False)
    monkeypatch.setattr(worker, "_warned_core_missing", False)
    assert worker.core_from_env() is None
    assert any("INTERNAL_API_SECRET" in r.message for r in caplog.records)
