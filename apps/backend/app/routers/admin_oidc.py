"""Admin dashboard sign-in through an OpenID Connect provider (AUTH.MODE = oidc).

The dashboard keeps its existing start-then-poll shape:

1. ``POST /login`` sets the usual HttpOnly login cookie plus a callback cookie holding the same
   random secret, and returns the provider's authorization URL. The URL's ``state``, ``nonce`` and
   PKCE challenge are one-way derivations of that secret, so the URL alone cannot complete sign-in.
2. The sign-in tab returns to ``GET /oidc/callback`` here. The provider's redirect is a cross-site
   navigation, so the callback cookie is ``SameSite=Lax`` and scoped to this one path; every other
   admin cookie stays ``Strict``. The callback checks ``state``, exchanges the code (PKCE plus the
   admin client secret), checks the ID token's nonce, verifies the access token like any API call,
   and sets the normal session cookie: the provider's access and refresh tokens.
3. The dashboard tab's ``POST /login/poll`` sees that session cookie and finishes as before.
"""

import base64
import hashlib
import hmac
import html
import logging
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse
from starlette.responses import Response

from app.clients.auth_service import AuthServiceError
from app.clients.oidc import OidcClient, OidcTokenError, OidcUnavailableError, TokenSet, get_oidc_client
from app.core.admin_dashboard import ADMIN_API_PREFIX, AdminDashboardSettings
from app.core.config import Settings, get_settings
from app.routers.browser_login import DASHBOARD_LOGIN_SECRET
from app.services.admin.audit import AdminAuditLog, AdminIdentity
from app.services.admin.guards import (
    CredentialTooLargeError,
    admin_settings,
    get_admin_audit_log,
    oidc_admin_credential,
    set_admin_cookie,
    set_session_cookie,
)
from app.services.auth.oidc import resolve, verified_identity
from app.services.auth.users import ResolvedUser

logger = logging.getLogger(__name__)
router = APIRouter(prefix=ADMIN_API_PREFIX, tags=["admin"], include_in_schema=False)

CALLBACK_PATH = "/oidc/callback"
# Set by the callback when sign-in cannot finish, so the waiting dashboard tab can stop polling.
LOGIN_RESULT_DENIED = "denied"
LOGIN_RESULT_FAILED = "failed"


def derive(login_secret: str, label: str) -> str:
    """A 43-character base64url value bound to the login secret (also a valid PKCE verifier)."""
    digest = hmac.new(login_secret.encode("ascii"), f"axon-admin-oidc:{label}".encode("ascii"), hashlib.sha256)
    return base64.urlsafe_b64encode(digest.digest()).decode("ascii").rstrip("=")


def callback_cookie_name(settings: AdminDashboardSettings) -> str:
    return "__Secure-axon-admin-oidc" if settings.secure_cookies else "axon-admin-oidc"


def result_cookie_name(settings: AdminDashboardSettings) -> str:
    return "__Secure-axon-admin-login-result" if settings.secure_cookies else "axon-admin-login-result"


def callback_cookie_path(settings: AdminDashboardSettings) -> str:
    return f"{settings.cookie_path}{CALLBACK_PATH}"


def set_callback_cookie(response: Response, settings: AdminDashboardSettings, login_secret: str) -> None:
    response.set_cookie(
        callback_cookie_name(settings),
        login_secret,
        max_age=settings.login_timeout_seconds,
        path=callback_cookie_path(settings),
        secure=settings.secure_cookies,
        httponly=True,
        samesite="lax",
    )


async def authorization_url(client: OidcClient, login_secret: str) -> str:
    return await client.admin_authorization_url(
        state=derive(login_secret, "state"),
        nonce=derive(login_secret, "nonce"),
        code_verifier=derive(login_secret, "pkce"),
    )


def _page(settings: AdminDashboardSettings, title: str, message: str, status_code: int = 200) -> HTMLResponse:
    dashboard = html.escape(f"{settings.public_base_path}/admin", quote=True)
    body = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(title)}</title>
<style>body{{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}}
main{{max-width:28rem;padding:2rem;border:1px solid #ddd;border-radius:12px}}</style></head>
<body><main><h1>{html.escape(title)}</h1><p>{html.escape(message)}</p>
<p><a href="{dashboard}">Back to the Axon admin dashboard</a></p></main></body></html>"""
    return HTMLResponse(
        body,
        status_code=status_code,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY"},
    )


def _finish(response: HTMLResponse, settings: AdminDashboardSettings, result: str | None = None) -> HTMLResponse:
    clear_admin_cookie_at(response, settings)
    if result is not None:
        set_admin_cookie(response, settings, result_cookie_name(settings), result, settings.login_timeout_seconds)
    return response


def clear_admin_cookie_at(response: Response, settings: AdminDashboardSettings) -> None:
    response.delete_cookie(
        callback_cookie_name(settings),
        path=callback_cookie_path(settings),
        secure=settings.secure_cookies,
        httponly=True,
        samesite="lax",
    )


async def _exchange(client: OidcClient, code: str, login_secret: str) -> tuple[TokenSet, ResolvedUser]:
    """Redeem the code, check the ID token's nonce, then verify the access token like any API call."""
    tokens = await client.admin_exchange_code(code, derive(login_secret, "pkce"))
    admin_client_id = client.settings.admin_client_id
    if tokens.id_token is not None and admin_client_id is not None:
        await client.verify_jwt(tokens.id_token, audiences=(admin_client_id,), nonce=derive(login_secret, "nonce"))
    return tokens, await resolve(await verified_identity(client, tokens.access_token))


@router.get(CALLBACK_PATH)
async def oidc_callback(
    request: Request,
    settings: Annotated[AdminDashboardSettings, Depends(admin_settings)],
    app_settings: Annotated[Settings, Depends(get_settings)],
    audit: Annotated[AdminAuditLog, Depends(get_admin_audit_log)],
) -> HTMLResponse:
    if not settings.enabled or app_settings.oidc is None or not app_settings.oidc.admin_configured:
        return _page(settings, "Not found", "This page does not exist.", 404)
    failed = "Sign-in could not be completed. Close this tab and start again from the dashboard."
    login_secret = request.cookies.get(callback_cookie_name(settings), "")
    if not DASHBOARD_LOGIN_SECRET.fullmatch(login_secret):
        return _page(settings, "Sign-in expired", "Start again from the dashboard.", 400)
    state = request.query_params.get("state", "")
    if not hmac.compare_digest(state.encode(), derive(login_secret, "state").encode()):
        return _finish(_page(settings, "Sign-in failed", failed, 400), settings, LOGIN_RESULT_FAILED)
    code = request.query_params.get("code", "")
    if request.query_params.get("error") or not code or len(code) > 4096:
        # Never echo the provider's error text.
        return _finish(_page(settings, "Sign-in cancelled", failed, 400), settings, LOGIN_RESULT_FAILED)

    try:
        tokens, user = await _exchange(get_oidc_client(request), code, login_secret)
    except (OidcTokenError, AuthServiceError) as exc:
        reason = getattr(exc, "reason", "unknown")
        logger.warning("Admin OIDC sign-in rejected reason=%s", reason)
        if reason in {"email_unverified", "email_domain_not_allowed", "identity_conflict"}:
            message = "Your account cannot use this dashboard. Contact your Axon administrator."
            return _finish(_page(settings, "Access denied", message, 403), settings, LOGIN_RESULT_DENIED)
        return _finish(_page(settings, "Sign-in failed", failed, 400), settings, LOGIN_RESULT_FAILED)
    except (OidcUnavailableError, RuntimeError):
        logger.warning("Admin OIDC sign-in failed: identity provider unavailable")
        return _finish(_page(settings, "Sign-in unavailable", failed, 503), settings, LOGIN_RESULT_FAILED)

    admin_identity = AdminIdentity(user_id=user.user_id, email=user.email, name=user.name)
    role = settings.role_for(admin_identity.email)
    if role is None:
        await audit.record(admin_identity, None, "admin.sign_in_denied")
        message = f"{admin_identity.email} does not have dashboard access."
        return _finish(_page(settings, "Access denied", message, 403), settings, LOGIN_RESULT_DENIED)

    response = _page(settings, "Signed in", "You are signed in. Close this tab and return to the dashboard.")
    try:
        set_session_cookie(response, settings, oidc_admin_credential(tokens.access_token, tokens.refresh_token))
    except CredentialTooLargeError:
        logger.error("Admin OIDC tokens exceed the browser cookie limit")
        message = "The identity provider's tokens are too large for a browser cookie. Ask your administrator."
        return _finish(_page(settings, "Sign-in failed", message, 503), settings, LOGIN_RESULT_FAILED)
    # Fail closed: no audit record, no session.
    await audit.record(admin_identity, role, "admin.sign_in")
    return _finish(response, settings)
