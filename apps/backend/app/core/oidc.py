"""OpenID Connect sign-in settings: the AUTH section of config.json.

AUTH.MODE selects who vouches for a caller:

- "axon_auth" (default): the private axon-auth service and its encrypted sessions (AUTH_SERVICE).
- "oidc": any standards-compliant OpenID Connect provider (Keycloak, Dex, Authentik, Okta, Entra, ...).
  The backend verifies the provider's signed access tokens locally against its published keys and maps
  each person to a stable numeric Axon user ID kept in its own users table.
"""

from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urlsplit

AuthMode = Literal["axon_auth", "oidc"]

DEFAULT_SCOPES = ("openid", "email", "profile", "offline_access")
# Asymmetric algorithms only: a shared-secret (HS*) token could be forged by anyone holding the client secret.
DEFAULT_ALGORITHMS = ("RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512")
_SUPPORTED_ALGORITHMS = frozenset(DEFAULT_ALGORITHMS)
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


@dataclass(frozen=True, slots=True)
class OidcSettings:
    """Validated AUTH.OIDC section."""

    issuer: str
    cli_client_id: str
    audiences: tuple[str, ...]
    scopes: tuple[str, ...] = DEFAULT_SCOPES
    algorithms: tuple[str, ...] = DEFAULT_ALGORITHMS
    # Lower-cased domains; empty means any domain the provider vouches for.
    allowed_email_domains: frozenset[str] = frozenset()
    require_email_verified: bool = True
    leeway_seconds: int = 30
    jwks_cache_seconds: int = 300
    http_timeout_seconds: int = 5
    # The admin dashboard signs in as a separate, confidential client. All three or none.
    admin_client_id: str | None = None
    admin_client_secret: str | None = None
    admin_redirect_uri: str | None = None

    @property
    def admin_configured(self) -> bool:
        return self.admin_client_id is not None


def _text(section: dict[str, Any], key: str, *, required: bool = True) -> str | None:
    value = section.get(key)
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value.strip() or any(not 32 < ord(c) < 127 for c in value.strip()):
        raise ValueError(f"AUTH.OIDC.{key} must be a non-empty printable string without spaces")
    return value.strip()


def _url(section: dict[str, Any], key: str, *, required: bool = True) -> str | None:
    value = _text(section, key, required=required)
    if value is None:
        return None
    parsed = urlsplit(value)
    loopback = parsed.hostname in _LOOPBACK_HOSTS
    if (
        parsed.scheme not in {"http", "https"}
        or (parsed.scheme == "http" and not loopback)
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError(
            f"AUTH.OIDC.{key} must be an HTTPS URL (or loopback HTTP) without credentials, query or fragment"
        )
    return value


def _strings(section: dict[str, Any], key: str, default: tuple[str, ...]) -> tuple[str, ...]:
    value = section.get(key)
    if value is None:
        return default
    if not isinstance(value, list) or not all(isinstance(item, str) and item.strip() for item in value):
        raise ValueError(f"AUTH.OIDC.{key} must be a list of non-empty strings")
    return tuple(dict.fromkeys(item.strip() for item in value))


def _integer(section: dict[str, Any], key: str, default: int, minimum: int, maximum: int) -> int:
    value = section.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        raise ValueError(f"AUTH.OIDC.{key} must be an integer between {minimum} and {maximum}")
    return value


def _boolean(section: dict[str, Any], key: str, default: bool) -> bool:
    value = section.get(key, default)
    if not isinstance(value, bool):
        raise ValueError(f"AUTH.OIDC.{key} must be a boolean")
    return value


def parse_auth_mode(raw_config: dict[str, Any]) -> AuthMode:
    section = raw_config.get("AUTH")
    if section is None:
        return "axon_auth"
    if not isinstance(section, dict):
        raise ValueError("AUTH must be an object")
    mode = section.get("MODE", "axon_auth")
    if mode not in {"axon_auth", "oidc"}:
        raise ValueError("AUTH.MODE must be axon_auth or oidc")
    return mode


def parse_oidc(raw_config: dict[str, Any]) -> OidcSettings | None:
    """Return OIDC settings when AUTH.MODE is oidc, otherwise None."""
    if parse_auth_mode(raw_config) != "oidc":
        return None
    section = raw_config["AUTH"].get("OIDC")
    if not isinstance(section, dict):
        raise ValueError("AUTH.OIDC must be an object when AUTH.MODE is oidc")

    issuer = _url(section, "ISSUER")
    assert issuer is not None
    cli_client_id = _text(section, "CLI_CLIENT_ID")
    assert cli_client_id is not None

    admin_client_id = _text(section, "ADMIN_CLIENT_ID", required=False)
    admin_client_secret = _text(section, "ADMIN_CLIENT_SECRET", required=False)
    admin_redirect_uri = _url(section, "ADMIN_REDIRECT_URI", required=False)
    admin_values = (admin_client_id, admin_client_secret, admin_redirect_uri)
    if any(value is not None for value in admin_values) and not all(value is not None for value in admin_values):
        raise ValueError("AUTH.OIDC.ADMIN_CLIENT_ID, ADMIN_CLIENT_SECRET and ADMIN_REDIRECT_URI must be set together")

    default_audiences = tuple(dict.fromkeys(value for value in (cli_client_id, admin_client_id) if value))
    audiences = _strings(section, "AUDIENCES", default_audiences)
    if not audiences:
        raise ValueError("AUTH.OIDC.AUDIENCES must not be empty")

    scopes = _strings(section, "SCOPES", DEFAULT_SCOPES)
    if "openid" not in scopes:
        raise ValueError("AUTH.OIDC.SCOPES must include openid")

    algorithms = _strings(section, "ALGORITHMS", DEFAULT_ALGORITHMS)
    if not algorithms or not set(algorithms) <= _SUPPORTED_ALGORITHMS:
        raise ValueError("AUTH.OIDC.ALGORITHMS must list asymmetric JWS algorithms (RS*, PS*, ES*)")

    domains = frozenset(domain.lower().lstrip("@") for domain in _strings(section, "ALLOWED_EMAIL_DOMAINS", ()))

    return OidcSettings(
        issuer=issuer,
        cli_client_id=cli_client_id,
        audiences=audiences,
        scopes=scopes,
        algorithms=algorithms,
        allowed_email_domains=domains,
        require_email_verified=_boolean(section, "REQUIRE_EMAIL_VERIFIED", True),
        leeway_seconds=_integer(section, "LEEWAY_SECONDS", 30, 0, 300),
        jwks_cache_seconds=_integer(section, "JWKS_CACHE_SECONDS", 300, 30, 86400),
        http_timeout_seconds=_integer(section, "HTTP_TIMEOUT_SECONDS", 5, 1, 60),
        admin_client_id=admin_client_id,
        admin_client_secret=admin_client_secret,
        admin_redirect_uri=admin_redirect_uri,
    )
