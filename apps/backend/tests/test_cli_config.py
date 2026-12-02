"""Protected CLI defaults: validation, safe projection, and auth errors."""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import authentication
from app.clients.auth_service import AuthDataResponse, AuthServiceError
from app.core import config as config_module
from app.core.axon_safehouse import AxonSafehouseSettings
from app.core.cli_config import (
    CliPiConfig,
    CliTelemetryConfig,
    parse_cli_compaction,
    parse_cli_litellm_client,
    parse_cli_litellm_features,
    parse_cli_model_recommender,
    parse_cli_pi,
    parse_cli_telemetry,
    parse_cli_tui_default_model,
)
from app.core.config import ConfigurationError, get_settings
from app.core.web_search import WebSearchSettings
from app.routers.cli_config import router

POLICY = {
    "enabled": True,
    "endpoint": "/api/v1/otel",
    "protocol": "http/protobuf",
    "traceSampleRatio": 0.25,
    "metricExportIntervalMs": 20000,
    "batchScheduleDelayMs": 30000,
    "maxExportBatchSize": 1024,
    "maxQueueSize": 8192,
    "captureContent": True,
    "langfuse": False,
}


def test_config_uses_session_guard_and_only_allowlisted_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    seen = []

    class AuthClient:
        async def get_auth_data(self, authorization: str, grace_params: dict) -> AuthDataResponse:
            seen.append(authorization)
            return AuthDataResponse.model_validate(
                {
                    "auth_data": {
                        "user_id": 12,
                        "session_refresh_token": "rotated-secret",
                        "private": "not-public",
                    },
                    "response_headers": {},
                }
            )

    monkeypatch.setattr(authentication, "get_auth_service_client", lambda _request: AuthClient())
    app = FastAPI()
    app.include_router(router)
    web_search = WebSearchSettings()
    public_search = web_search.cli_config().model_dump(by_alias=True, mode="json", exclude_none=True)
    axon_safehouse = AxonSafehouseSettings()
    public_axon_safehouse = axon_safehouse.cli_config().model_dump(by_alias=True, mode="json", exclude_none=True)
    assert "allowLocalOptOut" not in public_axon_safehouse
    app.dependency_overrides[get_settings] = lambda: SimpleNamespace(
        axon_safehouse=axon_safehouse,
        cli_telemetry=CliTelemetryConfig.model_validate(POLICY),
        cli_pi=CliPiConfig.model_validate(
            {
                "codemodeEnabled": True,
                "litellmMcpEnabled": True,
                "defaultProvider": "litellm",
                "defaultModel": "openai/gpt-6.1-sol",
            }
        ),
        cli_compaction=parse_cli_compaction({"CLI_CLIENT_CONFIG": {"COMPACTION": {"ENABLED": False}}}),
        cli_session_naming=None,
        cli_model_recommender=parse_cli_model_recommender(
            {"CLI_CLIENT_CONFIG": {"MODEL_RECOMMENDER": {"AUTO_SELECT_MS": 10000}}}
        ),
        cli_litellm_client=parse_cli_litellm_client(
            {"CLI_CLIENT_CONFIG": {"LITELLM_CLIENT": {"DISCOVERY_TIMEOUT_MS": 0}}}
        ),
        cli_litellm_features=parse_cli_litellm_features(
            {"CLI_CLIENT_CONFIG": {"LITELLM_FEATURES": {"MCP_ENABLED": True, "BUDGET_ENABLED": True}}}
        ),
        cli_tui_default_model=parse_cli_tui_default_model(
            {
                "CLI_CLIENT_CONFIG": {
                    "TUI_DEFAULT_MODEL": {"PROVIDER": "litellm", "MODEL": "z-ai/glm-5.3", "THINKING_LEVEL": "max"}
                }
            }
        ),
        web_search=web_search,
        terminal_permissions=None,
    )
    client = TestClient(app)
    denied = client.get("/api/v1/cli/config")
    assert denied.status_code == 401
    assert denied.headers["cache-control"] == "no-store"
    response = client.get("/api/v1/cli/config", headers={"Authorization": "Bearer saved-secret"})
    assert seen == ["Bearer saved-secret"]
    assert response.json() == {
        "schemaVersion": 1,
        "axonSafehouse": public_axon_safehouse,
        "telemetry": POLICY,
        "pi": {
            "codemodeEnabled": True,
            "litellmMcpEnabled": True,
            "showCacheMissNotices": True,
            "defaultProvider": "litellm",
            "defaultModel": "openai/gpt-6.1-sol",
        },
        "webSearch": public_search,
        "compaction": {"enabled": False},
        "modelRecommender": {"autoSelectMs": 10000},
        "litellmClient": {"discoveryTimeoutMs": 0},
        "litellmFeatures": {"mcp": True, "skills": False, "budget": True},
        "tuiDefaultModel": {"provider": "litellm", "model": "z-ai/glm-5.3", "thinkingLevel": "max"},
    }
    assert len(response.content) < 16 * 1024
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-session-refresh-token"] == "rotated-secret"
    assert "secret" not in response.text
    app.dependency_overrides[get_settings] = lambda: SimpleNamespace(
        axon_safehouse=axon_safehouse,
        cli_telemetry=None,
        cli_pi=None,
        cli_compaction=None,
        cli_session_naming=None,
        cli_model_recommender=None,
        cli_litellm_client=None,
        cli_litellm_features=None,
        cli_tui_default_model=None,
        web_search=web_search,
        terminal_permissions=None,
    )
    assert client.get("/api/v1/cli/config", headers={"Authorization": "Bearer second-user"}).json() == {
        "schemaVersion": 1,
        "axonSafehouse": public_axon_safehouse,
        "webSearch": public_search,
    }


@pytest.mark.parametrize("allow_local_opt_out", [False, True])
def test_bootstrap_sends_local_opt_out_only_when_allowed(allow_local_opt_out: bool) -> None:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_settings] = lambda: SimpleNamespace(
        axon_safehouse=AxonSafehouseSettings.model_validate({"ALLOW_LOCAL_OPT_OUT": allow_local_opt_out})
    )
    response = TestClient(app).get("/api/v1/cli/config/axon-safehouse-bootstrap")
    assert response.status_code == 200
    policy = response.json()["axonSafehouse"]
    # Released CLIs reject unknown policy keys, so the default must keep the old shape.
    if allow_local_opt_out:
        assert policy["allowLocalOptOut"] is True
    else:
        assert "allowLocalOptOut" not in policy
    assert policy["required"] is True


def test_policy_grants_default_empty_and_are_always_sent() -> None:
    policy = AxonSafehouseSettings().cli_config().model_dump(by_alias=True, mode="json", exclude_none=True)
    assert policy["readPaths"] == []
    assert policy["writePaths"] == []
    configured = AxonSafehouseSettings.model_validate(
        {"READ_PATHS": ["~/shared-libs", "/opt/docs"], "WRITE_PATHS": ["~/.cache/tool"]}
    ).cli_config()
    assert configured.model_dump(by_alias=True, mode="json")["readPaths"] == ["~/shared-libs", "/opt/docs"]
    assert configured.model_dump(by_alias=True, mode="json")["writePaths"] == ["~/.cache/tool"]


@pytest.mark.parametrize(
    "section",
    [
        {"READ_PATHS": ["/"]},
        {"WRITE_PATHS": ["~/"]},
        {"WRITE_PATHS": ["~/work/.."]},
        {"READ_PATHS": ["relative/path"]},
        {"READ_PATHS": ["~/bad\npath"]},
        {"READ_PATHS": ["~/shared"], "WRITE_PATHS": ["~/shared/"]},
        {"WRITE_PATHS": ["~/.aws/cli"], "PROTECTED_PATHS": ["~/.aws"]},
        {"READ_PATHS": ["/opt"], "PROTECTED_PATHS": ["/opt/secrets"]},
        {"READ_PATHS": ["/x"] * 65},
    ],
)
def test_policy_grants_reject_unsafe_paths(section: dict) -> None:
    with pytest.raises(ValueError):
        AxonSafehouseSettings.model_validate(section)


def test_policy_grants_allow_siblings_of_protected_paths() -> None:
    settings = AxonSafehouseSettings.model_validate(
        {"READ_PATHS": ["~/.aws-docs", "/opt/docs"], "WRITE_PATHS": ["~/shared/out"], "PROTECTED_PATHS": ["~/.aws"]}
    )
    assert settings.read_paths == ["~/.aws-docs", "/opt/docs"]


@pytest.mark.parametrize("status", [401, 403, 503])
def test_auth_errors_are_safe_and_uncached(monkeypatch: pytest.MonkeyPatch, status: int) -> None:
    class AuthClient:
        async def get_auth_data(self, *_args: object) -> None:
            raise AuthServiceError("credential-secret", status_code=status)

    monkeypatch.setattr(authentication, "get_auth_service_client", lambda _request: AuthClient())
    app = FastAPI()
    app.include_router(router)
    response = TestClient(app).get("/api/v1/cli/config", headers={"Authorization": "Bearer secret"})
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    assert "secret" not in response.text


def settings_raw() -> dict:
    return {
        "DEBUG": False,
        "CLI_CLIENT_CONFIG": {
            "ALLOWED_TELEMETRY_ORIGINS": ["https://collector.example.test"],
            "PROXY": {
                "ENABLED": True,
                "UPSTREAM_URL": "https://collector.example.test/otlp",
                "HEADERS": {"Authorization": "Bearer collector-secret"},
            },
            "TELEMETRY": {
                "ENABLED": True,
                "ENDPOINT": POLICY["endpoint"],
                "PROTOCOL": "http/protobuf",
                "TRACE_SAMPLE_RATIO": 0.25,
                "METRIC_EXPORT_INTERVAL_MS": 20000,
                "BATCH_SCHEDULE_DELAY_MS": 30000,
                "MAX_EXPORT_BATCH_SIZE": 1024,
                "MAX_QUEUE_SIZE": 8192,
                "CAPTURE_CONTENT": True,
            },
        },
    }


def test_telemetry_source_is_explicit_and_optional() -> None:
    assert parse_cli_telemetry({}) is None
    assert parse_cli_telemetry({"CLI_CLIENT_CONFIG": {"TELEMETRY": None}}) is None
    config = parse_cli_telemetry(settings_raw())
    assert config is not None
    assert config.model_dump(by_alias=True) == POLICY
    assert parse_cli_telemetry({"CLI_CLIENT_CONFIG": {"TELEMETRY": {"ENABLED": False}}}).enabled is False


@pytest.mark.parametrize(
    "patch",
    [
        {"ENDPOINT": "http://collector.example.test"},
        {"ENDPOINT": "https://evil.test"},
        {"ENDPOINT": "https://user:secret@collector.example.test"},
        {"ENDPOINT": "https://collector.example.test?token=secret"},
        {"ENDPOINT": "https://collector.example.test#fragment"},
        {"ENDPOINT": None},
        {"TRACE_SAMPLE_RATIO": -1},
        {"TRACE_SAMPLE_RATIO": float("nan")},
        {"TRACE_SAMPLE_RATIO": True},
        {"METRIC_EXPORT_INTERVAL_MS": 1},
        {"BATCH_SCHEDULE_DELAY_MS": 99},
        {"BATCH_SCHEDULE_DELAY_MS": 60001},
        {"BATCH_SCHEDULE_DELAY_MS": "30000"},
        {"BATCH_SCHEDULE_DELAY_MS": True},
        {"BATCH_SCHEDULE_DELAY_MS": 1000.5},
        {"MAX_EXPORT_BATCH_SIZE": 0},
        {"MAX_EXPORT_BATCH_SIZE": 4097},
        {"MAX_EXPORT_BATCH_SIZE": None},
        {"MAX_EXPORT_BATCH_SIZE": True},
        {"MAX_EXPORT_BATCH_SIZE": "1024"},
        {"MAX_QUEUE_SIZE": 63},
        {"MAX_QUEUE_SIZE": 16385},
        {"MAX_QUEUE_SIZE": False},
        {"MAX_QUEUE_SIZE": "8192"},
        {"MAX_EXPORT_BATCH_SIZE": 1024, "MAX_QUEUE_SIZE": 512},
        {"PROTOCOL": "http/json"},
        {"HEADERS": "secret"},
        {"ENABLED": "true"},
    ],
)
def test_rejects_unsafe_or_unbounded_policy(patch: dict) -> None:
    raw = settings_raw()
    raw["CLI_CLIENT_CONFIG"]["TELEMETRY"].update(patch)
    with pytest.raises(ValueError):
        parse_cli_telemetry(raw)


def test_telemetry_batch_defaults_match_the_runtime() -> None:
    config = CliTelemetryConfig.model_validate({"enabled": True})
    assert config.batch_schedule_delay_ms == 1000
    assert config.max_export_batch_size == 256
    assert config.max_queue_size == 2048


@pytest.mark.parametrize("delay,batch,queue", [(100, 1, 64), (60000, 4096, 16384)])
def test_telemetry_accepts_batch_boundaries(delay: int, batch: int, queue: int) -> None:
    raw = settings_raw()
    raw["CLI_CLIENT_CONFIG"]["TELEMETRY"].update(
        {"BATCH_SCHEDULE_DELAY_MS": delay, "MAX_EXPORT_BATCH_SIZE": batch, "MAX_QUEUE_SIZE": queue}
    )
    config = parse_cli_telemetry(raw)
    assert config is not None
    assert config.batch_schedule_delay_ms == delay
    assert config.max_export_batch_size == batch
    assert config.max_queue_size == queue


def test_private_collector_does_not_become_the_public_endpoint() -> None:
    raw = settings_raw()
    raw["CLI_CLIENT_CONFIG"]["PROXY"]["UPSTREAM_URL"] = "http://localhost:4318"
    raw["CLI_CLIENT_CONFIG"]["ALLOWED_TELEMETRY_ORIGINS"] = ["http://localhost:4318"]
    assert parse_cli_telemetry(raw).endpoint == "/api/v1/otel"
    raw["CLI_CLIENT_CONFIG"]["ALLOWED_TELEMETRY_ORIGINS"] = []
    with pytest.raises(ValueError):
        parse_cli_telemetry(raw)


def test_template_has_explicit_disabled_telemetry_defaults() -> None:
    raw = json.loads((Path(__file__).resolve().parents[1] / "config_template.json").read_text())
    # The Vault config generator recurses into configured objects, so the
    # corresponding template must expose their keys rather than use null.
    assert raw["CLI_CLIENT_CONFIG"]["TELEMETRY"] == {
        "ENABLED": False,
        "ENDPOINT": "/api/v1/otel",
        "PROTOCOL": "http/protobuf",
        "TRACE_SAMPLE_RATIO": 1.0,
        "METRIC_EXPORT_INTERVAL_MS": 10000,
        "BATCH_SCHEDULE_DELAY_MS": 1000,
        "MAX_EXPORT_BATCH_SIZE": 256,
        "MAX_QUEUE_SIZE": 2048,
        "CAPTURE_CONTENT": False,
    }
    assert raw["CLI_CLIENT_CONFIG"]["PROXY"]["FORWARD_CONTENT"] is False
    assert raw["CLI_CLIENT_CONFIG"]["PROXY"]["LANGFUSE"]["ENABLED"] is False
    telemetry = parse_cli_telemetry(raw)
    assert telemetry is not None
    assert telemetry.enabled is False


def test_settings_loader_and_template_are_synchronized(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    raw = json.loads((Path(__file__).resolve().parents[1] / "config_template.json").read_text())
    assert raw["CLI_CLIENT_CONFIG"]["PI"] == {
        "CODEMODE_ENABLED": True,
        "SHOW_CACHE_MISS_NOTICES": True,
        "DEFAULT_PROVIDER": "",
        "DEFAULT_MODEL": "",
    }
    assert raw["CLI_CLIENT_CONFIG"]["LITELLM_FEATURES"] == {
        "MCP_ENABLED": True,
        "SKILLS_ENABLED": False,
        "BUDGET_ENABLED": False,
    }
    assert raw["CLI_CLIENT_CONFIG"]["TUI_DEFAULT_MODEL"] == {"PROVIDER": "", "MODEL": "", "THINKING_LEVEL": None}
    raw.update(settings_raw())
    raw["CLI_CLIENT_CONFIG"]["PI"] = {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True}
    (tmp_path / "config.json").write_text(json.dumps(raw))
    monkeypatch.setattr(config_module, "BASE_DIR", tmp_path)
    get_settings.cache_clear()
    try:
        assert get_settings().cli_telemetry.model_dump(by_alias=True) == POLICY
        assert get_settings().cli_pi.model_dump(by_alias=True, exclude_none=True) == {
            "codemodeEnabled": True,
            "litellmMcpEnabled": True,
            "showCacheMissNotices": True,
        }
        raw["CLI_CLIENT_CONFIG"]["TELEMETRY"]["ENDPOINT"] = "https://collector.example.test?token=private"
        (tmp_path / "config.json").write_text(json.dumps(raw))
        get_settings.cache_clear()
        with pytest.raises(ConfigurationError, match="CLI_CLIENT_CONFIG") as error:
            get_settings()
        assert "private" not in str(error.value)
    finally:
        get_settings.cache_clear()


def test_pi_defaults_are_explicit_and_optional() -> None:
    for raw in [{}, {"CLI_CLIENT_CONFIG": {}}, {"CLI_CLIENT_CONFIG": {"PI": None}}]:
        assert parse_cli_pi(raw) is None
    for codemode_enabled in [True, False]:
        for litellm_mcp_enabled in [True, False]:
            defaults = parse_cli_pi(
                {
                    "CLI_CLIENT_CONFIG": {
                        "PI": {
                            "CODEMODE_ENABLED": codemode_enabled,
                            "LITELLM_MCP_ENABLED": litellm_mcp_enabled,
                        }
                    }
                }
            )
            assert defaults is not None
            assert defaults.model_dump(by_alias=True, exclude_none=True) == {
                "codemodeEnabled": codemode_enabled,
                "litellmMcpEnabled": litellm_mcp_enabled,
                "showCacheMissNotices": True,
            }


@pytest.mark.parametrize("enabled", [True, False])
def test_pi_cache_notice_defaults_project_explicit_booleans(enabled: bool) -> None:
    defaults = parse_cli_pi(
        {
            "CLI_CLIENT_CONFIG": {
                "PI": {
                    "CODEMODE_ENABLED": True,
                    "LITELLM_MCP_ENABLED": False,
                    "SHOW_CACHE_MISS_NOTICES": enabled,
                }
            }
        }
    )
    assert defaults is not None
    assert defaults.model_dump(by_alias=True, exclude_none=True) == {
        "codemodeEnabled": True,
        "litellmMcpEnabled": False,
        "showCacheMissNotices": enabled,
    }


def test_litellm_features_project_with_legacy_mcp_fallback() -> None:
    def parse(pi: dict[str, object] | None, features: dict[str, object] | None) -> dict[str, object] | None:
        section: dict[str, object] = {}
        if pi is not None:
            section["PI"] = {"CODEMODE_ENABLED": True, **pi}
        if features is not None:
            section["LITELLM_FEATURES"] = features
        parsed = parse_cli_litellm_features({"CLI_CLIENT_CONFIG": section})
        return parsed.model_dump(by_alias=True) if parsed else None

    assert parse({}, None) is None
    assert parse(None, {}) == {"mcp": False, "skills": False, "budget": False}
    assert parse(None, {"MCP_ENABLED": True, "SKILLS_ENABLED": None, "BUDGET_ENABLED": True}) == {
        "mcp": True,
        "skills": False,
        "budget": True,
    }
    # The deprecated PI key still configures MCP, alone or agreeing with the new section.
    assert parse({"LITELLM_MCP_ENABLED": True}, None) == {"mcp": True, "skills": False, "budget": False}
    assert parse({"LITELLM_MCP_ENABLED": True}, {"SKILLS_ENABLED": True}) == {
        "mcp": True,
        "skills": True,
        "budget": False,
    }
    assert parse({"LITELLM_MCP_ENABLED": False}, {"MCP_ENABLED": False}) == {
        "mcp": False,
        "skills": False,
        "budget": False,
    }


@pytest.mark.parametrize(
    "section",
    [
        {"LITELLM_FEATURES": []},
        {"LITELLM_FEATURES": {"MCP_ENABLED": True, "SHELL": True}},
        {"LITELLM_FEATURES": {"SKILLS_ENABLED": "true"}},
        {"LITELLM_FEATURES": {"BUDGET_ENABLED": 1}},
        {"LITELLM_FEATURES": {"MCP_ENABLED": True}, "PI": {"LITELLM_MCP_ENABLED": False}},
        {"LITELLM_FEATURES": {"MCP_ENABLED": 1}, "PI": {"LITELLM_MCP_ENABLED": True}},
        {"PI": {"LITELLM_MCP_ENABLED": "true"}},
    ],
)
def test_litellm_features_reject_invalid_or_conflicting_switches(section: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        parse_cli_litellm_features({"CLI_CLIENT_CONFIG": section})


def test_pi_projects_mcp_from_litellm_features_for_older_clients() -> None:
    for mcp in [True, False]:
        defaults = parse_cli_pi(
            {"CLI_CLIENT_CONFIG": {"PI": {"CODEMODE_ENABLED": True}, "LITELLM_FEATURES": {"MCP_ENABLED": mcp}}}
        )
        assert defaults is not None
        assert defaults.model_dump(by_alias=True, exclude_none=True) == {
            "codemodeEnabled": True,
            "litellmMcpEnabled": mcp,
            "showCacheMissNotices": True,
        }
    defaults = parse_cli_pi({"CLI_CLIENT_CONFIG": {"PI": {"CODEMODE_ENABLED": True}}})
    assert defaults is not None
    assert defaults.litellm_mcp_enabled is False


def test_tui_default_model_is_optional_and_thinking_level_is_optional() -> None:
    def parse(section: object) -> dict[str, object] | None:
        parsed = parse_cli_tui_default_model({"CLI_CLIENT_CONFIG": {"TUI_DEFAULT_MODEL": section}})
        return parsed.model_dump(by_alias=True, exclude_none=True) if parsed else None

    assert parse_cli_tui_default_model({"CLI_CLIENT_CONFIG": {}}) is None
    assert parse(None) is None
    assert parse({}) is None
    assert parse({"PROVIDER": "", "MODEL": "", "THINKING_LEVEL": None}) is None
    assert parse({"PROVIDER": "litellm", "MODEL": "z-ai/glm-5.3"}) == {"provider": "litellm", "model": "z-ai/glm-5.3"}
    for level in ["off", "minimal", "low", "medium", "high", "xhigh", "max"]:
        assert parse({"PROVIDER": "litellm", "MODEL": "z-ai/glm-5.3", "THINKING_LEVEL": level}) == {
            "provider": "litellm",
            "model": "z-ai/glm-5.3",
            "thinkingLevel": level,
        }


@pytest.mark.parametrize(
    "section",
    [
        [],
        {"PROVIDER": "litellm"},
        {"MODEL": "z-ai/glm-5.3"},
        {"THINKING_LEVEL": "max"},
        {"PROVIDER": "litellm", "MODEL": "z-ai/glm-5.3", "THINKING_LEVEL": "ultra"},
        {"PROVIDER": "litellm", "MODEL": "z-ai/glm-5.3", "THINKING_LEVEL": 1},
        {"PROVIDER": "litellm", "MODEL": " z-ai/glm-5.3"},
        {"PROVIDER": "litellm", "MODEL": "z-ai/glm\n5.3"},
        {"PROVIDER": "litellm", "MODEL": 5},
        {"PROVIDER": "litellm", "MODEL": "z-ai/glm-5.3", "PERSIST": True},
    ],
)
def test_tui_default_model_rejects_invalid_values(section: object) -> None:
    with pytest.raises(ValueError):
        parse_cli_tui_default_model({"CLI_CLIENT_CONFIG": {"TUI_DEFAULT_MODEL": section}})


def test_settings_loader_rejects_invalid_tui_default_model_safely(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw = json.loads((Path(__file__).resolve().parents[1] / "config_template.json").read_text())
    raw.update(settings_raw())
    raw["CLI_CLIENT_CONFIG"]["TUI_DEFAULT_MODEL"] = {"PROVIDER": "litellm", "MODEL": "private-secret\n"}
    (tmp_path / "config.json").write_text(json.dumps(raw))
    monkeypatch.setattr(config_module, "BASE_DIR", tmp_path)
    get_settings.cache_clear()
    try:
        with pytest.raises(ConfigurationError, match="CLI_CLIENT_CONFIG.TUI_DEFAULT_MODEL") as error:
            get_settings()
        assert "private-secret" not in str(error.value)
    finally:
        get_settings.cache_clear()


@pytest.mark.parametrize("value", [None, "true", 0, 1, [], {}])
def test_pi_cache_notice_defaults_reject_non_booleans(value: object) -> None:
    with pytest.raises(ValueError):
        parse_cli_pi(
            {
                "CLI_CLIENT_CONFIG": {
                    "PI": {
                        "CODEMODE_ENABLED": True,
                        "LITELLM_MCP_ENABLED": False,
                        "SHOW_CACHE_MISS_NOTICES": value,
                    }
                }
            }
        )


def test_pi_default_model_is_managed_only_when_set() -> None:
    base = {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": False}
    for unset in [None, ""]:
        defaults = parse_cli_pi(
            {"CLI_CLIENT_CONFIG": {"PI": {**base, "DEFAULT_PROVIDER": unset, "DEFAULT_MODEL": unset}}}
        )
        assert defaults is not None
        assert defaults.model_dump(by_alias=True, exclude_none=True) == {
            "codemodeEnabled": True,
            "litellmMcpEnabled": False,
            "showCacheMissNotices": True,
        }
    defaults = parse_cli_pi(
        {"CLI_CLIENT_CONFIG": {"PI": {**base, "DEFAULT_PROVIDER": "litellm", "DEFAULT_MODEL": "openai/gpt-6.1-sol"}}}
    )
    assert defaults is not None
    assert defaults.model_dump(by_alias=True, exclude_none=True) == {
        "codemodeEnabled": True,
        "litellmMcpEnabled": False,
        "showCacheMissNotices": True,
        "defaultProvider": "litellm",
        "defaultModel": "openai/gpt-6.1-sol",
    }


@pytest.mark.parametrize(
    "pi",
    [
        {},
        True,
        [],
        {"LITELLM_MCP_ENABLED": True},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": "true"},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": 1},
        {"CODEMODE_ENABLED": "true", "LITELLM_MCP_ENABLED": True},
        {"CODEMODE_ENABLED": 1, "LITELLM_MCP_ENABLED": True},
        {"CODEMODE_ENABLED": None, "LITELLM_MCP_ENABLED": True},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "INLINE_BUDGET": 3000},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "SHELL_COMMAND_PREFIX": "private-secret"},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "DEFAULT_PROVIDER": "litellm"},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "DEFAULT_MODEL": "openai/gpt-6.1-sol"},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "DEFAULT_PROVIDER": "", "DEFAULT_MODEL": "x/y"},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "DEFAULT_PROVIDER": " litellm", "DEFAULT_MODEL": "x/y"},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "DEFAULT_PROVIDER": "litellm", "DEFAULT_MODEL": "x\ny"},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "DEFAULT_PROVIDER": "litellm", "DEFAULT_MODEL": 1},
        {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": True, "DEFAULT_PROVIDER": "a" * 257, "DEFAULT_MODEL": "x/y"},
    ],
)
def test_rejects_invalid_or_unapproved_pi_defaults(pi: object) -> None:
    with pytest.raises(ValueError):
        parse_cli_pi({"CLI_CLIENT_CONFIG": {"PI": pi}})


def test_settings_loader_rejects_invalid_pi_defaults_safely(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    raw = json.loads((Path(__file__).resolve().parents[1] / "config_template.json").read_text())
    raw["CLI_CLIENT_CONFIG"]["PI"] = {"CODEMODE_ENABLED": True, "LITELLM_MCP_ENABLED": "private-secret"}
    (tmp_path / "config.json").write_text(json.dumps(raw))
    monkeypatch.setattr(config_module, "BASE_DIR", tmp_path)
    get_settings.cache_clear()
    try:
        # The deprecated PI.LITELLM_MCP_ENABLED is validated with LITELLM_FEATURES.
        with pytest.raises(ConfigurationError, match="CLI_CLIENT_CONFIG.LITELLM_FEATURES") as error:
            get_settings()
        assert "private-secret" not in str(error.value)
    finally:
        get_settings.cache_clear()
