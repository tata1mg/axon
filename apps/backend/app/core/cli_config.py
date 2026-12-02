"""Validated CLI defaults and telemetry for our authenticated config endpoint."""

import math
import re
from dataclasses import dataclass, field
from typing import Annotated, Literal, TypeVar
from urllib.parse import urlsplit

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, field_validator, model_validator

OTEL_PROXY_PATH = "/api/v1/otel"


class CliTelemetryConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    enabled: bool = Field(strict=True)
    endpoint: Literal["/api/v1/otel"] = OTEL_PROXY_PATH
    protocol: Literal["http/protobuf"] = "http/protobuf"
    trace_sample_ratio: float = Field(default=1, alias="traceSampleRatio", ge=0, le=1, strict=True, allow_inf_nan=False)
    metric_export_interval_ms: int = Field(
        default=10000, alias="metricExportIntervalMs", ge=1000, le=300000, strict=True
    )
    batch_schedule_delay_ms: int = Field(default=1000, alias="batchScheduleDelayMs", ge=100, le=60000, strict=True)
    max_export_batch_size: int = Field(default=256, alias="maxExportBatchSize", ge=1, le=4096, strict=True)
    max_queue_size: int = Field(default=2048, alias="maxQueueSize", ge=64, le=16384, strict=True)
    # Tells the CLI to attach prompt/tool content attributes to agent and tool spans.
    capture_content: bool = Field(default=False, alias="captureContent", strict=True)
    # Derived from PROXY.LANGFUSE, never set under TELEMETRY: the CLI links LiteLLM's Langfuse
    # generations to the agent/tool spans the proxy translates.
    langfuse: bool = Field(default=False, strict=True)

    @model_validator(mode="after")
    def validate_batch_capacity(self) -> "CliTelemetryConfig":
        if self.max_export_batch_size > self.max_queue_size:
            raise ValueError("Telemetry batch size must not exceed queue size")
        return self


class CliPiConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    codemode_enabled: bool = Field(alias="codemodeEnabled", strict=True)
    # Projected from LITELLM_FEATURES for CLI 1.0.x, which requires it; newer CLIs read litellmFeatures.
    litellm_mcp_enabled: bool = Field(alias="litellmMcpEnabled", strict=True)
    show_cache_miss_notices: bool = Field(default=True, alias="showCacheMissNotices", strict=True)
    # Pi only uses a saved default when both are set, so they are managed as a pair.
    default_provider: str | None = Field(default=None, alias="defaultProvider", strict=True, max_length=256)
    default_model: str | None = Field(default=None, alias="defaultModel", strict=True, max_length=256)

    @field_validator("default_provider", "default_model", mode="before")
    @classmethod
    def unmanaged_when_empty(cls, value: object) -> object:
        return None if value == "" else value

    @field_validator("default_provider", "default_model")
    @classmethod
    def setting_text(cls, value: str | None) -> str | None:
        if value is not None and (
            value != value.strip(_JS_WHITESPACE) or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value)
        ):
            raise ValueError("Expected trimmed text without control characters")
        return value

    @model_validator(mode="after")
    def default_model_pair(self) -> "CliPiConfig":
        if (self.default_provider is None) != (self.default_model is None):
            raise ValueError("DEFAULT_PROVIDER and DEFAULT_MODEL must be set together")
        return self


def parse_cli_pi(raw: dict[str, object]) -> CliPiConfig | None:
    """An absent/null PI section leaves existing local Pi defaults unchanged."""
    section = raw.get("CLI_CLIENT_CONFIG")
    if section is None:
        return None
    if not isinstance(section, dict):
        raise ValueError("CLI_CLIENT_CONFIG must be an object")
    pi = section.get("PI")
    if pi is None:
        return None
    if not isinstance(pi, dict) or set(pi) - {
        "CODEMODE_ENABLED",
        # Deprecated: LITELLM_FEATURES.MCP_ENABLED replaces it.
        "LITELLM_MCP_ENABLED",
        "SHOW_CACHE_MISS_NOTICES",
        "DEFAULT_PROVIDER",
        "DEFAULT_MODEL",
    }:
        raise ValueError("PI must contain only supported Pi defaults")
    return CliPiConfig.model_validate(
        {
            "codemodeEnabled": pi.get("CODEMODE_ENABLED"),
            "litellmMcpEnabled": features.mcp if (features := parse_cli_litellm_features(raw)) else False,
            "showCacheMissNotices": pi.get("SHOW_CACHE_MISS_NOTICES", True),
            "defaultProvider": pi.get("DEFAULT_PROVIDER"),
            "defaultModel": pi.get("DEFAULT_MODEL"),
        }
    )


class CliLiteLLMFeaturesConfig(BaseModel):
    """pi-provider-litellm's optional features; the CLI passes them to Pi as LITELLM_ENABLE_*."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    mcp: bool = Field(strict=True)
    skills: bool = Field(strict=True)
    budget: bool = Field(strict=True)


_LITELLM_FEATURE_KEYS = {"MCP_ENABLED": "mcp", "SKILLS_ENABLED": "skills", "BUDGET_ENABLED": "budget"}


def parse_cli_litellm_features(raw: dict[str, object]) -> CliLiteLLMFeaturesConfig | None:
    """LITELLM_FEATURES, with the deprecated PI.LITELLM_MCP_ENABLED as the MCP fallback.

    Omitted or null switches are off. Neither source configured means no section, so clients keep
    their own fallback (every feature off).
    """
    section = raw.get("CLI_CLIENT_CONFIG")
    if section is None:
        return None
    if not isinstance(section, dict):
        raise ValueError("CLI_CLIENT_CONFIG must be an object")
    features = section.get("LITELLM_FEATURES")
    pi = section.get("PI")
    legacy_mcp = pi.get("LITELLM_MCP_ENABLED") if isinstance(pi, dict) else None
    if features is None and legacy_mcp is None:
        return None
    if features is None:
        features = {}
    if not isinstance(features, dict) or set(features) - set(_LITELLM_FEATURE_KEYS):
        raise ValueError("LITELLM_FEATURES must contain only supported features")
    values = {name: features.get(key) for key, name in _LITELLM_FEATURE_KEYS.items()}
    if legacy_mcp is not None:
        if values["mcp"] is None:
            values["mcp"] = legacy_mcp
        elif values["mcp"] != legacy_mcp or type(values["mcp"]) is not type(legacy_mcp):
            raise ValueError("PI.LITELLM_MCP_ENABLED conflicts with LITELLM_FEATURES.MCP_ENABLED")
    return CliLiteLLMFeaturesConfig.model_validate(
        {name: False if value is None else value for name, value in values.items()}
    )


CliThinkingLevel = Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"]


class CliTuiDefaultModelConfig(BaseModel):
    """The model a new interactive session starts with while the user has no saved Pi default."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    provider: str = Field(strict=True, min_length=1, max_length=256)
    model: str = Field(strict=True, min_length=1, max_length=256)
    thinking_level: CliThinkingLevel | None = Field(default=None, alias="thinkingLevel")

    @field_validator("provider", "model")
    @classmethod
    def setting_text(cls, value: str) -> str:
        if value != value.strip(_JS_WHITESPACE) or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value):
            raise ValueError("Expected trimmed text without control characters")
        return value


def parse_cli_tui_default_model(raw: dict[str, object]) -> CliTuiDefaultModelConfig | None:
    """TUI_DEFAULT_MODEL. Empty or null PROVIDER and MODEL leave Pi's own initial model choice."""
    section = raw.get("CLI_CLIENT_CONFIG")
    if section is None:
        return None
    if not isinstance(section, dict):
        raise ValueError("CLI_CLIENT_CONFIG must be an object")
    default = section.get("TUI_DEFAULT_MODEL")
    if default is None:
        return None
    if not isinstance(default, dict) or set(default) - {"PROVIDER", "MODEL", "THINKING_LEVEL"}:
        raise ValueError("TUI_DEFAULT_MODEL must contain only PROVIDER, MODEL and THINKING_LEVEL")
    provider, model, thinking_level = (
        None if (value := default.get(key)) == "" else value for key in ("PROVIDER", "MODEL", "THINKING_LEVEL")
    )
    if provider is None and model is None:
        if thinking_level is not None:
            raise ValueError("TUI_DEFAULT_MODEL.THINKING_LEVEL requires PROVIDER and MODEL")
        return None
    return CliTuiDefaultModelConfig.model_validate(
        {"provider": provider, "model": model, "thinkingLevel": thinking_level}
    )


def _json_integer(value: object) -> int:
    # JSON 1 and 1.0 have identical semantics in JavaScript. Never coerce strings/bools.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Expected an integral JSON number")
    if isinstance(value, float) and (not math.isfinite(value) or not value.is_integer()):
        raise ValueError("Expected an integral JSON number")
    return int(value)


# Match JavaScript String.trim(), including BOM but excluding non-whitespace controls.
_JS_WHITESPACE = " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

PositiveInteger = Annotated[int, Field(strict=True, ge=1, le=2147483647), BeforeValidator(_json_integer)]
Countdown = Annotated[int, Field(strict=True, ge=1, le=300000), BeforeValidator(_json_integer)]
DiscoveryTimeout = Annotated[int, Field(strict=True, ge=0, le=300000), BeforeValidator(_json_integer)]


class CliCompactionConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    enabled: bool | None = Field(default=None, strict=True)
    model: str | None = Field(default=None, strict=True, max_length=256)
    # Reasoning for the summary request; unset keeps the session's current thinking level.
    thinking_level: CliThinkingLevel | None = Field(default=None, alias="thinkingLevel")
    threshold_tokens: PositiveInteger | None = Field(default=None, alias="thresholdTokens")
    max_output_tokens: PositiveInteger | None = Field(default=None, alias="maxOutputTokens")
    timeout_ms: PositiveInteger | None = Field(default=None, alias="timeoutMs")

    @field_validator("model")
    @classmethod
    def qualified_model(cls, value: str | None) -> str | None:
        if value is None:
            return None
        provider, separator, model_id = value.partition("/")
        if (
            value != value.strip(_JS_WHITESPACE)
            or not separator
            or not provider.strip(_JS_WHITESPACE)
            or not model_id.strip(_JS_WHITESPACE)
            or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value)
        ):
            raise ValueError("Expected a trimmed provider/model-id without control characters")
        return value


class CliSessionNamingConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    enabled: bool | None = Field(default=None, strict=True)
    model: str | None = Field(default=None, strict=True, max_length=256)
    timeout_ms: Annotated[int, Field(strict=True, ge=1, le=60000), BeforeValidator(_json_integer)] | None = Field(
        default=None, alias="timeoutMs"
    )

    @field_validator("model")
    @classmethod
    def qualified_model(cls, value: str | None) -> str | None:
        return CliCompactionConfig.qualified_model(value)


class CliModelRecommenderConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    enabled: bool | None = Field(default=None, strict=True)
    timeout_ms: Countdown | None = Field(default=None, alias="timeoutMs")
    auto_select_ms: Countdown | None = Field(default=None, alias="autoSelectMs")


class CliLiteLLMClientConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    discovery_timeout_ms: DiscoveryTimeout | None = Field(default=None, alias="discoveryTimeoutMs")
    default_context_window: PositiveInteger | None = Field(default=None, alias="defaultContextWindow")


Preference = TypeVar("Preference", bound=BaseModel)


def _parse_preferences(
    raw: dict[str, object], name: str, fields: dict[str, str], model: type[Preference]
) -> Preference | None:
    section = raw.get("CLI_CLIENT_CONFIG")
    if section is None:
        return None
    if not isinstance(section, dict):
        raise ValueError("CLI_CLIENT_CONFIG must be an object")
    preferences = section.get(name)
    if preferences is None:
        return None
    if not isinstance(preferences, dict) or set(preferences) - set(fields):
        raise ValueError(f"{name} must contain only supported preferences")
    supplied = {fields[key]: value for key, value in preferences.items() if value is not None}
    return model.model_validate(supplied) if supplied else None


def parse_cli_compaction(raw: dict[str, object]) -> CliCompactionConfig | None:
    return _parse_preferences(
        raw,
        "COMPACTION",
        {
            "ENABLED": "enabled",
            "MODEL": "model",
            "THINKING_LEVEL": "thinkingLevel",
            "THRESHOLD_TOKENS": "thresholdTokens",
            "MAX_OUTPUT_TOKENS": "maxOutputTokens",
            "TIMEOUT_MS": "timeoutMs",
        },
        CliCompactionConfig,
    )


def parse_cli_session_naming(raw: dict[str, object]) -> CliSessionNamingConfig | None:
    return _parse_preferences(
        raw,
        "SESSION_NAMING",
        {"ENABLED": "enabled", "MODEL": "model", "TIMEOUT_MS": "timeoutMs"},
        CliSessionNamingConfig,
    )


def parse_cli_model_recommender(raw: dict[str, object]) -> CliModelRecommenderConfig | None:
    return _parse_preferences(
        raw,
        "MODEL_RECOMMENDER",
        {"ENABLED": "enabled", "TIMEOUT_MS": "timeoutMs", "AUTO_SELECT_MS": "autoSelectMs"},
        CliModelRecommenderConfig,
    )


def parse_cli_litellm_client(raw: dict[str, object]) -> CliLiteLLMClientConfig | None:
    return _parse_preferences(
        raw,
        "LITELLM_CLIENT",
        {"DISCOVERY_TIMEOUT_MS": "discoveryTimeoutMs", "DEFAULT_CONTEXT_WINDOW": "defaultContextWindow"},
        CliLiteLLMClientConfig,
    )


@dataclass(frozen=True, slots=True)
class LangfuseSettings:
    """Server-side Langfuse OTLP destination for translated agent/tool spans."""

    base_url: str
    public_key: str
    secret_key: str = field(repr=False)
    environment: str | None = None
    max_queue_spans: int = 10000
    max_batch_spans: int = 500
    flush_interval_ms: int = 1000
    request_timeout_seconds: int = 10


@dataclass(frozen=True, slots=True)
class OtelProxySettings:
    upstream_url: str
    headers: dict[str, str] = field(repr=False)
    connect_timeout_seconds: int = 2
    request_timeout_seconds: int = 5
    max_body_bytes: int = 2097152
    max_decoded_body_bytes: int = 4194304
    max_concurrent_requests: int = 20
    rate_limit_per_minute: int = 120
    # False strips prompt/tool content attributes from the collector copy.
    forward_content: bool = False
    langfuse: LangfuseSettings | None = None


def collector_url(value: object) -> str:
    """Private, operator-configured upstream; HTTP is allowed on private networks."""
    if not isinstance(value, str):
        raise ValueError("Invalid collector URL")
    parsed = urlsplit(value)
    if (
        parsed.scheme not in {"https", "http"}
        or not parsed.hostname
        or parsed.port == 0
        or parsed.username is not None
        or parsed.password is not None
        or "?" in value
        or "#" in value
        or "\\" in value
        or any(ord(char) < 33 or ord(char) > 126 for char in value)
    ):
        raise ValueError("Invalid collector URL")
    return value.rstrip("/")


def _approved_upstream(section: dict[str, object], proxy: dict[str, object]) -> str:
    upstream = collector_url(proxy.get("UPSTREAM_URL"))
    origins = section.get("ALLOWED_TELEMETRY_ORIGINS", [])
    if not isinstance(origins, list):
        raise ValueError("ALLOWED_TELEMETRY_ORIGINS must be a list")
    allowed = set()
    for origin in origins:
        parsed = urlsplit(collector_url(origin))
        if parsed.path not in {"", "/"}:
            raise ValueError("Collector allowlist requires origins, not paths")
        allowed.add((parsed.scheme, parsed.netloc.lower()))
    target = urlsplit(upstream)
    if (target.scheme, target.netloc.lower()) not in allowed:
        raise ValueError("Collector origin is not allowlisted")
    return upstream


def _proxy_headers(proxy: dict[str, object]) -> dict[str, str]:
    headers = proxy.get("HEADERS", {})
    if not isinstance(headers, dict):
        raise ValueError("PROXY.HEADERS must be an object")
    for name, value in headers.items():
        if (
            not isinstance(name, str)
            or not name
            or not all(char.isascii() and (char.isalnum() or char in "!#$%&'*+-.^_`|~") for char in name)
            or name.lower()
            in {"host", "content-length", "content-type", "content-encoding", "connection", "transfer-encoding"}
            or not isinstance(value, str)
            or not value
            or len(value) > 8192
            or any(ord(char) < 32 or ord(char) > 126 for char in value)
        ):
            raise ValueError("Invalid collector header")
    return dict(headers)


def _proxy_limits(proxy: dict[str, object]) -> dict[str, int]:
    integers = {}
    for name, default, maximum in [
        ("CONNECT_TIMEOUT_SECONDS", 2, 30),
        ("REQUEST_TIMEOUT_SECONDS", 5, 60),
        ("MAX_BODY_BYTES", 2097152, 16777216),
        ("MAX_DECODED_BODY_BYTES", 4194304, 33554432),
        ("MAX_CONCURRENT_REQUESTS", 20, 1000),
        ("RATE_LIMIT_PER_MINUTE", 120, 10000),
    ]:
        value = proxy.get(name, default)
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= maximum:
            raise ValueError("Invalid proxy limit")
        integers[name.lower()] = value
    if integers["max_decoded_body_bytes"] < integers["max_body_bytes"]:
        raise ValueError("Decoded body limit must be at least the wire body limit")
    return integers


_LANGFUSE_KEYS = {
    "ENABLED",
    "BASE_URL",
    "PUBLIC_KEY",
    "SECRET_KEY",
    "ENVIRONMENT",
    "MAX_QUEUE_SPANS",
    "MAX_BATCH_SPANS",
    "FLUSH_INTERVAL_MS",
    "REQUEST_TIMEOUT_SECONDS",
}
_LANGFUSE_LOOPBACK = {"localhost", "127.0.0.1", "::1"}
# Langfuse reserves environments starting with "langfuse".
_LANGFUSE_ENVIRONMENT = re.compile(r"(?!langfuse)[a-z0-9_-]{1,40}")


def langfuse_url(value: object) -> str:
    """HTTPS Langfuse base URL (optional path prefix); plain HTTP only for loopback development."""
    if not isinstance(value, str):
        raise ValueError("Invalid Langfuse URL")
    parsed = urlsplit(value)
    if (
        not parsed.hostname
        or (parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in _LANGFUSE_LOOPBACK))
        or parsed.port == 0
        or parsed.username is not None
        or parsed.password is not None
        or "?" in value
        or "#" in value
        or "\\" in value
        or any(ord(char) < 33 or ord(char) > 126 for char in value)
    ):
        raise ValueError("Invalid Langfuse URL")
    return value.rstrip("/")


def _langfuse_key(value: object) -> str:
    if not isinstance(value, str) or not value or len(value) > 1024 or any(ord(c) < 33 or ord(c) > 126 for c in value):
        raise ValueError("Langfuse keys must be non-empty printable ASCII strings")
    return value


def _langfuse_limits(langfuse: dict[str, object]) -> dict[str, int]:
    integers = {}
    for name, default, minimum, maximum in [
        ("MAX_QUEUE_SPANS", 10000, 100, 1_000_000),
        ("MAX_BATCH_SPANS", 500, 1, 5000),
        ("FLUSH_INTERVAL_MS", 1000, 100, 60000),
        ("REQUEST_TIMEOUT_SECONDS", 10, 1, 60),
    ]:
        value = langfuse.get(name, default)
        if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
            raise ValueError("Invalid Langfuse limit")
        integers[name.lower()] = value
    return integers


def parse_langfuse(proxy: dict[str, object]) -> LangfuseSettings | None:
    """PROXY.LANGFUSE; absent, null, or ENABLED false turns Langfuse fan-out off."""
    langfuse = proxy.get("LANGFUSE")
    if langfuse is None:
        return None
    if not isinstance(langfuse, dict) or set(langfuse) - _LANGFUSE_KEYS:
        raise ValueError("PROXY.LANGFUSE must contain only supported settings")
    enabled = langfuse.get("ENABLED", False)
    if not isinstance(enabled, bool):
        raise ValueError("PROXY.LANGFUSE.ENABLED must be a boolean")
    if not enabled:
        return None
    environment = langfuse.get("ENVIRONMENT")
    if environment is not None and (
        not isinstance(environment, str) or not _LANGFUSE_ENVIRONMENT.fullmatch(environment)
    ):
        raise ValueError("Invalid Langfuse environment")
    return LangfuseSettings(
        base_url=langfuse_url(langfuse.get("BASE_URL")),
        public_key=_langfuse_key(langfuse.get("PUBLIC_KEY")),
        secret_key=_langfuse_key(langfuse.get("SECRET_KEY")),
        environment=environment,
        **_langfuse_limits(langfuse),
    )


def parse_otel_proxy(raw: dict[str, object]) -> OtelProxySettings | None:
    section = raw.get("CLI_CLIENT_CONFIG")
    if section is None:
        return None
    if not isinstance(section, dict):
        raise ValueError("CLI_CLIENT_CONFIG must be an object")
    proxy = section.get("PROXY")
    if proxy is None:
        return None
    if not isinstance(proxy, dict) or not isinstance(proxy.get("ENABLED", False), bool):
        raise ValueError("PROXY must be an object with boolean ENABLED")
    if not proxy.get("ENABLED", False):
        return None
    forward_content = proxy.get("FORWARD_CONTENT", False)
    if not isinstance(forward_content, bool):
        raise ValueError("PROXY.FORWARD_CONTENT must be a boolean")
    return OtelProxySettings(
        upstream_url=_approved_upstream(section, proxy),
        headers=_proxy_headers(proxy),
        forward_content=forward_content,
        langfuse=parse_langfuse(proxy),
        **_proxy_limits(proxy),
    )


def parse_cli_telemetry(raw: dict[str, object]) -> CliTelemetryConfig | None:
    """Null means env fallback; disabled policy is an explicit kill switch."""
    section = raw.get("CLI_CLIENT_CONFIG")
    if section is None:
        return None
    if not isinstance(section, dict):
        raise ValueError("CLI_CLIENT_CONFIG must be an object")
    telemetry = section.get("TELEMETRY")
    if telemetry is None:
        return None
    if not isinstance(telemetry, dict):
        raise ValueError("TELEMETRY must be an object")
    fields = {
        "ENABLED": "enabled",
        "ENDPOINT": "endpoint",
        "PROTOCOL": "protocol",
        "TRACE_SAMPLE_RATIO": "traceSampleRatio",
        "METRIC_EXPORT_INTERVAL_MS": "metricExportIntervalMs",
        "BATCH_SCHEDULE_DELAY_MS": "batchScheduleDelayMs",
        "MAX_EXPORT_BATCH_SIZE": "maxExportBatchSize",
        "MAX_QUEUE_SIZE": "maxQueueSize",
        "CAPTURE_CONTENT": "captureContent",
    }
    if set(telemetry) - set(fields):
        raise ValueError("Unknown telemetry setting")
    proxy = parse_otel_proxy(raw)
    config = CliTelemetryConfig.model_validate(
        {
            **{fields[key]: value for key, value in telemetry.items()},
            "langfuse": proxy is not None and proxy.langfuse is not None,
        }
    )
    if config.enabled and proxy is None:
        raise ValueError("Managed telemetry requires an enabled proxy")
    return config
