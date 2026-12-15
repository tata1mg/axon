"""SMTP configuration and MIME construction never require credentials or network access."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.invitations import LiteLLMInvitation
from app.core import config
from app.core.config import LiteLLMOnboardingSettings
from app.core.smtp import parse_smtp, validate_email_address
from app.models.litellm_onboarding import LiteLLMUserOnboarding
from app.routers.cli_config import client_config
from app.services.email import EmailService
from app.services.onboarding_email_template import invitation_message

RECIPIENT = AuthenticatedUser(
    user_id=42, user_email="recipient@example.com", user_name="Jane <script>alert('unsafe')</script>"
)
ENVIRONMENT = {
    "SMTP_ENABLED": "true",
    "SMTP_USER": "sender@gmail.com",
    "SMTP_APP_PASSWORD": "abcd efgh ijkl mnop",
    "SMTP_FROM_EMAIL": "sender@gmail.com",
}


def smtp_service() -> EmailService:
    return EmailService(parse_smtp({}, ENVIRONMENT))


def invitation_row(**values: object) -> LiteLLMUserOnboarding:
    return LiteLLMUserOnboarding(
        **{
            "id": 1,
            "axon_user_id": 42,
            "user_email": "recipient@example.com",
            "litellm_user_id": "native-user",
            "invitation_id": "private-invitation-token",
            "status": "sending",
            **values,
        }
    )


def invitation_info(**values: object) -> LiteLLMInvitation:
    now = datetime.now(UTC)
    return LiteLLMInvitation(
        **{
            "invitation_id": "private-invitation-token",
            "user_id": "native-user",
            "is_accepted": False,
            "created_at": now,
            "expires_at": now + timedelta(days=7),
            **values,
        }
    )


def test_smtp_defaults_disabled_and_hides_credentials() -> None:
    assert parse_smtp({}, {}).enabled is False
    assert parse_smtp({"SMTP": {"ENABLED": False, "APP_PASSWORD": None}}, {}).enabled is False
    settings = parse_smtp({}, ENVIRONMENT)
    assert settings.host == "smtp.gmail.com"
    assert settings.port == 587
    assert settings.timeout_seconds == 15
    assert settings.from_name == "Axon Team"
    assert settings.app_password == "abcdefghijklmnop"
    for private in (settings.user, settings.app_password, ENVIRONMENT["SMTP_APP_PASSWORD"]):
        assert private not in repr(settings)


def test_environment_overrides_private_config_and_supports_workspace() -> None:
    settings = parse_smtp({"SMTP": {"ENABLED": False, "USER": "ignored@example.com"}}, ENVIRONMENT)
    assert settings.enabled is True
    assert settings.user == "sender@gmail.com"
    settings = parse_smtp({}, {**ENVIRONMENT, "SMTP_USER": "team@workspace.example", "SMTP_FROM_EMAIL": ""})
    assert settings.from_email == "team@workspace.example"
    assert parse_smtp({}, {**ENVIRONMENT, "SMTP_ENABLED": "false"}).enabled is False


def test_private_json_secret_configuration() -> None:
    settings = parse_smtp(
        {
            "SMTP": {
                "ENABLED": True,
                "USER": "sender@gmail.com",
                "APP_PASSWORD": "app-password",
                "PORT": 587,
            }
        },
        {},
    )
    assert settings.user == settings.from_email == "sender@gmail.com"


@pytest.mark.parametrize(
    "key,value",
    [
        ("ENABLED", "yes"),
        ("ENABLED", "1"),
        ("PORT", "0"),
        ("PORT", "invalid"),
        ("USER", ""),
        ("USER", "sender@gmail.com\r\nBcc: other@example.com"),
        ("FROM_EMAIL", "a@example.com,b@example.com"),
        ("FROM_NAME", ""),
        ("FROM_NAME", "x" * 129),
        ("FROM_NAME", "Axon\nBcc: injected"),
        ("APP_PASSWORD", ""),
        ("APP_PASSWORD", "secret\nvalue"),
        ("APP_PASSWORD", "secret\tvalue"),
        ("TIMEOUT_SECONDS", "0"),
        ("TIMEOUT_SECONDS", "31"),
        ("TIMEOUT_SECONDS", "no"),
    ],
)
def test_invalid_smtp_settings_are_sanitized(key: str, value: str) -> None:
    with pytest.raises(ValueError) as error:
        parse_smtp({}, {**ENVIRONMENT, f"SMTP_{key}": value})
    assert ENVIRONMENT["SMTP_APP_PASSWORD"] not in str(error.value)
    assert "Bcc:" not in str(error.value)


@pytest.mark.parametrize("value", [None, [], False, 1])
def test_invalid_smtp_section(value: object) -> None:
    with pytest.raises(ValueError, match="SMTP"):
        parse_smtp({"SMTP": value}, {})


@pytest.mark.parametrize("value", [True, False, 15.5, None])
def test_invalid_port_types(value: object) -> None:
    with pytest.raises(ValueError, match="SMTP_PORT"):
        parse_smtp({"SMTP": {"PORT": value}}, ENVIRONMENT)


@pytest.mark.parametrize(
    "address",
    [
        "",
        "missing-at",
        "a@@example.com",
        "a@example.com,b@example.com",
        "Display <a@example.com>",
        "a@example.com\r\nBcc:b@example.com",
        "a@",
        "@example.com",
        "é@example.com",
        " a@example.com",
    ],
)
def test_rejects_address_and_header_injection(address: str) -> None:
    with pytest.raises(ValueError):
        validate_email_address(address)


def test_get_settings_loads_environment_without_exposing_smtp_to_clients(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    raw = json.loads((config.BASE_DIR / "config_template.json").read_text())
    (tmp_path / "config.json").write_text(json.dumps(raw))
    monkeypatch.setattr(config, "BASE_DIR", tmp_path)
    for key, value in ENVIRONMENT.items():
        monkeypatch.setenv(key, value)
    config.get_settings.cache_clear()
    try:
        settings = config.get_settings()
        assert settings.smtp.app_password == "abcdefghijklmnop"
        public = asyncio.run(client_config(settings)).model_dump_json()
        assert "smtp" not in public.casefold()
        assert settings.smtp.app_password not in public
        assert settings.smtp.user not in public
        monkeypatch.setenv("SMTP_APP_PASSWORD", "")
        config.get_settings.cache_clear()
        with pytest.raises(config.ConfigurationError, match="SMTP_APP_PASSWORD"):
            config.get_settings()
    finally:
        config.get_settings.cache_clear()


@pytest.mark.parametrize("smtp_mode", ["missing", "disabled", "missing_password", "configured"])
def test_enabled_onboarding_requires_configured_smtp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, smtp_mode: str
) -> None:
    raw = json.loads((config.BASE_DIR / "config_template.json").read_text())
    raw["LITELLM"].update(API_KEY="test-only-management-key", TEAM_ID="test-team")
    raw["LITELLM"]["ONBOARDING"].update(ENABLED=True, PUBLIC_UI_BASE_URL="https://axon.example")
    raw["AUTH_SERVICE"] = {
        "BASE_URL": "https://auth.example",
        "BROWSER_LOGIN_URL": "https://auth.example/external-auth",
    }
    for key in (*ENVIRONMENT, "SMTP_HOST", "SMTP_PORT", "SMTP_FROM_NAME", "SMTP_TIMEOUT_SECONDS"):
        monkeypatch.delenv(key, raising=False)
    if smtp_mode == "missing":
        raw.pop("SMTP")
    elif smtp_mode == "disabled":
        raw["SMTP"]["ENABLED"] = False
    else:
        raw["SMTP"].update(ENABLED=True, USER="sender@gmail.com", APP_PASSWORD="test-app-password")
        if smtp_mode == "missing_password":
            raw["SMTP"]["APP_PASSWORD"] = ""
    (tmp_path / "config.json").write_text(json.dumps(raw))
    monkeypatch.setattr(config, "BASE_DIR", tmp_path)
    config.get_settings.cache_clear()
    try:
        if smtp_mode == "configured":
            settings = config.get_settings()
            assert settings.litellm.onboarding.enabled is True
            assert settings.smtp.enabled is True
        else:
            with pytest.raises(config.ConfigurationError, match="SMTP"):
                config.get_settings()
    finally:
        config.get_settings.cache_clear()


def test_invitation_is_multipart_private_escaped_and_uses_authoritative_expiry() -> None:
    row = invitation_row()
    invitation = invitation_info(expires_at=datetime.now(UTC) + timedelta(days=2))
    message = invitation_message(
        smtp_service(),
        LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example/litellm-admin"),
        row,
        RECIPIENT,
        invitation,
    )
    assert message.get_content_type()
    assert str(message["To"]) == row.user_email
    assert "Axon Team" in str(message["From"])
    text = message.get_body(preferencelist=("plain",)).get_content()
    html = message.get_body(preferencelist=("html",)).get_content()
    assert "set your password" in text.lower()
    assert "https://axon.example/litellm-admin/ui/onboarding?invitation_id=private-invitation-token" in text
    assert "https://axon.example/litellm-admin/ui/" in html
    assert invitation.expires_at.strftime("%d %B %Y at %H:%M UTC") in text
    assert "<script>" not in html
    assert "&lt;script&gt;" in html
    assert "Axon Team" in text
    assert row.invitation_id not in str(message["Message-ID"])
    repeated = invitation_message(
        smtp_service(),
        LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example/litellm-admin"),
        row,
        RECIPIENT,
        invitation,
    )
    assert repeated["Message-ID"]


@pytest.mark.parametrize(
    "row_values,invitation_values",
    [
        ({}, {"is_accepted": True}),
        ({}, {"expires_at": datetime.now(UTC) - timedelta(seconds=1)}),
        ({"status": "ambiguous"}, {}),
        ({}, {"user_id": "other-user"}),
        ({"invitation_id": None}, {}),
    ],
)
def test_never_constructs_stale_or_completed_invitation(row_values: dict, invitation_values: dict) -> None:
    with pytest.raises(ValueError):
        invitation_message(
            smtp_service(),
            LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example"),
            invitation_row(**row_values),
            RECIPIENT,
            invitation_info(**invitation_values),
        )


def test_disabled_onboarding_never_constructs_an_invitation() -> None:
    with pytest.raises(ValueError):
        invitation_message(smtp_service(), LiteLLMOnboardingSettings(), invitation_row(), RECIPIENT, invitation_info())
