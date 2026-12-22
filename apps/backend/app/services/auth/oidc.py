"""Authenticate callers with OpenID Connect access tokens (AUTH.MODE = oidc)."""

import re
from typing import Any, Literal

from app.clients.auth_service import AuthData, AuthServiceError
from app.clients.oidc import OidcClient, OidcTokenError, OidcUnavailableError
from app.services.auth.users import IdentityConflictError, ResolvedUser, VerifiedIdentity, resolve_user

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _text(value: Any, maximum: int) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or len(value) > maximum or any(ord(c) < 32 or ord(c) == 127 for c in value):
        return None
    return value


def _truthy(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if value in {"true", "false"}:  # some providers serialize booleans as strings
        return value == "true"
    return None


async def verified_identity(client: OidcClient, token: str) -> VerifiedIdentity:
    """Verify the token and apply the email policy. Raises AuthServiceError."""
    settings = client.settings
    try:
        claims = await client.verify_access_token(token)
        email = _text(claims.get("email"), 320)
        verified = _truthy(claims.get("email_verified"))
        name = _text(claims.get("name"), 256) or _text(claims.get("preferred_username"), 256)
        if email is None or (settings.require_email_verified and verified is None):
            # Many providers keep profile claims out of access tokens; userinfo has them.
            info = await client.userinfo(token, float(claims["exp"]))
            if info and info.get("sub") != claims["sub"]:
                raise OidcTokenError("access_token_invalid", "Userinfo subject mismatch")
            email = email or _text(info.get("email"), 320)
            verified = verified if verified is not None else _truthy(info.get("email_verified"))
            name = name or _text(info.get("name"), 256) or _text(info.get("preferred_username"), 256)
    except OidcTokenError as exc:
        raise AuthServiceError("Authentication failed", status_code=401, reason=exc.reason) from exc
    except OidcUnavailableError as exc:
        raise AuthServiceError("Identity provider is unavailable", reason="auth_service_unreachable") from exc

    if email is None or not _EMAIL.fullmatch(email):
        raise AuthServiceError("The identity provider sent no email address", status_code=401, reason="email_missing")
    email = email.casefold()
    if settings.require_email_verified and verified is not True:
        raise AuthServiceError("Email address is not verified", status_code=403, reason="email_unverified")
    if settings.allowed_email_domains and email.rsplit("@", 1)[1] not in settings.allowed_email_domains:
        raise AuthServiceError("Email domain is not allowed", status_code=403, reason="email_domain_not_allowed")
    return VerifiedIdentity(
        issuer=settings.issuer, subject=claims["sub"], email=email, name=name, email_verified=verified is True
    )


async def resolve(identity: VerifiedIdentity) -> ResolvedUser:
    try:
        return await resolve_user(identity)
    except IdentityConflictError as exc:
        raise AuthServiceError(
            "This email belongs to another account", status_code=403, reason="identity_conflict"
        ) from exc


async def authenticate_token(client: OidcClient, token: str) -> AuthData:
    """Full check used by every protected route: token, email policy, then the Axon user ID."""
    user = await resolve(await verified_identity(client, token))
    return AuthData(user_id=user.user_id, user_email=user.email, user_name=user.name)


async def session_status(
    client: OidcClient, token: str
) -> tuple[Literal["VERIFIED", "EXPIRED", "NOT_VERIFIED"], str | None]:
    """The CLI's startup check. Unavailability raises AuthServiceError(503); rejections are statuses."""
    try:
        await authenticate_token(client, token)
    except AuthServiceError as exc:
        if exc.status_code >= 500:
            raise
        return ("EXPIRED" if exc.reason == "session_expired" else "NOT_VERIFIED"), exc.reason
    return "VERIFIED", None
