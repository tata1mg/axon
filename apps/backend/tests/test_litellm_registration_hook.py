"""The browser proxy reports successful invite registrations without touching the password."""

import asyncio
import base64
import json
from collections.abc import Callable
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from app.clients.litellm.identity import LiteLLMIdentityClient
from app.clients.litellm.transport import LiteLLMTransport
from app.core.config import LiteLLMOnboardingSettings, LiteLLMSettings
from app.proxies.litellm_ui import mount_litellm_ui_proxy
from app.services.litellm_onboarding import OnboardingService

BODY = b'{"password":"secret"}'


def onboarding_token(**claims: object) -> str:
    payload = {"user_id": "native-user", "invitation_link": "invite-token", **claims}
    return "header." + base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=") + ".signature"


def register(
    monkeypatch: pytest.MonkeyPatch,
    *,
    method: str = "POST",
    path: str = "/onboarding/claim_token",
    status: int = 200,
    token: str | None = None,
    enabled: bool = True,
    side_effect: Callable[..., None] | Exception | None = None,
) -> tuple[AsyncMock, httpx.Response]:
    hook = AsyncMock(side_effect=side_effect)
    monkeypatch.setattr(OnboardingService, "registered", hook)
    settings = LiteLLMSettings(
        upstream_url="http://litellm.test",
        upstream_root_path="/litellm-admin",
        connect_timeout_seconds=10,
        pool_timeout_seconds=10,
        max_connections=10,
        max_keepalive_connections=5,
        keepalive_expiry_seconds=5,
        api_key="backend-master-key",
        onboarding=LiteLLMOnboardingSettings(enabled=enabled, public_ui_base_url="https://axon.example"),
    )

    async def upstream(request: httpx.Request) -> httpx.Response:
        assert await request.aread() == BODY
        return httpx.Response(status, content=b"native")

    async def run() -> httpx.Response:
        transport = LiteLLMTransport(settings, client=httpx.AsyncClient(transport=httpx.MockTransport(upstream)))
        app = FastAPI()
        app.state.litellm_transport = transport
        app.state.litellm_identity_client = AsyncMock(spec=LiteLLMIdentityClient)
        mount_litellm_ui_proxy(app)
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="https://public.test"
            ) as client:
                return await client.request(
                    method,
                    "/litellm-admin" + path,
                    content=BODY,
                    headers={"authorization": "Bearer " + (onboarding_token() if token is None else token)},
                )
        finally:
            await transport.aclose()

    return hook, asyncio.run(run())


def test_successful_registration_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    hook, response = register(monkeypatch)
    assert (response.status_code, response.content) == (200, b"native")
    hook.assert_awaited_once_with("native-user", "invite-token")


@pytest.mark.parametrize(
    "options",
    [
        {"status": 401},
        {"method": "GET"},
        {"path": "/onboarding/get_token"},
        {"enabled": False},
        {"token": "sk-not-a-jwt"},
        {"token": "a.!!!.c"},
        {"token": onboarding_token(user_id=1)},
        {"token": onboarding_token(invitation_link="")},
    ],
)
def test_other_requests_are_not_reported(monkeypatch: pytest.MonkeyPatch, options: dict) -> None:
    hook, response = register(monkeypatch, **options)
    assert response.status_code == options.get("status", 200)
    hook.assert_not_awaited()


def test_hook_failure_never_affects_the_browser(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    _, response = register(monkeypatch, side_effect=RuntimeError("private detail"))
    assert (response.status_code, response.content) == (200, b"native")
    assert "registration_hook_failed exception_class=RuntimeError" in caplog.text
    assert "private detail" not in caplog.text
