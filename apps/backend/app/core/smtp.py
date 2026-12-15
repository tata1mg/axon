"""Backend-only SMTP settings; environment values override private JSON settings."""

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from email.errors import HeaderParseError
from email.headerregistry import Address


def validate_email_address(value: str) -> str:
    """Accept one ASCII mailbox, never a display name, recipient list, or header injection."""
    if not isinstance(value, str) or not value or len(value) > 254:
        raise ValueError("A single valid email address is required")
    if any(ord(character) <= 32 or ord(character) >= 127 for character in value):
        raise ValueError("A single valid email address is required")
    try:
        address = Address(addr_spec=value)
    except (ValueError, IndexError, HeaderParseError):
        raise ValueError("A single valid email address is required") from None
    if not address.username or not address.domain or address.addr_spec != value:
        raise ValueError("A single valid email address is required")
    return value


@dataclass(frozen=True, slots=True)
class SMTPSettings:
    enabled: bool = False
    host: str = "smtp.gmail.com"
    port: int = 587
    user: str = field(default="", repr=False)
    app_password: str = field(default="", repr=False)
    from_email: str = field(default="", repr=False)
    from_name: str = "Axon Team"
    timeout_seconds: int = 15


def _text(section: dict, environment: Mapping[str, str], key: str, default: str = "", *, strip: bool = True) -> str:
    value = environment.get(f"SMTP_{key}", section.get(key, default))
    if not isinstance(value, str) or any(ord(character) < 32 or ord(character) == 127 for character in value):
        raise ValueError(f"SMTP_{key} must be a single-line string")
    return value.strip() if strip else value


def _number(section: dict, environment: Mapping[str, str], key: str, default: int, maximum: int) -> int:
    value = environment.get(f"SMTP_{key}", section.get(key, default))
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 5:
        value = int(value)
    if type(value) is not int or not 1 <= value <= maximum:
        raise ValueError(f"SMTP_{key} must be an integer between 1 and {maximum}")
    return value


def _credentials(section: dict, environment: Mapping[str, str], host: str) -> tuple[str, str, str]:
    user = _text(section, environment, "USER")
    if not user or any(not 33 <= ord(character) <= 126 for character in user):
        raise ValueError("SMTP_USER must contain a non-empty ASCII username without whitespace")
    sender = _text(section, environment, "FROM_EMAIL") or user
    try:
        validate_email_address(sender)
    except ValueError:
        raise ValueError("SMTP_FROM_EMAIL must contain a single valid email address") from None
    password = _text(section, environment, "APP_PASSWORD", strip=False)
    if host.casefold().rstrip(".") == "smtp.gmail.com":
        # Google displays App Passwords in groups; other providers may use literal spaces.
        password = password.replace(" ", "")
    if not password or any(not 32 <= ord(character) <= 126 for character in password):
        raise ValueError("SMTP_APP_PASSWORD is required and must contain printable ASCII characters")
    return user, sender, password


def parse_smtp(raw: dict, environment: Mapping[str, str] | None = None) -> SMTPSettings:
    environment = os.environ if environment is None else environment
    section = raw.get("SMTP", {})
    if not isinstance(section, dict):
        raise ValueError("config.SMTP must be an object")
    enabled = environment.get("SMTP_ENABLED", section.get("ENABLED", False))
    if isinstance(enabled, str) and enabled.lower() in {"true", "false"}:
        enabled = enabled.lower() == "true"
    if type(enabled) is not bool:
        raise ValueError("SMTP_ENABLED must be true or false")
    if not enabled:
        return SMTPSettings()
    host = _text(section, environment, "HOST", "smtp.gmail.com")
    if not host or any(character.isspace() or character in "/\\@?#" for character in host):
        raise ValueError("SMTP_HOST must be a hostname or IP address without a scheme, path, or whitespace")
    port = _number(section, environment, "PORT", 587, 65535)
    user, sender, password = _credentials(section, environment, host)
    name = _text(section, environment, "FROM_NAME", "Axon Team")
    if not name or len(name) > 128:
        raise ValueError("SMTP_FROM_NAME must contain between 1 and 128 characters")
    return SMTPSettings(
        enabled=True,
        host=host,
        port=port,
        user=user,
        app_password=password,
        from_email=sender,
        from_name=name,
        timeout_seconds=_number(section, environment, "TIMEOUT_SECONDS", 15, 30),
    )
