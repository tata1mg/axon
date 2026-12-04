"""PROXY.LANGFUSE, PROXY.FORWARD_CONTENT and TELEMETRY.CAPTURE_CONTENT validation and projection."""

import asyncio
import json
import logging
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI

from app.core import config as config_module
from app.core.cli_config import (
    CliTelemetryConfig,
    LangfuseSettings,
    OtelProxySettings,
    parse_cli_telemetry,
    parse_otel_proxy,
)
from app.core.config import ConfigurationError, get_settings
from app.proxies import otel
from tests.test_cli_config import settings_raw

LANGFUSE = {
    "ENABLED": True,
    "BASE_URL": "https://langfuse.example.test/prefix/",
    "PUBLIC_KEY": "pk-lf-public",
    "SECRET_KEY": "sk-lf-never-log-this",
}


def raw_with(langfuse: object = None, **proxy: object) -> dict:
    raw = settings_raw()
    if langfuse is not None:
        raw["CLI_CLIENT_CONFIG"]["PROXY"]["LANGFUSE"] = langfuse
    raw["CLI_CLIENT_CONFIG"]["PROXY"].update(proxy)
    return raw


def test_langfuse_settings_and_defaults() -> None:
    settings = parse_otel_proxy(raw_with({**LANGFUSE, "ENVIRONMENT": "production"}))
    assert settings is not None
    assert settings.forward_content is False
    assert settings.langfuse == LangfuseSettings(
        base_url="https://langfuse.example.test/prefix",
        public_key="pk-lf-public",
        secret_key="sk-lf-never-log-this",
        environment="production",
        max_queue_spans=10000,
        max_batch_spans=500,
        flush_interval_ms=1000,
        request_timeout_seconds=10,
    )
    custom = parse_otel_proxy(
        raw_with(
            {
                **LANGFUSE,
                "MAX_QUEUE_SPANS": 100,
                "MAX_BATCH_SPANS": 5000,
                "FLUSH_INTERVAL_MS": 60000,
                "REQUEST_TIMEOUT_SECONDS": 1,
            },
            FORWARD_CONTENT=True,
        )
    )
    assert custom.forward_content is True
    assert (custom.langfuse.max_queue_spans, custom.langfuse.max_batch_spans) == (100, 5000)
    assert (custom.langfuse.flush_interval_ms, custom.langfuse.request_timeout_seconds) == (60000, 1)
    assert custom.langfuse.environment is None


@pytest.mark.parametrize(
    "url,expected",
    [
        ("https://cloud.langfuse.com", "https://cloud.langfuse.com"),
        ("https://langfuse.internal:8443/", "https://langfuse.internal:8443"),
        ("http://localhost:3000", "http://localhost:3000"),
        ("http://127.0.0.1:3000/lf/", "http://127.0.0.1:3000/lf"),
        ("http://[::1]:3000", "http://[::1]:3000"),
    ],
)
def test_langfuse_url_accepts_https_and_loopback_http(url: str, expected: str) -> None:
    assert parse_otel_proxy(raw_with({**LANGFUSE, "BASE_URL": url})).langfuse.base_url == expected


@pytest.mark.parametrize("langfuse", [None, {"ENABLED": False}, {"ENABLED": False, "BASE_URL": "", "SECRET_KEY": ""}])
def test_langfuse_absent_null_or_disabled_is_off(langfuse: object) -> None:
    raw = settings_raw()
    raw["CLI_CLIENT_CONFIG"]["PROXY"]["LANGFUSE"] = langfuse
    assert parse_otel_proxy(raw).langfuse is None
    assert parse_otel_proxy(settings_raw()).langfuse is None


@pytest.mark.parametrize(
    "patch",
    [
        {"ENABLED": "true"},
        {"EXTRA": 1},
        {"BASE_URL": None},
        {"BASE_URL": ""},
        {"BASE_URL": "http://langfuse.example.test"},
        {"BASE_URL": "ftp://langfuse.example.test"},
        {"BASE_URL": "https://user:sk-lf-never-log-this@langfuse.example.test"},
        {"BASE_URL": "https://langfuse.example.test?key=sk-lf-never-log-this"},
        {"BASE_URL": "https://langfuse.example.test#fragment"},
        {"BASE_URL": "https://langfuse.example.test/a b"},
        {"BASE_URL": "https://:0"},
        {"PUBLIC_KEY": ""},
        {"PUBLIC_KEY": None},
        {"SECRET_KEY": ""},
        {"SECRET_KEY": 5},
        {"SECRET_KEY": "secret\r\nX-Inject: x"},
        {"ENVIRONMENT": "langfuse-prod"},
        {"ENVIRONMENT": "Production"},
        {"ENVIRONMENT": "prod\n"},
        {"ENVIRONMENT": ""},
        {"ENVIRONMENT": "a" * 41},
        {"ENVIRONMENT": 1},
        {"MAX_QUEUE_SPANS": 99},
        {"MAX_QUEUE_SPANS": 1_000_001},
        {"MAX_QUEUE_SPANS": True},
        {"MAX_QUEUE_SPANS": "10000"},
        {"MAX_BATCH_SPANS": 0},
        {"MAX_BATCH_SPANS": 5001},
        {"FLUSH_INTERVAL_MS": 99},
        {"FLUSH_INTERVAL_MS": 60001},
        {"FLUSH_INTERVAL_MS": 1000.0},
        {"REQUEST_TIMEOUT_SECONDS": 0},
        {"REQUEST_TIMEOUT_SECONDS": 61},
        {"REQUEST_TIMEOUT_SECONDS": False},
    ],
)
def test_invalid_langfuse_settings(patch: dict) -> None:
    langfuse = {**LANGFUSE, **patch}
    for key in [key for key, value in patch.items() if value is None]:
        langfuse.pop(key)
    with pytest.raises(ValueError):
        parse_otel_proxy(raw_with(langfuse))


@pytest.mark.parametrize("langfuse", ["enabled", [], True])
def test_langfuse_section_must_be_an_object(langfuse: object) -> None:
    with pytest.raises(ValueError):
        parse_otel_proxy(raw_with(langfuse))


@pytest.mark.parametrize("value", ["true", 1, None])
def test_forward_content_is_a_strict_boolean(value: object) -> None:
    with pytest.raises(ValueError):
        parse_otel_proxy(raw_with(FORWARD_CONTENT=value))


def test_secrets_are_not_in_repr() -> None:
    settings = parse_otel_proxy(raw_with(LANGFUSE))
    assert "sk-lf-never-log-this" not in repr(settings)
    assert "sk-lf-never-log-this" not in repr(settings.langfuse)
    assert "collector-secret" not in repr(settings)


def test_langfuse_flag_is_derived_from_the_proxy_and_not_settable() -> None:
    assert parse_cli_telemetry(settings_raw()).langfuse is False
    assert parse_cli_telemetry(raw_with(LANGFUSE)).langfuse is True
    assert parse_cli_telemetry(raw_with({**LANGFUSE, "ENABLED": False})).langfuse is False
    disabled_proxy = raw_with(LANGFUSE, ENABLED=False)
    disabled_proxy["CLI_CLIENT_CONFIG"]["TELEMETRY"] = {"ENABLED": False}
    assert parse_cli_telemetry(disabled_proxy).langfuse is False
    raw = raw_with(LANGFUSE)
    raw["CLI_CLIENT_CONFIG"]["TELEMETRY"]["LANGFUSE"] = False
    with pytest.raises(ValueError):
        parse_cli_telemetry(raw)


def test_capture_content_defaults_off_and_is_strict() -> None:
    assert CliTelemetryConfig.model_validate({"enabled": True}).capture_content is False
    raw = settings_raw()
    raw["CLI_CLIENT_CONFIG"]["TELEMETRY"]["CAPTURE_CONTENT"] = False
    config = parse_cli_telemetry(raw)
    assert config.model_dump(by_alias=True)["captureContent"] is False
    for value in ["true", 1, None]:
        raw["CLI_CLIENT_CONFIG"]["TELEMETRY"]["CAPTURE_CONTENT"] = value
        with pytest.raises(ValueError):
            parse_cli_telemetry(raw)


def test_template_langfuse_defaults_parse_as_disabled() -> None:
    raw = json.loads((Path(__file__).resolve().parents[1] / "config_template.json").read_text())
    proxy = raw["CLI_CLIENT_CONFIG"]["PROXY"]
    assert proxy["LANGFUSE"] == {
        "ENABLED": False,
        "BASE_URL": "",
        "PUBLIC_KEY": "",
        "SECRET_KEY": "",
        "ENVIRONMENT": None,
        "MAX_QUEUE_SPANS": 10000,
        "MAX_BATCH_SPANS": 500,
        "FLUSH_INTERVAL_MS": 1000,
        "REQUEST_TIMEOUT_SECONDS": 10,
    }
    # The template's proxy is disabled; enabling only the proxy must leave Langfuse off.
    raw["CLI_CLIENT_CONFIG"]["ALLOWED_TELEMETRY_ORIGINS"] = ["https://collector.example.test"]
    proxy.update(ENABLED=True, UPSTREAM_URL="https://collector.example.test")
    settings = parse_otel_proxy(raw)
    assert settings.langfuse is None
    assert settings.forward_content is False
    assert parse_cli_telemetry(raw).model_dump(by_alias=True)["captureContent"] is False
    proxy["LANGFUSE"].update(LANGFUSE)
    assert parse_otel_proxy(raw).langfuse.public_key == "pk-lf-public"


def test_invalid_langfuse_is_a_configuration_error_without_secrets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw = json.loads((Path(__file__).resolve().parents[1] / "config_template.json").read_text())
    raw.update(raw_with({**LANGFUSE, "BASE_URL": "https://user:sk-lf-never-log-this@langfuse.example.test"}))
    (tmp_path / "config.json").write_text(json.dumps(raw))
    monkeypatch.setattr(config_module, "BASE_DIR", tmp_path)
    get_settings.cache_clear()
    try:
        with pytest.raises(ConfigurationError, match="CLI_CLIENT_CONFIG") as error:
            get_settings()
        assert "sk-lf" not in str(error.value)
        assert error.value.__cause__ is None
    finally:
        get_settings.cache_clear()


@pytest.mark.parametrize("ratio,warned", [(0.5, True), (1, False)])
def test_partial_sampling_warns_at_startup(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, ratio: float, warned: bool
) -> None:
    caplog.set_level(logging.WARNING, logger="app.proxies.otel")
    langfuse = LangfuseSettings("https://langfuse.example.test", "pk-lf-public", "sk-lf-never-log-this")
    proxy = OtelProxySettings("https://collector.test", {}, langfuse=langfuse)
    telemetry = CliTelemetryConfig.model_validate({"enabled": True, "traceSampleRatio": ratio})

    monkeypatch.setattr(otel, "get_settings", lambda: SimpleNamespace(otel_proxy=proxy, cli_telemetry=telemetry))

    async def run() -> None:
        app = FastAPI()
        await otel.initialize_otel_proxy(app)
        exporter = app.state.otel_proxy.langfuse
        assert exporter is not None and exporter.url == "https://langfuse.example.test/api/public/otel/v1/traces"
        await otel.close_otel_proxy(app)
        assert app.state.otel_proxy is None
        assert exporter.client.is_closed

    asyncio.run(run())
    messages = [record.getMessage() for record in caplog.records if record.name == "app.proxies.otel"]
    assert bool([message for message in messages if "gaps" in message]) is warned
    assert all("sk-lf" not in message for message in messages)
