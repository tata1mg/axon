"""Daily usage is always scoped to the verified user and never leaks upstream content."""

import asyncio
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.identity import LiteLLMIdentityClient, LiteLLMIdentityError
from app.clients.litellm.usage import USAGE_PATH, LiteLLMUsageClient, LiteLLMUsageError

USER = AuthenticatedUser(user_id=42, user_email="User@Example.com ")
TODAY = datetime.now(UTC).date().isoformat()


def usage_client(
    payload: object = None, *, status: int = 200, native: str | None = "native-user", sync: bool = True
) -> LiteLLMUsageClient:
    settings = SimpleNamespace(identity_sync_enabled=sync, api_key="sk-admin")
    identity = MagicMock()
    identity.native_user_id = AsyncMock(return_value=native)
    transport = MagicMock()
    transport.request = AsyncMock(return_value=httpx.Response(status, json=payload))
    return LiteLLMUsageClient(settings, identity, transport)


def day(date: str = TODAY, **metrics: object) -> dict[str, object]:
    return {"date": date, "metrics": {"spend": 2.41, "total_tokens": 900, "api_requests": 7, **metrics}}


def test_returns_only_today_for_the_verified_user_and_caches_it() -> None:
    client = usage_client({"results": [day(), day("2020-01-01", spend=99)]})
    usage = asyncio.run(client.today(USER))
    assert (usage.date, usage.spend, usage.total_tokens, usage.requests) == (TODAY, 2.41, 900, 7)
    call = client._transport.request.await_args
    assert call.args == ("GET", USAGE_PATH)
    assert call.kwargs["params"]["user_id"] == "native-user"
    assert (call.kwargs["params"]["start_date"], call.kwargs["params"]["end_date"]) == (TODAY, TODAY)
    asyncio.run(client.today(USER))
    client._transport.request.assert_awaited_once()
    asyncio.run(client.today(AuthenticatedUser(user_id=43, user_email="other@example.com")))
    assert client._transport.request.await_count == 2


def test_no_activity_is_zero() -> None:
    assert asyncio.run(usage_client({"results": []}).today(USER)).spend == 0


@pytest.mark.parametrize("options", [{"native": None}, {"sync": False}])
def test_unattributable_usage_is_never_requested(options: dict[str, object]) -> None:
    client = usage_client({"results": [day()]}, **options)
    assert asyncio.run(client.today(USER)).spend is None
    client._transport.request.assert_not_awaited()


@pytest.mark.parametrize(
    ("payload", "status"),
    [
        ({"detail": "secret"}, 500),
        ({"detail": "secret"}, 200),
        ([], 200),
        ({"results": [day(spend=-1)]}, 200),
        ({"results": [day(spend="secret")]}, 200),
    ],
)
def test_failures_are_sanitized_and_not_cached(payload: object, status: int) -> None:
    client = usage_client(payload, status=status)
    for _ in range(2):
        with pytest.raises(LiteLLMUsageError) as error:
            asyncio.run(client.today(USER))
        assert "secret" not in str(error.value)
    assert client._transport.request.await_count == 2


def test_identity_failure_is_reported_without_a_usage_request() -> None:
    client = usage_client()
    client._identity.native_user_id.side_effect = LiteLLMIdentityError("x")
    with pytest.raises(LiteLLMUsageError):
        asyncio.run(client.today(USER))
    client._transport.request.assert_not_awaited()


@pytest.mark.parametrize(
    ("record", "expected"),
    [
        (None, None),
        ({"user_id": "native", "metadata": {"axon_user_id": "42"}}, "native"),
        ({"user_id": "native", "metadata": {"axon_user_id": "7"}}, None),
        ({"user_id": "native", "metadata": {}}, None),
    ],
)
def test_native_user_must_be_bound_to_the_axon_user(record: dict | None, expected: str | None) -> None:
    identity = LiteLLMIdentityClient(MagicMock(), MagicMock())
    identity._user_by_email = AsyncMock(return_value=record)
    assert asyncio.run(identity.native_user_id(USER)) == expected
    identity._user_by_email.assert_awaited_once_with("user@example.com")
