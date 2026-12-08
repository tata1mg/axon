"""Auth failures keep a sanitized reason, log it once, and hand it to the CLI."""

import asyncio
import logging
from collections.abc import Callable

import httpx
import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from starlette.responses import PlainTextResponse
from starlette.types import Receive, Scope, Send

from app.authentication import AuthenticatedSessionMiddleware, require_authenticated_user
from app.clients.auth_service import AUTH_SERVICE_CLIENT_STATE_KEY, AuthServiceClient, AuthServiceError
from app.core.config import AuthServiceSettings
from app.observability.context import REQUEST_ID
from app.observability.middleware import BackendObservabilityMiddleware
from app.routers.browser_login import router as browser_login_router

Handler = Callable[[httpx.Request], httpx.Response]


def auth_client(handler: Handler) -> AuthServiceClient:
    client = AuthServiceClient(AuthServiceSettings("https://auth.test/", "https://login.test/external-auth", 1, 1))
    asyncio.run(client._client.aclose())
    client._client = httpx.AsyncClient(base_url="https://auth.test/", transport=httpx.MockTransport(handler))
    return client


def auth_error(handler: Handler, call: str = "get_auth_data") -> AuthServiceError:
    client = auth_client(handler)

    async def run() -> AuthServiceError:
        try:
            with pytest.raises(AuthServiceError) as error:
                if call == "get_auth_data":
                    await client.get_auth_data("Bearer saved-secret", {})
                elif call == "verify_identity":
                    await client.verify_identity("Bearer saved-secret")
                else:
                    await client.verify_auth_token("Bearer saved-secret")
            return error.value
        finally:
            await client.close()

    return asyncio.run(run())


@pytest.mark.parametrize("call", ["get_auth_data", "verify_identity", "verify_auth_token"])
@pytest.mark.parametrize(
    "status,headers,body,expected_status,expected_reason",
    [
        (
            401,
            {"X-Auth-Reason": "refresh_token_already_used"},
            {"detail": "private"},
            401,
            "refresh_token_already_used",
        ),
        (403, {}, {"detail": "private", "reason_code": "subscription_expired"}, 403, "subscription_expired"),
        # The header wins over the body.
        (401, {"X-Auth-Reason": "session_expired"}, {"reason_code": "session_not_found"}, 401, "session_expired"),
        (401, {"X-Auth-Reason": "Bearer saved-secret"}, {}, 401, "unknown"),
        (401, {}, {"reason_code": {"nested": "saved-secret"}}, 401, "unknown"),
        # Older auth services send no reason at all.
        (401, {}, {"detail": "private"}, 401, "unknown"),
        (503, {"X-Auth-Reason": "supabase_rate_limited"}, {}, 503, "supabase_rate_limited"),
        (503, {}, {"detail": "x", "reason_code": "supabase_unavailable"}, 503, "supabase_unavailable"),
        (503, {"X-Auth-Reason": "auth_lookup_unavailable"}, {}, 503, "auth_lookup_unavailable"),
        (500, {}, {"detail": "private"}, 503, "auth_service_error"),
        (302, {"Location": "https://evil.test"}, {}, 503, "auth_service_error"),
    ],
)
def test_reason_parsed_and_sanitized(
    call: str, status: int, headers: dict, body: dict, expected_status: int, expected_reason: str
) -> None:
    error = auth_error(lambda _request: httpx.Response(status, headers=headers, json=body), call)
    assert error.status_code == expected_status
    assert error.reason == expected_reason
    assert isinstance(error.latency_ms, float)
    assert "secret" not in str(error) and "private" not in str(error)


@pytest.mark.parametrize("call", ["get_auth_data", "verify_identity", "verify_auth_token"])
@pytest.mark.parametrize(
    "failure,expected",
    [
        (httpx.ReadTimeout("slow"), "auth_service_timeout"),
        (httpx.ConnectTimeout("slow"), "auth_service_timeout"),
        (httpx.ConnectError("refused"), "auth_service_unreachable"),
        (httpx.RemoteProtocolError("closed"), "auth_service_unreachable"),
    ],
)
def test_transport_failures_map_to_backend_reasons(call: str, failure: Exception, expected: str) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        raise failure

    error = auth_error(handler, call)
    assert (error.status_code, error.reason) == (503, expected)


@pytest.mark.parametrize("call", ["get_auth_data", "verify_identity", "verify_auth_token"])
def test_closed_client_is_unreachable(call: str) -> None:
    client = auth_client(lambda _request: httpx.Response(200, json={"status": "VERIFIED"}))
    asyncio.run(client.close())

    async def run() -> AuthServiceError:
        with pytest.raises(AuthServiceError) as error:
            if call == "get_auth_data":
                await client.get_auth_data("Bearer saved-secret", {})
            elif call == "verify_identity":
                await client.verify_identity("Bearer saved-secret")
            else:
                await client.verify_auth_token("Bearer saved-secret")
        return error.value

    error = asyncio.run(run())
    assert (error.status_code, error.reason) == (503, "auth_service_unreachable")
    assert isinstance(error.latency_ms, float)


@pytest.mark.parametrize("call", ["get_auth_data", "verify_identity", "verify_auth_token"])
def test_invalid_success_body_is_invalid_response(call: str) -> None:
    error = auth_error(lambda _request: httpx.Response(200, content=b"not json"), call)
    assert (error.status_code, error.reason) == (503, "auth_service_invalid_response")


def test_not_verified_identity_carries_reason() -> None:
    error = auth_error(
        lambda _request: httpx.Response(200, json={"status": "NOT_VERIFIED", "reason_code": "session_expired"}),
        "verify_identity",
    )
    assert (error.status_code, error.reason) == (401, "session_expired")


def test_backend_reasons_are_sanitized() -> None:
    assert AuthServiceError("x", reason="credential_missing").reason == "credential_missing"
    assert AuthServiceError("x", reason="raw\r\nheader").reason == "unknown"
    assert AuthServiceError("x").reason == "unknown"


def test_request_id_forwarded_from_context() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"status": "VERIFIED"})

    client = auth_client(handler)

    async def run() -> None:
        try:
            await client.verify_auth_token("Bearer saved-secret")
            token = REQUEST_ID.set("req-123")
            try:
                await client.verify_auth_token("Bearer saved-secret")
            finally:
                REQUEST_ID.reset(token)
        finally:
            await client.close()

    asyncio.run(run())
    assert "x-request-id" not in seen[0].headers
    assert seen[1].headers["x-request-id"] == "req-123"


def guarded_app(handler: Handler) -> tuple[FastAPI, AuthServiceClient]:
    app = FastAPI()

    @app.get("/api/v1/items/{item_id}", dependencies=[Depends(require_authenticated_user)])
    async def item(item_id: str) -> dict[str, str]:
        return {"item": item_id}

    app.add_middleware(BackendObservabilityMiddleware)
    client = auth_client(handler)
    setattr(app.state, AUTH_SERVICE_CLIENT_STATE_KEY, client)
    return app, client


@pytest.mark.parametrize(
    "caller_request_id,forwarded",
    [("caller-req-1", "caller-req-1"), ("bad id with spaces", None)],
)
def test_route_guard_forwards_normalized_request_id(caller_request_id: str, forwarded: str | None) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"auth_data": {"user_id": 1}, "response_headers": {}})

    app, auth = guarded_app(handler)
    try:
        with TestClient(app) as client:
            response = client.get(
                "/api/v1/items/1", headers={"Authorization": "Bearer saved-secret", "X-Request-Id": caller_request_id}
            )
        assert response.status_code == 200
        assert seen[0].headers["x-request-id"] == (forwarded or response.headers["x-request-id"])
        assert seen[0].headers["x-request-id"] != "bad id with spaces"
    finally:
        asyncio.run(auth.close())


def test_route_guard_rejection_returns_reason_and_logs_once(caplog: pytest.LogCaptureFixture) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            401, headers={"X-Auth-Reason": "session_revoked_newer_login"}, json={"detail": "user@example.com"}
        )

    app, auth = guarded_app(handler)
    try:
        with caplog.at_level(logging.WARNING, logger="app.authentication"), TestClient(app) as client:
            response = client.get(
                "/api/v1/items/secret-item", headers={"Authorization": "Bearer saved-secret", "X-Request-Id": "req-7"}
            )
        assert response.status_code == 401
        assert response.json() == {"detail": "Authentication required"}
        assert response.headers["x-axon-auth-reason"] == "session_revoked_newer_login"
        assert response.headers["x-axon-error-source"] == "auth"
        assert response.headers["cache-control"] == "no-store"
        records = [record for record in caplog.records if record.name == "app.authentication"]
        assert len(records) == 1
        assert records[0].levelno == logging.WARNING
        message = records[0].getMessage()
        assert message.startswith("auth.reject reason=session_revoked_newer_login status=401 request_id=req-7 ")
        assert "route=/api/v1/items/{item_id} " in message
        assert "auth_latency_ms=" in message and "auth_latency_ms=none" not in message
        for private in ("saved-secret", "user@example.com", "secret-item"):
            assert private not in message
    finally:
        asyncio.run(auth.close())


def test_route_guard_closed_client_is_unreachable(caplog: pytest.LogCaptureFixture) -> None:
    app, auth = guarded_app(lambda _request: httpx.Response(200))
    asyncio.run(auth.close())
    with caplog.at_level(logging.WARNING, logger="app.authentication"), TestClient(app) as client:
        response = client.get("/api/v1/items/1", headers={"Authorization": "Bearer saved-secret"})
    assert response.status_code == 503
    assert response.headers["x-axon-auth-reason"] == "auth_service_unreachable"
    messages = [record.getMessage() for record in caplog.records if record.name == "app.authentication"]
    assert len(messages) == 1 and messages[0].startswith("auth.unavailable reason=auth_service_unreachable ")


def test_route_guard_missing_credential_reason() -> None:
    app, auth = guarded_app(lambda _request: httpx.Response(500))
    try:
        with TestClient(app) as client:
            response = client.get("/api/v1/items/1")
        assert response.status_code == 401
        assert response.headers["x-axon-auth-reason"] == "credential_missing"
        assert response.headers["x-axon-error-source"] == "auth"
    finally:
        asyncio.run(auth.close())


async def downstream(scope: Scope, receive: Receive, send: Send) -> None:
    await PlainTextResponse("proxied")(scope, receive, send)


def litellm_app(handler: Handler) -> tuple[FastAPI, AuthServiceClient]:
    app = FastAPI()
    app.mount("/litellm", AuthenticatedSessionMiddleware(downstream))
    client = auth_client(handler)
    setattr(app.state, AUTH_SERVICE_CLIENT_STATE_KEY, client)
    return app, client


@pytest.mark.parametrize(
    "headers,status,reason",
    [
        ({}, 401, "credential_missing"),
        ({"Authorization": "Basic saved-secret"}, 401, "credential_missing"),
        ({"Authorization": "Bearer saved-secret"}, 401, "refresh_token_not_found"),
    ],
)
def test_litellm_middleware_rejection_headers(headers: dict, status: int, reason: str) -> None:
    app, auth = litellm_app(
        lambda _request: httpx.Response(401, headers={"X-Auth-Reason": "refresh_token_not_found"}, json={})
    )
    try:
        with TestClient(app) as client:
            response = client.post("/litellm/v1/messages", headers=headers)
        assert response.status_code == status
        assert response.headers["x-axon-auth-reason"] == reason
        assert response.headers["x-axon-error-source"] == "auth"
        assert response.headers["cache-control"] == "no-store"
    finally:
        asyncio.run(auth.close())


def test_litellm_middleware_unavailable_logs_error(caplog: pytest.LogCaptureFixture) -> None:
    app, auth = litellm_app(lambda _request: httpx.Response(503, headers={"X-Auth-Reason": "supabase_unavailable"}))
    try:
        with caplog.at_level(logging.WARNING, logger="app.authentication"), TestClient(app) as client:
            response = client.post("/litellm/v1/messages", headers={"Authorization": "Bearer saved-secret"})
        assert response.status_code == 503
        assert response.json() == {"detail": "Auth service is unavailable"}
        assert response.headers["x-axon-auth-reason"] == "supabase_unavailable"
        assert response.headers["x-axon-error-source"] == "auth"
        records = [record for record in caplog.records if record.name == "app.authentication"]
        assert [record.levelno for record in records] == [logging.ERROR]
        assert records[0].getMessage().startswith("auth.unavailable reason=supabase_unavailable status=503 ")
    finally:
        asyncio.run(auth.close())


def test_litellm_middleware_success_has_no_auth_headers() -> None:
    app, auth = litellm_app(
        lambda _request: httpx.Response(
            200, json={"auth_data": {"user_id": 1, "user_email": "a@example.com"}, "response_headers": {}}
        )
    )
    try:
        with TestClient(app) as client:
            response = client.post("/litellm/v1/messages", headers={"Authorization": "Bearer saved-secret"})
        assert response.status_code == 200
        assert "x-axon-auth-reason" not in response.headers
        assert "x-axon-error-source" not in response.headers
    finally:
        asyncio.run(auth.close())


def verify_app(handler: Handler | None) -> tuple[FastAPI, AuthServiceClient | None]:
    app = FastAPI()
    app.include_router(browser_login_router)
    client = auth_client(handler) if handler is not None else None
    if client is not None:
        setattr(app.state, AUTH_SERVICE_CLIENT_STATE_KEY, client)
    return app, client


@pytest.mark.parametrize(
    "refresh_expired,headers,body,expected,logged",
    [
        (
            False,
            {},
            {"status": "NOT_VERIFIED", "reason_code": "refresh_token_already_used"},
            "refresh_token_already_used",
            True,
        ),
        # A read-only probe is expected to see EXPIRED: report it, but do not log a rejection.
        (
            False,
            {"X-Auth-Reason": "session_expired"},
            {"status": "EXPIRED", "reason_code": None},
            "session_expired",
            False,
        ),
        # A refreshing verification that still ends EXPIRED did fail.
        (
            True,
            {"X-Auth-Reason": "session_expired"},
            {"status": "EXPIRED", "reason_code": None},
            "session_expired",
            True,
        ),
        (False, {}, {"status": "NOT_VERIFIED", "reason_code": "not-a-known-code"}, "unknown", True),
        (False, {}, {"status": "NOT_VERIFIED", "reason": "saved-secret"}, "unknown", True),
        (False, {}, {"status": "VERIFIED", "reason_code": None}, None, False),
    ],
)
def test_verify_route_returns_reason(
    refresh_expired: bool,
    headers: dict,
    body: dict,
    expected: str | None,
    logged: bool,
    caplog: pytest.LogCaptureFixture,
) -> None:
    app, auth = verify_app(lambda _request: httpx.Response(200, headers=headers, json=body))
    try:
        with caplog.at_level(logging.WARNING, logger="app.authentication"), TestClient(app) as client:
            response = client.post(
                f"/api/v1/auth/verify-auth-token?refresh_expired={str(refresh_expired).lower()}",
                headers={"Authorization": "Bearer saved-secret"},
            )
        assert response.status_code == 200
        assert response.json() == {"status": body["status"], **({"reason": expected} if expected else {})}
        assert response.headers.get("x-axon-auth-reason") == expected
        assert "x-axon-error-source" not in response.headers
        messages = [record.getMessage() for record in caplog.records if record.name == "app.authentication"]
        assert len(messages) == (1 if logged else 0)
        if logged:
            assert messages[0].startswith(f"auth.reject reason={expected} status=200 ")
    finally:
        asyncio.run(auth.close())


def test_verify_route_refreshed_session_has_no_reason() -> None:
    app, auth = verify_app(
        lambda _request: httpx.Response(200, json={"status": "EXPIRED", "encrypted_session_data": "rotated-secret"})
    )
    try:
        with TestClient(app) as client:
            response = client.post(
                "/api/v1/auth/verify-auth-token?refresh_expired=true", headers={"Authorization": "Bearer saved-secret"}
            )
        assert response.json() == {"status": "VERIFIED"}
        assert "x-axon-auth-reason" not in response.headers
    finally:
        asyncio.run(auth.close())


def test_verify_route_closed_client_returns_unavailable() -> None:
    app, auth = verify_app(lambda _request: httpx.Response(200, json={"status": "VERIFIED"}))
    assert auth is not None
    asyncio.run(auth.close())
    with TestClient(app) as client:
        response = client.post("/api/v1/auth/verify-auth-token", headers={"Authorization": "Bearer saved-secret"})
    assert response.status_code == 503
    assert response.headers["x-axon-auth-reason"] == "auth_service_unreachable"
    assert response.headers["x-axon-error-source"] == "auth"
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "configured,headers,upstream,expected_status,expected_reason",
    [
        (True, {}, None, 401, "credential_missing"),
        (True, {"Authorization": "Bearer has space"}, None, 401, "credential_missing"),
        (True, {"Authorization": "Bearer saved-secret"}, (401, "session_not_found"), 401, "session_not_found"),
        (True, {"Authorization": "Bearer saved-secret"}, (503, "supabase_rate_limited"), 503, "supabase_rate_limited"),
        (False, {"Authorization": "Bearer saved-secret"}, None, 503, "auth_service_not_configured"),
    ],
)
def test_verify_route_failure_headers(
    configured: bool,
    headers: dict,
    upstream: tuple[int, str] | None,
    expected_status: int,
    expected_reason: str,
) -> None:
    status, reason = upstream or (500, "unused")
    app, auth = verify_app(
        (lambda _request: httpx.Response(status, headers={"X-Auth-Reason": reason}, json={})) if configured else None
    )
    try:
        with TestClient(app) as client:
            response = client.post("/api/v1/auth/verify-auth-token", headers=headers)
        assert response.status_code == expected_status
        assert response.headers["x-axon-auth-reason"] == expected_reason
        assert response.headers["x-axon-error-source"] == "auth"
        assert response.headers["cache-control"] == "no-store"
    finally:
        if auth is not None:
            asyncio.run(auth.close())
