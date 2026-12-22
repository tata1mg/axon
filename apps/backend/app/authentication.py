"""Reusable Axon session guard for API routes and ASGI proxies."""

import logging

from fastapi import HTTPException, Request, Response
from opentelemetry import trace
from pydantic import ValidationError
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.clients.auth_service import AuthData, AuthenticatedUser, AuthServiceError, get_auth_service_client
from app.clients.oidc import get_oidc_client
from app.core.config import get_settings
from app.observability.context import REQUEST_ID, ROUTE_TEMPLATE
from app.services.auth.oidc import authenticate_token

logger = logging.getLogger(__name__)

# Auth-service headers must not replace the route's own representation or framing.
_EXCLUDED_RESPONSE_HEADERS = {"cache-control", "connection", "content-length", "content-type", "transfer-encoding"}
# Tell the CLI why auth failed, and that the failure is this backend's auth, not LiteLLM's.
AUTH_REASON_HEADER = "x-axon-auth-reason"
AUTH_ERROR_SOURCE_HEADER = "x-axon-error-source"


def record_auth_failure(reason: str, status_code: int, latency_ms: float | None = None) -> None:
    """Log one sanitized line per auth failure; never credentials, emails, or upstream bodies."""
    rejected = status_code < 500
    outcome = "reject" if rejected else "unavailable"
    span = trace.get_current_span()
    span.set_attribute("auth.reason", reason)
    span.set_attribute("auth.outcome", outcome)
    logger.log(
        logging.WARNING if rejected else logging.ERROR,
        "auth.%s reason=%s status=%d request_id=%s route=%s auth_latency_ms=%s",
        outcome,
        reason,
        status_code,
        REQUEST_ID.get() or "none",
        ROUTE_TEMPLATE.get() or "none",
        latency_ms if latency_ms is not None else "none",
    )


def bearer_token(authorization: str) -> str:
    """The token of one ``Bearer`` credential, or a credential_missing rejection."""
    scheme, separator, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not separator or not token or any(not 33 <= ord(c) <= 126 for c in token):
        raise AuthServiceError("Invalid bearer credential", status_code=401, reason="credential_missing")
    return token


def auth_failure_headers(exc: AuthServiceError) -> dict[str, str]:
    """Record an auth failure and return the headers for its error response."""
    record_auth_failure(exc.reason, exc.status_code, exc.latency_ms)
    headers = {"Cache-Control": "no-store", AUTH_REASON_HEADER: exc.reason, AUTH_ERROR_SOURCE_HEADER: "auth"}
    if exc.session_refresh_token:
        # Entitlement can fail after authentication rotated. Keep the rejection,
        # but let the caller safely persist the credential it now needs.
        headers["x-session-refresh-token"] = exc.session_refresh_token
    return headers


async def authenticate_request(request: Request, *, parse_body: bool = False) -> AuthData:
    """Validate the caller with axon-auth and attach auth data to the request."""
    credentials = request.headers.getlist("authorization")
    if len(credentials) != 1 or not credentials[0].strip():
        raise AuthServiceError("Missing or ambiguous authorization", status_code=401, reason="credential_missing")

    if get_settings().oidc is not None:
        # OIDC: verify the provider-signed access token locally. Nothing ever rotates here;
        # the CLI refreshes its own tokens with the provider.
        token = bearer_token(credentials[0])
        try:
            client = get_oidc_client(request)
        except RuntimeError as exc:
            raise AuthServiceError("Sign-in is unavailable", reason="auth_service_not_configured") from exc
        auth_data = await authenticate_token(client, token)
        request.state.auth_data = auth_data
        request.state.auth_response_headers = {}
        return auth_data

    grace_params = {
        name: "true" if request.query_params.get(name, "false").lower() == "true" else "false"
        for name in ("use_grace_period", "enable_grace_period")
    }
    # FastAPI routes may supply these flags in POST JSON, as extension routes do.
    # The proxy does not opt in, so its streaming request body stays untouched.
    if parse_body and request.method == "POST" and "application/json" in request.headers.get("content-type", ""):
        try:
            payload = await request.json()
        except ValueError:
            payload = None
        if isinstance(payload, dict):
            for name in grace_params:
                grace_params[name] = "true" if payload.get(name) is True else "false"

    try:
        client = get_auth_service_client(request)
    except RuntimeError as exc:
        raise AuthServiceError("Auth service is unavailable", reason="auth_service_not_configured") from exc
    auth_response = await client.get_auth_data(credentials[0], grace_params)
    request.state.auth_data = auth_response.auth_data
    request.state.auth_response_headers = auth_response.response_headers
    return auth_response.auth_data


def litellm_identity(auth_data: AuthData) -> AuthenticatedUser:
    """Build the richer identity LiteLLM needs from auth-service data only."""
    try:
        identity = AuthenticatedUser.model_validate(auth_data.model_dump())
    except ValidationError as exc:
        raise AuthServiceError(
            "Auth service returned incomplete LiteLLM identity", reason="identity_incomplete"
        ) from exc
    if not identity.user_email.strip():
        raise AuthServiceError("Auth service returned an invalid identity", reason="identity_incomplete")
    return identity


async def authenticate_identity(request: Request) -> AuthenticatedUser:
    """Require the richer identity LiteLLM needs, without trusting caller-supplied fields."""
    identity = litellm_identity(await authenticate_request(request))
    request.state.authenticated_user = identity
    return identity


class AuthenticatedSessionMiddleware:
    """Validate Pi's opaque encrypted session before entering the streaming proxy."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request = Request(scope)
        try:
            credentials = request.headers.getlist("authorization")
            if len(credentials) != 1:
                raise AuthServiceError(
                    "Missing or ambiguous authorization", status_code=401, reason="credential_missing"
                )
            scheme, separator, encrypted_session = credentials[0].partition(" ")
            if (
                scheme.lower() != "bearer"
                or not separator
                or not encrypted_session
                or any(not 33 <= ord(character) <= 126 for character in encrypted_session)
            ):
                raise AuthServiceError(
                    "Invalid encrypted session credential", status_code=401, reason="credential_missing"
                )

            # Only axon-auth decrypts and validates the session. Never trust
            # identity or session headers supplied separately by the caller.
            await authenticate_identity(request)
            request.state.encrypted_session_data = encrypted_session
        except AuthServiceError as exc:
            detail = {401: "Authentication required", 403: "Access denied"}.get(
                exc.status_code, "Auth service is unavailable"
            )
            response = JSONResponse({"detail": detail}, status_code=exc.status_code, headers=auth_failure_headers(exc))
            await response(scope, receive, send)
            return

        # Pure ASGI middleware leaves request/response streams untouched.
        await self.app(scope, receive, send)


class SessionRefreshResponseMiddleware:
    """Preserve trusted session rotations even when routing or upstream calls fail."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_authenticated_response(message: Message) -> None:
            auth_data = scope.get("state", {}).get("auth_data")
            if (
                message["type"] == "http.response.start"
                and isinstance(auth_data, AuthData)
                and auth_data.session_refresh_token
            ):
                # Use only the auth-service credential, never an upstream header.
                headers = [
                    (name, value)
                    for name, value in message.get("headers", [])
                    if name.lower() not in {b"x-session-refresh-token", b"cache-control"}
                ]
                headers.extend(
                    [
                        (b"x-session-refresh-token", auth_data.session_refresh_token.encode("utf-8")),
                        (b"cache-control", b"no-store"),
                    ]
                )
                message = {**message, "headers": headers}
            await send(message)

        # A send wrapper preserves SSE/body streaming and also covers HTTPException
        # and request-validation responses after a dependency has authenticated.
        await self.app(scope, receive, send_authenticated_response)


async def require_authenticated_user(request: Request, response: Response) -> AuthData:
    """Protect an endpoint with Depends, or every endpoint on an APIRouter."""
    try:
        auth_data = await authenticate_request(request, parse_body=True)
    except AuthServiceError as exc:
        detail = {
            401: "Authentication required",
            403: "Access denied",
        }.get(exc.status_code, "Auth service is unavailable")
        raise HTTPException(
            status_code=exc.status_code,
            detail=detail,
            headers=auth_failure_headers(exc),
        ) from exc

    for name, value in request.state.auth_response_headers.items():
        if name.lower() not in _EXCLUDED_RESPONSE_HEADERS:
            response.headers[name] = value
    if auth_data.session_refresh_token:
        response.headers["x-session-refresh-token"] = auth_data.session_refresh_token
    response.headers["Cache-Control"] = "no-store"
    return auth_data
