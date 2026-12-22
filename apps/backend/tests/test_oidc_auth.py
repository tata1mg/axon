"""OIDC mode: config parsing, local token verification, email policy, user linking, and routes."""

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import asyncpg
import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import FastAPI
from fastapi.testclient import TestClient
from tortoise import Tortoise

from app.clients.auth_service import AuthServiceError
from app.clients.oidc import OIDC_CLIENT_STATE_KEY, OidcClient, OidcTokenError, OidcUnavailableError
from app.core.oidc import OidcSettings, parse_auth_mode, parse_oidc
from app.services.auth import users as users_module
from app.services.auth.oidc import authenticate_token, session_status, verified_identity
from app.services.auth.users import IdentityConflictError, VerifiedIdentity, resolve_user
from tests.test_session_database import disposable_db  # noqa: F401 - pytest fixture

ISSUER = "https://idp.example.com/realms/axon"
ROOT = Path(__file__).resolve().parents[1]
USERS_MIGRATION = (ROOT / "db/migrations/20261216120000_create_users.sql").read_text().split("-- migrate:down")[0]


class FakeProvider:
    """An in-memory OpenID provider: discovery, keys, userinfo and token endpoints."""

    def __init__(self) -> None:
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.kid = "key-1"
        self.userinfo: dict[str, Any] = {}
        self.requests: list[str] = []
        self.token_response: dict[str, Any] | None = None
        self.token_status = 200
        self.down = False

    def jwks(self) -> dict[str, Any]:
        public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
        return {"keys": [{**public, "kid": self.kid, "use": "sig", "alg": "RS256"}]}

    def token(self, **overrides: Any) -> str:
        now = int(time.time())
        claims = {
            "iss": ISSUER,
            "sub": "subject-1",
            "aud": "axon-cli",
            "iat": now,
            "exp": now + 300,
            "email": "Dev@Example.com",
            "email_verified": True,
            "name": "Dev User",
        }
        claims.update(overrides)
        claims = {key: value for key, value in claims.items() if value is not None}
        return jwt.encode(claims, self.key, algorithm="RS256", headers={"kid": self.kid})

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request.url.path)
        if self.down:
            raise httpx.ConnectError("down")
        path = request.url.path
        if path.endswith("/.well-known/openid-configuration"):
            return httpx.Response(
                200,
                json={
                    "issuer": ISSUER,
                    "jwks_uri": f"{ISSUER}/certs",
                    "token_endpoint": f"{ISSUER}/token",
                    "authorization_endpoint": f"{ISSUER}/auth",
                    "userinfo_endpoint": f"{ISSUER}/userinfo",
                    "device_authorization_endpoint": f"{ISSUER}/device",
                },
            )
        if path.endswith("/certs"):
            return httpx.Response(200, json=self.jwks())
        if path.endswith("/userinfo"):
            return httpx.Response(200, json=self.userinfo)
        if path.endswith("/token"):
            return httpx.Response(self.token_status, json=self.token_response or {"error": "invalid_grant"})
        return httpx.Response(404)


def settings(**overrides: Any) -> OidcSettings:
    values: dict[str, Any] = {
        "issuer": ISSUER,
        "cli_client_id": "axon-cli",
        "audiences": ("axon-cli", "axon-admin"),
        "admin_client_id": "axon-admin",
        "admin_client_secret": "s3cret",
        "admin_redirect_uri": "http://localhost:3000/api/v1/admin/oidc/callback",
    }
    values.update(overrides)
    return OidcSettings(**values)


def client_for(provider: FakeProvider, **overrides: Any) -> OidcClient:
    client = OidcClient(settings(**overrides))
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(provider.handler))
    return client


# ---- config -------------------------------------------------------------------------------


def test_auth_mode_defaults_to_axon_auth() -> None:
    assert parse_auth_mode({}) == "axon_auth"
    assert parse_oidc({"AUTH_SERVICE": {}}) is None


def test_oidc_config_parses_and_defaults_audiences() -> None:
    parsed = parse_oidc({"AUTH": {"MODE": "oidc", "OIDC": {"ISSUER": ISSUER, "CLI_CLIENT_ID": "axon-cli"}}})
    assert parsed is not None
    assert parsed.audiences == ("axon-cli",)
    assert "offline_access" in parsed.scopes
    assert not parsed.admin_configured


@pytest.mark.parametrize(
    ("oidc", "message"),
    [
        ({"ISSUER": "http://idp.example.com", "CLI_CLIENT_ID": "x"}, "HTTPS"),
        ({"ISSUER": ISSUER, "CLI_CLIENT_ID": "x", "ADMIN_CLIENT_ID": "a"}, "set together"),
        ({"ISSUER": ISSUER, "CLI_CLIENT_ID": "x", "ALGORITHMS": ["HS256"]}, "asymmetric"),
        ({"ISSUER": ISSUER, "CLI_CLIENT_ID": "x", "SCOPES": ["email"]}, "openid"),
    ],
)
def test_oidc_config_rejects_unsafe_values(oidc: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        parse_oidc({"AUTH": {"MODE": "oidc", "OIDC": oidc}})


def test_loopback_http_issuer_is_allowed_for_local_development() -> None:
    parsed = parse_oidc(
        {"AUTH": {"MODE": "oidc", "OIDC": {"ISSUER": "http://127.0.0.1:5556/dex", "CLI_CLIENT_ID": "x"}}}
    )
    assert parsed is not None and parsed.issuer == "http://127.0.0.1:5556/dex"


# ---- token verification -------------------------------------------------------------------


def test_valid_token_verifies_and_keys_are_cached() -> None:
    provider = FakeProvider()
    client = client_for(provider)

    async def check() -> None:
        claims = await client.verify_access_token(provider.token())
        assert claims["sub"] == "subject-1"
        await client.verify_access_token(provider.token())
        # One discovery and one key fetch serve every later request.
        assert provider.requests.count("/realms/axon/certs") == 1

    asyncio.run(check())


@pytest.mark.parametrize(
    ("overrides", "reason"),
    [
        ({"exp": int(time.time()) - 600}, "session_expired"),
        ({"aud": "someone-else"}, "access_token_invalid"),
        ({"iss": "https://evil.example.com"}, "access_token_invalid"),
        ({"sub": None}, "access_token_invalid"),
    ],
)
def test_rejected_tokens_report_a_reason(overrides: dict[str, Any], reason: str) -> None:
    provider = FakeProvider()
    client = client_for(provider)
    with pytest.raises(OidcTokenError) as raised:
        asyncio.run(client.verify_access_token(provider.token(**overrides)))
    assert raised.value.reason == reason


def test_symmetric_and_unsigned_tokens_are_rejected() -> None:
    provider = FakeProvider()
    client = client_for(provider)
    forged = jwt.encode({"iss": ISSUER, "sub": "x", "aud": "axon-cli", "exp": time.time() + 60}, "secret", "HS256")
    unsigned = jwt.encode({"iss": ISSUER, "sub": "x", "aud": "axon-cli", "exp": time.time() + 60}, None, "none")
    for token in (forged, unsigned, "not-a-jwt"):
        with pytest.raises(OidcTokenError):
            asyncio.run(client.verify_access_token(token))


def test_a_token_signed_by_another_key_is_rejected() -> None:
    provider, impostor = FakeProvider(), FakeProvider()
    client = client_for(provider)
    with pytest.raises(OidcTokenError):
        asyncio.run(client.verify_access_token(impostor.token()))


def test_unknown_kid_refetches_keys_once_after_rotation() -> None:
    provider = FakeProvider()
    client = client_for(provider)

    async def check() -> None:
        await client.verify_access_token(provider.token())
        provider.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        provider.kid = "key-2"
        client._jwks_fetched_at = 0  # past the refetch rate limit
        claims = await client.verify_access_token(provider.token())
        assert claims["sub"] == "subject-1"

    asyncio.run(check())


def test_provider_outage_before_first_fetch_is_unavailable_not_rejected() -> None:
    provider = FakeProvider()
    provider.down = True
    client = client_for(provider)
    with pytest.raises(OidcUnavailableError):
        asyncio.run(client.verify_access_token(provider.token()))


# ---- email policy -------------------------------------------------------------------------


def test_identity_uses_token_claims_and_normalizes_email() -> None:
    provider = FakeProvider()
    identity = asyncio.run(verified_identity(client_for(provider), provider.token()))
    assert identity == VerifiedIdentity(ISSUER, "subject-1", "dev@example.com", "Dev User", True)
    assert "/realms/axon/userinfo" not in provider.requests


def test_missing_profile_claims_fall_back_to_userinfo() -> None:
    provider = FakeProvider()
    provider.userinfo = {"sub": "subject-1", "email": "info@example.com", "email_verified": True, "name": "Info"}
    identity = asyncio.run(
        verified_identity(client_for(provider), provider.token(email=None, email_verified=None, name=None))
    )
    assert (identity.email, identity.name) == ("info@example.com", "Info")


def test_userinfo_for_another_subject_is_rejected() -> None:
    provider = FakeProvider()
    provider.userinfo = {"sub": "someone-else", "email": "x@example.com", "email_verified": True}
    with pytest.raises(AuthServiceError) as raised:
        asyncio.run(verified_identity(client_for(provider), provider.token(email=None, email_verified=None)))
    assert raised.value.reason == "access_token_invalid"


@pytest.mark.parametrize(
    ("claims", "client_overrides", "status", "reason"),
    [
        ({"email_verified": False}, {}, 403, "email_unverified"),
        ({}, {"allowed_email_domains": frozenset({"corp.example"})}, 403, "email_domain_not_allowed"),
        ({"email": "not-an-email"}, {}, 401, "email_missing"),
    ],
)
def test_email_policy(claims: dict[str, Any], client_overrides: dict[str, Any], status: int, reason: str) -> None:
    provider = FakeProvider()
    with pytest.raises(AuthServiceError) as raised:
        asyncio.run(verified_identity(client_for(provider, **client_overrides), provider.token(**claims)))
    assert (raised.value.status_code, raised.value.reason) == (status, reason)


def test_unverified_email_is_allowed_when_policy_is_off() -> None:
    provider = FakeProvider()
    identity = asyncio.run(
        verified_identity(client_for(provider, require_email_verified=False), provider.token(email_verified=False))
    )
    assert identity.email_verified is False


def test_session_status_maps_rejections_and_raises_on_outage(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = FakeProvider()
    client = client_for(provider)

    async def fake_resolve(identity: VerifiedIdentity) -> Any:
        return SimpleNamespace(user_id=42, email=identity.email, name=identity.name)

    monkeypatch.setattr("app.services.auth.oidc.resolve_user", fake_resolve)

    async def check() -> None:
        assert await session_status(client, provider.token()) == ("VERIFIED", None)
        assert await session_status(client, provider.token(exp=int(time.time()) - 600)) == (
            "EXPIRED",
            "session_expired",
        )
        assert await session_status(client, provider.token(aud="x")) == ("NOT_VERIFIED", "access_token_invalid")
        auth = await authenticate_token(client, provider.token())
        assert (auth.user_id, auth.user_email) == (42, "dev@example.com")
        provider.down = True
        fresh = client_for(provider)
        with pytest.raises(AuthServiceError) as raised:
            await session_status(fresh, provider.token())
        assert raised.value.status_code == 503

    asyncio.run(check())


# ---- user linking (opt-in disposable Postgres) ---------------------------------------------


def identity(subject: str = "subject-1", email: str = "dev@example.com", **overrides: Any) -> VerifiedIdentity:
    values: dict[str, Any] = {
        "issuer": ISSUER,
        "subject": subject,
        "email": email,
        "name": "Dev",
        "email_verified": True,
    }
    values.update(overrides)
    return VerifiedIdentity(**values)


def test_users_link_imported_ids_and_create_new_ones(disposable_db: str) -> None:  # noqa: F811
    async def check() -> None:
        db = await asyncpg.connect(disposable_db)
        try:
            await db.execute(USERS_MIGRATION)
            # As the axon-auth import leaves them: explicit IDs, no provider identity yet.
            await db.execute(
                'INSERT INTO "META_HARNESS_users" (id, email, name) VALUES '
                "(42, 'dev@example.com', 'Old'), (77, 'other@example.com', NULL), (90, 'moved@example.com', NULL)"
            )
            await db.execute("SELECT setval(pg_get_serial_sequence('\"META_HARNESS_users\"', 'id'), 90)")
            await db.execute(
                "UPDATE \"META_HARNESS_users\" SET oidc_issuer = 'https://old-idp.example.com', oidc_subject = 'old' "
                "WHERE id = 90"
            )
        finally:
            await db.close()

        await Tortoise.init(
            db_url=disposable_db.replace("postgresql://", "asyncpg://"), modules={"models": ["app.models"]}
        )
        users_module.clear_user_cache()
        try:
            # First sign-in links the imported row and keeps its ID.
            assert (await resolve_user(identity())).user_id == 42
            users_module.clear_user_cache()
            # Later sign-ins find it by subject, even after an email change at the provider.
            changed = await resolve_user(identity(email="dev.renamed@example.com"))
            assert changed.user_id == 42
            # A brand-new person gets an ID above every imported one.
            new = await resolve_user(identity(subject="subject-new", email="new@example.com"))
            assert new.user_id > 90
            # A row bound to a provider this deployment no longer uses is relinked.
            assert (await resolve_user(identity(subject="subject-moved", email="moved@example.com"))).user_id == 90
            # Same issuer, different subject for an already-linked email: refused.
            with pytest.raises(IdentityConflictError):
                await resolve_user(identity(subject="subject-impostor", email="new@example.com"))
            # An unverified email never takes over an imported account.
            with pytest.raises(IdentityConflictError):
                await resolve_user(identity(subject="subject-x", email="other@example.com", email_verified=False))
        finally:
            await Tortoise.close_connections()
            users_module.clear_user_cache()

        db = await asyncpg.connect(disposable_db)
        try:
            row = await db.fetchrow('SELECT email, oidc_subject FROM "META_HARNESS_users" WHERE id = 42')
            assert dict(row) == {"email": "dev.renamed@example.com", "oidc_subject": "subject-1"}
        finally:
            await db.close()

    asyncio.run(check())


# ---- routes ---------------------------------------------------------------------------------


def oidc_app(monkeypatch: pytest.MonkeyPatch, provider: FakeProvider) -> TestClient:
    from app.routers import browser_login

    oidc = settings()
    fake_settings = SimpleNamespace(oidc=oidc, auth_service=None)
    monkeypatch.setattr(browser_login, "get_settings", lambda: fake_settings)

    async def fake_resolve(found: VerifiedIdentity) -> Any:
        return SimpleNamespace(user_id=42, email=found.email, name=found.name)

    monkeypatch.setattr("app.services.auth.oidc.resolve_user", fake_resolve)
    app = FastAPI()
    app.include_router(browser_login.router)
    setattr(app.state, OIDC_CLIENT_STATE_KEY, client_for(provider))
    return TestClient(app)


def test_auth_config_route_publishes_only_public_client_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    client = oidc_app(monkeypatch, FakeProvider())
    response = client.get("/api/v1/auth/config")
    assert response.status_code == 200
    assert response.json() == {
        "mode": "oidc",
        "issuer": ISSUER,
        "client_id": "axon-cli",
        "scopes": ["openid", "email", "profile", "offline_access"],
    }
    assert "s3cret" not in response.text


def test_verify_route_reports_status_without_rotation(monkeypatch: pytest.MonkeyPatch) -> None:
    provider = FakeProvider()
    client = oidc_app(monkeypatch, provider)
    ok = client.post(
        "/api/v1/auth/verify-auth-token?refresh_expired=true",
        headers={"Authorization": f"Bearer {provider.token()}"},
    )
    assert ok.json() == {"status": "VERIFIED"}
    assert "x-session-refresh-token" not in ok.headers
    expired = client.post(
        "/api/v1/auth/verify-auth-token",
        headers={"Authorization": f"Bearer {provider.token(exp=int(time.time()) - 600)}"},
    )
    assert expired.json() == {"status": "EXPIRED", "reason": "session_expired"}
    missing = client.post("/api/v1/auth/verify-auth-token", headers={"Authorization": "Basic abc"})
    assert missing.status_code == 401
