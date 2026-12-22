"""Private, pooled HTTP client for axon-auth session and identity lookups."""

import time
from typing import Literal

import httpx
from fastapi import Request
from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, ValidationError

from app.core.config import AuthServiceSettings
from app.observability.context import REQUEST_ID

AUTH_SERVICE_CLIENT_STATE_KEY = "auth_service_client"
AUTH_SERVICE_REASON_HEADER = "x-auth-reason"
# Machine-readable failure reasons axon-auth may report. Anything else is "unknown".
AUTH_SERVICE_REASONS = frozenset(
    {
        "authorization_missing",
        "session_malformed",
        "access_token_invalid",
        "refresh_token_already_used",
        "refresh_token_not_found",
        "session_revoked_newer_login",
        "session_expired",
        "session_not_found",
        "refresh_rejected",
        "refresh_failed",
        "email_missing",
        "user_not_found",
        "team_not_found",
        "user_team_not_found",
        "subscription_not_found",
        "subscription_expired",
        "supabase_rate_limited",
        "supabase_unavailable",
        # The session was refreshed, then axon-auth's membership lookup failed (503, carries the rotation).
        "auth_lookup_unavailable",
    }
)
# Failures detected by this backend rather than reported by axon-auth.
BACKEND_AUTH_REASONS = frozenset(
    {
        "auth_service_timeout",
        "auth_service_unreachable",
        "auth_service_invalid_response",
        "auth_service_error",
        "auth_service_not_configured",
        "credential_missing",
        "identity_incomplete",
        # OIDC mode (AUTH.MODE = oidc): email policy and user linking.
        "email_unverified",
        "email_domain_not_allowed",
        "identity_conflict",
    }
)
AUTH_REASONS = AUTH_SERVICE_REASONS | BACKEND_AUTH_REASONS | {"unknown"}


def auth_service_reason(value: object) -> str:
    """Pass through only known axon-auth codes; never echo arbitrary upstream text."""
    return value if isinstance(value, str) and value in AUTH_SERVICE_REASONS else "unknown"


class AuthServiceError(Exception):
    """The auth service is unavailable, rejected the session, or returned an invalid response."""

    def __init__(
        self,
        message: str,
        status_code: int = 503,
        *,
        reason: str = "unknown",
        latency_ms: float | None = None,
        session_refresh_token: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        # Reasons reach logs and client headers, so they are always a known code.
        self.reason = reason if reason in AUTH_REASONS else "unknown"
        self.latency_ms = latency_ms
        # This comes only from our private auth service, never a model provider.
        # Keep the same bounded, header-safe format used for successful rotations.
        self.session_refresh_token = _sanitize_session_refresh_token(session_refresh_token)


class AuthData(BaseModel):
    """Fields guaranteed by the auth-service contract used by the extension backend."""

    # Auth may return membership/team fields, but Axon does not consume them.
    model_config = ConfigDict(extra="ignore")

    user_id: int = Field(strict=True, gt=0, le=9223372036854775807)
    user_email: str | None = None
    user_name: str | None = None
    session_refresh_token: str | None = None


class AuthenticatedUser(AuthData):
    """Verified identity; email resolves a LiteLLM-generated native user ID."""

    # The inherited auth user_id is not the native LiteLLM user ID.
    user_email: str


class AuthDataResponse(BaseModel):
    auth_data: AuthData
    response_headers: dict[str, str]


class AuthSessionVerification(BaseModel):
    status: Literal["VERIFIED", "NOT_VERIFIED", "EXPIRED"]
    # Sanitized reason code, present only when the session is not VERIFIED.
    reason: str | None = None


class AuthSessionVerificationResult(AuthSessionVerification):
    """Private auth-service response; credentials must never enter the public JSON body."""

    encrypted_session_data: str | None = Field(
        default=None, exclude=True, repr=False, min_length=1, max_length=1024 * 1024 - 1, pattern=r"^[!-~]+$"
    )
    # Auth-service call latency for diagnostics; never read from the response body.
    _latency_ms: float | None = PrivateAttr(default=None)

    @property
    def latency_ms(self) -> float | None:
        return self._latency_ms


class AuthServiceClient:
    """Look up sessions and authenticated identities through the private auth service."""

    def __init__(self, settings: AuthServiceSettings) -> None:
        self._client = httpx.AsyncClient(
            base_url=settings.base_url,
            timeout=httpx.Timeout(
                settings.request_timeout_seconds,
                connect=settings.connect_timeout_seconds,
            ),
            follow_redirects=False,
            trust_env=False,
        )

    async def _send(
        self, method: str, url: str, operation: str, *, headers: dict[str, str], params: dict[str, str] | None = None
    ) -> tuple[httpx.Response, float, str | None]:
        """Call axon-auth, preserving a header-safe rotation alongside the response and latency."""
        request_id = REQUEST_ID.get()
        if request_id is not None:
            # Already validated/normalized by the observability middleware.
            headers = {**headers, "X-Request-Id": request_id}
        started = time.monotonic()
        try:
            response = await self._client.request(method, url, headers=headers, params=params)
        except httpx.TimeoutException as exc:
            raise AuthServiceError(
                f"Auth service {operation} timed out", reason="auth_service_timeout", latency_ms=_elapsed(started)
            ) from exc
        except httpx.TransportError as exc:
            raise AuthServiceError(
                f"Auth service {operation} is unreachable",
                reason="auth_service_unreachable",
                latency_ms=_elapsed(started),
            ) from exc
        except httpx.HTTPError as exc:
            raise AuthServiceError(
                f"Auth service {operation} returned an invalid response",
                reason="auth_service_invalid_response",
                latency_ms=_elapsed(started),
            ) from exc
        except RuntimeError as exc:
            # httpx raises RuntimeError once the pooled client is closed (shutdown or reload).
            raise AuthServiceError(
                f"Auth service {operation} is unreachable",
                reason="auth_service_unreachable",
                latency_ms=_elapsed(started),
            ) from exc
        latency_ms = _elapsed(started)
        # Capture the rotation before status checks or body parsing can reject the response.
        session_refresh_token = _sanitize_session_refresh_token(response.headers.get("x-session-refresh-token"))
        if not response.is_success:
            rejected = response.status_code in {401, 403}
            raise AuthServiceError(
                f"Auth service {operation} failed",
                status_code=response.status_code if rejected else 503,
                reason=_response_reason(response) or ("unknown" if rejected else "auth_service_error"),
                latency_ms=latency_ms,
                session_refresh_token=session_refresh_token,
            )
        return response, latency_ms, session_refresh_token

    async def get_session(self, session_id: str) -> dict[str, object]:
        response, latency_ms, session_refresh_token = await self._send(
            "GET", "get-session", "session lookup", headers={"X-Unique-Session-Id": session_id}
        )
        try:
            payload = response.json()
        except ValueError as exc:
            raise _invalid_response("session lookup", latency_ms, session_refresh_token=session_refresh_token) from exc
        if not isinstance(payload, dict):
            raise _invalid_response("session lookup", latency_ms, session_refresh_token=session_refresh_token)
        return payload

    async def get_auth_data(
        self,
        authorization: str,
        grace_params: dict[str, str],
    ) -> AuthDataResponse:
        """Validate a session and return auth data and response headers from axon-auth."""
        response, latency_ms, session_refresh_token = await self._send(
            "GET",
            "v2/get-auth-data",
            "identity lookup",
            headers={"Authorization": authorization},
            # In-session requests need identity and must preserve any rotated credentials.
            params={**grace_params, "refresh_expired": "true"},
        )
        try:
            return AuthDataResponse.model_validate(response.json())
        except (ValueError, ValidationError) as exc:
            raise _invalid_response("identity lookup", latency_ms, session_refresh_token=session_refresh_token) from exc

    async def verify_identity(self, authorization: str) -> dict[str, object]:
        """Obtain verified telemetry identity, preserving any refreshed session."""
        response, latency_ms, session_refresh_token = await self._send(
            "POST",
            "verify-auth-token",
            "identity verification",
            headers={"Authorization": authorization},
            params={"use_grace_period": "false", "enable_grace_period": "false"},
        )
        try:
            payload = response.json()
        except ValueError as exc:
            raise _invalid_response(
                "identity verification", latency_ms, session_refresh_token=session_refresh_token
            ) from exc

        if not isinstance(payload, dict) or payload.get("status") not in ("VERIFIED", "EXPIRED", "NOT_VERIFIED"):
            raise _invalid_response("identity verification", latency_ms, session_refresh_token=session_refresh_token)
        if payload["status"] == "NOT_VERIFIED":
            raise AuthServiceError(
                "Authentication failed",
                status_code=401,
                reason=_response_reason(response) or "unknown",
                latency_ms=latency_ms,
                session_refresh_token=session_refresh_token,
            )
        return payload

    async def verify_auth_token(
        self, authorization: str, *, refresh_expired: bool = False
    ) -> AuthSessionVerificationResult:
        """Verify a session, optionally refreshing expired access tokens for startup."""
        response, latency_ms, session_refresh_token = await self._send(
            "POST",
            "v2/verify-auth-token",
            "session verification",
            headers={"Authorization": authorization},
            params={"refresh_expired": str(refresh_expired).lower()},
        )
        try:
            payload = response.json()
            if isinstance(payload, dict):
                # Only the sanitized axon-auth reason code is surfaced, never a body "reason".
                payload = {key: value for key, value in payload.items() if key != "reason"}
            result = AuthSessionVerificationResult.model_validate(payload)
        except (ValueError, ValidationError) as exc:
            raise _invalid_response(
                "session verification", latency_ms, session_refresh_token=session_refresh_token
            ) from exc
        result.reason = None if result.status == "VERIFIED" else _response_reason(response) or "unknown"
        result._latency_ms = latency_ms
        return result

    async def close(self) -> None:
        await self._client.aclose()


def get_auth_service_client(request: Request) -> AuthServiceClient:
    """Return the shared client, or report that browser login is not configured."""
    client = getattr(request.app.state, AUTH_SERVICE_CLIENT_STATE_KEY, None)
    if not isinstance(client, AuthServiceClient):
        raise RuntimeError("Auth service client is not initialized")
    return client


def _elapsed(started: float) -> float:
    return round((time.monotonic() - started) * 1000, 1)


def _sanitize_session_refresh_token(value: str | None) -> str | None:
    """Accept only bounded, printable ASCII credentials safe for forwarding in headers."""
    if (
        isinstance(value, str)
        and value
        and len(value) < 1024 * 1024
        and all(33 <= ord(character) <= 126 for character in value)
    ):
        return value
    return None


def _invalid_response(
    operation: str, latency_ms: float, *, session_refresh_token: str | None = None
) -> AuthServiceError:
    return AuthServiceError(
        f"Auth service {operation} returned an invalid response",
        reason="auth_service_invalid_response",
        latency_ms=latency_ms,
        session_refresh_token=session_refresh_token,
    )


def _response_reason(response: httpx.Response) -> str | None:
    """Return the sanitized axon-auth reason, or None when an older auth service sent none."""
    value = response.headers.get(AUTH_SERVICE_REASON_HEADER)
    if value is None:
        try:
            payload = response.json()
        except ValueError:
            return None
        value = payload.get("reason_code") if isinstance(payload, dict) else None
        if value is None:
            return None
    return auth_service_reason(value)
