"""Strict, sanitized invitation operations; creation timeouts are not safe to replay."""

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import httpx

from app.clients.litellm.transport import LiteLLMTransport
from app.core.config import LiteLLMSettings


class LiteLLMOnboardingError(Exception):
    def __init__(
        self,
        code: str,
        *,
        retryable: bool = False,
        ambiguous: bool = False,
        retry_after_seconds: int | None = None,
    ) -> None:
        # Codes are application-owned constants; never interpolate upstream content.
        super().__init__(code)
        self.code = code
        self.retryable = retryable
        self.ambiguous = ambiguous
        self.retry_after_seconds = retry_after_seconds


def _timestamp(value: object) -> datetime:
    if not isinstance(value, str):
        raise ValueError("Missing invitation timestamp")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("Invitation timestamps must include a timezone")
    return parsed.astimezone(UTC)


@dataclass(frozen=True, slots=True, repr=False)
class LiteLLMInvitation:
    invitation_id: str
    user_id: str
    is_accepted: bool
    created_at: datetime
    expires_at: datetime

    @classmethod
    def parse(cls, payload: Any, user_id: str, invitation_id: str | None = None) -> "LiteLLMInvitation":
        if not isinstance(payload, dict):
            raise ValueError("Invalid invitation response")
        native_id = payload.get("id")
        if (
            not isinstance(native_id, str)
            or not 1 <= len(native_id) <= 256
            or any(ord(char) <= 32 or ord(char) >= 127 for char in native_id)
            or (invitation_id is not None and native_id != invitation_id)
            or payload.get("user_id") != user_id
            or type(payload.get("is_accepted")) is not bool
        ):
            raise ValueError("Invalid invitation binding")
        created_at = _timestamp(payload.get("created_at"))
        expires_at = _timestamp(payload.get("expires_at"))
        if expires_at <= created_at:
            raise ValueError("Invalid invitation expiration")
        return cls(native_id, user_id, payload["is_accepted"], created_at, expires_at)


class LiteLLMInvitationClient:
    def __init__(self, settings: LiteLLMSettings, transport: LiteLLMTransport) -> None:
        self.settings = settings
        self.transport = transport

    async def _request(self, user_id: str, invitation_id: str | None) -> LiteLLMInvitation:
        creating = invitation_id is None
        try:
            response = await self.transport.request(
                "POST" if creating else "GET",
                "/invitation/new" if creating else "/invitation/info",
                api_key=self.settings.api_key,
                timeout_seconds=self.settings.identity_sync_timeout_seconds,
                params=None if creating else {"invitation_id": invitation_id},
                payload={"user_id": user_id} if creating else None,
            )
        except httpx.HTTPError:
            raise LiteLLMOnboardingError(
                "invitation_creation_uncertain" if creating else "invitation_status_unavailable",
                retryable=not creating,
                ambiguous=creating,
            ) from None
        if not response.is_success:
            retry_after = response.headers.get("retry-after", "")
            retry_seconds = (
                min(int(retry_after), 86400)
                if retry_after.isascii() and retry_after.isdecimal() and len(retry_after) <= 8
                else None
            )
            # A server failure may occur after persistence. Only explicit rejection
            # responses are safe to treat as a failed creation rather than unknown.
            uncertain = creating and response.status_code not in {400, 401, 403, 404, 405, 422, 429}
            retryable = not uncertain and (response.status_code == 429 or response.status_code >= 500)
            raise LiteLLMOnboardingError(
                "invitation_creation_uncertain" if uncertain else "invitation_request_rejected",
                retryable=retryable,
                ambiguous=uncertain,
                retry_after_seconds=retry_seconds,
            )
        try:
            return LiteLLMInvitation.parse(response.json(), user_id, invitation_id)
        except (ValueError, TypeError, OverflowError):
            raise LiteLLMOnboardingError(
                "invitation_creation_uncertain" if creating else "invitation_response_invalid",
                ambiguous=creating,
            ) from None

    async def info(self, user_id: str, invitation_id: str) -> LiteLLMInvitation:
        return await self._request(user_id, invitation_id)

    async def create(self, user_id: str) -> LiteLLMInvitation:
        return await self._request(user_id, None)
