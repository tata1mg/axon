"""Admin dashboard sign-in through an OIDC provider: start, callback, poll, refresh, denial."""

import time
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.clients.oidc import OIDC_CLIENT_STATE_KEY, pkce_challenge
from app.core.config import get_settings
from app.routers import admin_oidc
from app.routers.admin import router as admin_router
from app.services.admin import guards
from app.services.admin.guards import decode_credential, encode_credential, get_admin_audit_log
from tests.test_admin_dashboard import SETTINGS, FakeAudit, set_cookies
from tests.test_oidc_auth import FakeProvider, client_for, settings

SESSION_COOKIE = "axon-admin-session"


class TokenProvider(FakeProvider):
    """Records token requests and checks PKCE the way a real provider would."""

    def __init__(self) -> None:
        super().__init__()
        self.challenge: str | None = None
        self.forms: list[dict[str, list[str]]] = []
        self.admin_email = "root@example.com"

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            form = parse_qs(request.content.decode())
            self.forms.append(form)
            if request.headers.get("authorization") is None:
                return httpx.Response(401, json={"error": "invalid_client"})
            if form["grant_type"] == ["authorization_code"]:
                if pkce_challenge(form["code_verifier"][0]) != self.challenge:
                    return httpx.Response(400, json={"error": "invalid_grant"})
                nonce = self.nonce
            else:
                if form["refresh_token"] != ["refresh-1"]:
                    return httpx.Response(400, json={"error": "invalid_grant"})
                nonce = None
            access = self.token(aud="axon-admin", email=self.admin_email)
            id_token = self.token(aud="axon-admin", email=self.admin_email, nonce=nonce)
            return httpx.Response(
                200,
                json={"access_token": access, "refresh_token": "refresh-2", "id_token": id_token, "expires_in": 300},
            )
        return super().handler(request)


@pytest.fixture
def harness(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    provider = TokenProvider()
    audit = FakeAudit()
    app_settings = SimpleNamespace(admin_dashboard=SETTINGS, auth_service=None, oidc=settings())
    app = FastAPI()
    app.include_router(admin_router)
    app.include_router(admin_oidc.router)
    app.dependency_overrides[get_settings] = lambda: app_settings
    app.dependency_overrides[get_admin_audit_log] = lambda: audit
    monkeypatch.setattr(guards, "get_settings", lambda: app_settings)
    setattr(app.state, OIDC_CLIENT_STATE_KEY, client_for(provider))

    async def fake_resolve(identity: Any) -> Any:
        return SimpleNamespace(user_id=42, email=identity.email, name=identity.name)

    monkeypatch.setattr("app.services.auth.oidc.resolve_user", fake_resolve)
    outer = FastAPI()
    outer.mount("/axon", app)
    client = TestClient(outer, base_url="http://testserver/axon", headers={"X-Axon-Admin": "1"})
    return SimpleNamespace(client=client, provider=provider, audit=audit)


def start(harness: SimpleNamespace) -> dict[str, str]:
    response = harness.client.post("/api/v1/admin/login")
    assert response.status_code == 200
    query = {key: values[0] for key, values in parse_qs(urlsplit(response.json()["browser_url"]).query).items()}
    harness.provider.challenge = query["code_challenge"]
    harness.provider.nonce = query["nonce"]
    cookies = set_cookies(response)
    callback = cookies["axon-admin-oidc"]
    assert callback["samesite"].lower() == "lax" and callback["httponly"]
    assert callback["path"] == "/axon/api/v1/admin/oidc/callback"
    assert cookies["axon-admin-login"]["samesite"].lower() == "strict"
    return query


def test_full_sign_in_round_trip(harness: SimpleNamespace) -> None:
    query = start(harness)
    assert query["client_id"] == "axon-admin" and query["code_challenge_method"] == "S256"
    assert "offline_access" in query["scope"]

    # Before the callback the dashboard keeps waiting.
    assert harness.client.post("/api/v1/admin/login/poll").status_code == 202

    callback = harness.client.get(f"/api/v1/admin/oidc/callback?code=abc&state={query['state']}")
    assert callback.status_code == 200 and "signed in" in callback.text
    credential = decode_credential(set_cookies(callback)[SESSION_COOKIE].value)
    assert credential is not None and "refresh-2" in credential
    assert harness.audit.actions == ["admin.sign_in"]

    poll = harness.client.post("/api/v1/admin/login/poll")
    assert poll.status_code == 200
    assert poll.json()["session"]["user"] == {
        "id": "42",
        "email": "root@example.com",
        "name": "Dev User",
        "role": "admin",
    }
    assert harness.client.get("/api/v1/admin/session").status_code == 200


def test_callback_requires_the_matching_state(harness: SimpleNamespace) -> None:
    start(harness)
    callback = harness.client.get("/api/v1/admin/oidc/callback?code=abc&state=forged")
    assert callback.status_code == 400
    assert harness.provider.forms == []  # the code was never redeemed
    poll = harness.client.post("/api/v1/admin/login/poll")
    assert poll.status_code == 401


def test_callback_without_the_cookie_cannot_complete(harness: SimpleNamespace) -> None:
    query = start(harness)
    harness.client.cookies.clear()
    response = harness.client.get(f"/api/v1/admin/oidc/callback?code=abc&state={query['state']}")
    assert response.status_code == 400 and harness.provider.forms == []


def test_non_member_is_denied_and_audited(harness: SimpleNamespace) -> None:
    harness.provider.admin_email = "stranger@example.com"
    query = start(harness)
    callback = harness.client.get(f"/api/v1/admin/oidc/callback?code=abc&state={query['state']}")
    assert callback.status_code == 403 and SESSION_COOKIE not in set_cookies(callback)
    assert harness.audit.actions == ["admin.sign_in_denied"]
    assert harness.client.post("/api/v1/admin/login/poll").status_code == 403


def test_expired_access_token_is_refreshed_into_the_cookie(harness: SimpleNamespace) -> None:
    expired = harness.provider.token(aud="axon-admin", email="root@example.com", exp=int(time.time()) - 600)
    cookie = encode_credential(guards.oidc_admin_credential(expired, "refresh-1"))
    harness.client.cookies.set(SESSION_COOKIE, cookie, path="/axon/api/v1/admin")
    response = harness.client.get("/api/v1/admin/session")
    assert response.status_code == 200
    rotated = decode_credential(set_cookies(response)[SESSION_COOKIE].value)
    assert rotated is not None and "refresh-2" in rotated


def test_rejected_refresh_signs_out(harness: SimpleNamespace) -> None:
    expired = harness.provider.token(aud="axon-admin", email="root@example.com", exp=int(time.time()) - 600)
    cookie = encode_credential(guards.oidc_admin_credential(expired, "stale"))
    harness.client.cookies.set(SESSION_COOKIE, cookie, path="/axon/api/v1/admin")
    response = harness.client.get("/api/v1/admin/session")
    assert response.status_code == 401
