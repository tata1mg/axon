"""Today's LiteLLM spend for one verified Axon user."""

import math
import time
from collections import OrderedDict
from datetime import UTC, datetime

import httpx
from pydantic import BaseModel

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.identity import LiteLLMIdentityClient, LiteLLMIdentityError
from app.clients.litellm.transport import LiteLLMTransport
from app.core.config import LiteLLMSettings

USAGE_PATH = "/user/daily/activity/aggregated"
_CACHE_SECONDS = 30
_CACHE_MAX_ENTRIES = 1000
_TIMEOUT_SECONDS = 10


class DailyUsage(BaseModel):
    """LiteLLM keeps daily totals per UTC day, so ``date`` is always a UTC date."""

    date: str
    # Null when usage cannot be attributed to this user, never a guess.
    spend: float | None = None
    total_tokens: int | None = None
    requests: int | None = None


class LiteLLMUsageError(Exception):
    """A sanitized failure; never includes upstream content."""


class LiteLLMUsageClient:
    def __init__(self, settings: LiteLLMSettings, identity: LiteLLMIdentityClient, transport: LiteLLMTransport) -> None:
        self.settings = settings
        self._identity = identity
        self._transport = transport
        self._cache: OrderedDict[tuple[int, str, str], tuple[float, DailyUsage]] = OrderedDict()

    async def today(self, user: AuthenticatedUser) -> DailyUsage:
        date = datetime.now(UTC).date().isoformat()
        # Without identity sync every request uses one shared key, so no usage belongs to this user.
        if not self.settings.identity_sync_enabled or not self.settings.api_key:
            return DailyUsage(date=date)
        cache_key = (user.user_id, user.user_email.strip().casefold(), date)
        cached = self._cache.get(cache_key)
        if cached is not None and cached[0] > time.monotonic():
            return cached[1]
        usage = await self._fetch(user, date)
        self._cache[cache_key] = (time.monotonic() + _CACHE_SECONDS, usage)
        self._cache.move_to_end(cache_key)
        while len(self._cache) > _CACHE_MAX_ENTRIES:
            self._cache.popitem(last=False)
        return usage

    async def _fetch(self, user: AuthenticatedUser, date: str) -> DailyUsage:
        try:
            native_user_id = await self._identity.native_user_id(user)
        except LiteLLMIdentityError:
            raise LiteLLMUsageError("LiteLLM user lookup failed") from None
        if native_user_id is None:
            return DailyUsage(date=date)
        try:
            response = await self._transport.request(
                "GET",
                USAGE_PATH,
                api_key=self.settings.api_key,
                timeout_seconds=_TIMEOUT_SECONDS,
                params={
                    "start_date": date,
                    "end_date": date,
                    # Required: with the admin key, omitting it returns every user's usage.
                    "user_id": native_user_id,
                    "include_entity_breakdown": "false",
                    "api_key_limit": "1",
                },
            )
        except httpx.HTTPError:
            raise LiteLLMUsageError("LiteLLM usage request failed") from None
        if not response.is_success:
            raise LiteLLMUsageError(f"LiteLLM usage request rejected (HTTP {response.status_code})")
        try:
            return _parse(response.json(), date)
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            raise LiteLLMUsageError("Invalid LiteLLM usage response") from None


def _parse(payload: dict, date: str) -> DailyUsage:
    days = [day["metrics"] for day in payload["results"] if day["date"] == date]
    spend = sum(float(metrics["spend"]) for metrics in days)
    if not math.isfinite(spend) or spend < 0:
        raise ValueError("Invalid spend")
    return DailyUsage(
        date=date,
        spend=spend,
        total_tokens=sum(int(metrics.get("total_tokens") or 0) for metrics in days),
        requests=sum(int(metrics.get("api_requests") or 0) for metrics in days),
    )
