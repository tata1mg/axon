"""Inline invitation delivery reuses saved invitations and records SMTP outcomes."""

import asyncio
from dataclasses import replace
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.invitations import LiteLLMOnboardingError
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMUserOnboarding
from app.services.email import EmailDeliveryError
from app.services.litellm_onboarding import OnboardingService, OnboardingStore
from tests.test_smtp_config import invitation_info, invitation_row, smtp_service

USER = AuthenticatedUser(user_id=42, user_email="recipient@example.com")


def service() -> OnboardingService:
    settings = LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example")
    row = invitation_row(status="pending")
    row.save = AsyncMock()
    identity = MagicMock()
    identity.onboarding_user = AsyncMock(return_value={"user_id": row.litellm_user_id})
    invitations = MagicMock()
    invitations.info = AsyncMock(return_value=invitation_info())
    delivery = OnboardingService(settings, identity, invitations, smtp_service())
    delivery.store = MagicMock(spec=OnboardingStore)
    delivery.store.get = AsyncMock(return_value=row)
    delivery.store.begin = AsyncMock(return_value=(row, True))
    delivery.store.current = AsyncMock(return_value=True)

    async def finish(
        record: LiteLLMUserOnboarding, error_code: str | None = None, *, ambiguous: bool = False
    ) -> LiteLLMUserOnboarding:
        record.status = "ambiguous" if ambiguous else "failed" if error_code else "sent"
        record.last_error_code = error_code
        if error_code is None:
            record.email_sent_at = datetime.now(UTC)
        return record

    delivery.store.finish = AsyncMock(side_effect=finish)
    delivery.email.send = AsyncMock()
    return delivery


def test_enabled_onboarding_rejects_disabled_smtp() -> None:
    delivery = service()
    delivery.email.settings = replace(delivery.email.settings, enabled=False)
    with pytest.raises(ValueError, match="SMTP must be enabled"):
        OnboardingService(delivery.settings, delivery.identity, delivery.invitations, delivery.email)


def test_disabled_onboarding_does_not_claim_work() -> None:
    delivery = service()
    delivery.settings = replace(delivery.settings, enabled=False)
    assert asyncio.run(delivery.ensure(USER)).status == "disabled"
    delivery.store.get.assert_not_awaited()
    delivery.store.begin.assert_not_awaited()


def test_no_pending_delivery_is_a_noop() -> None:
    delivery = service()
    row = invitation_row(email_sent_at=datetime.now(UTC), status="sent")
    delivery.store.get.return_value = row
    delivery.store.begin.return_value = (row, False)
    assert asyncio.run(delivery.ensure(USER)).status == "pending"
    delivery.invitations.info.assert_awaited_once_with(row.litellm_user_id, row.invitation_id)
    delivery.email.send.assert_not_awaited()
    delivery.identity.onboarding_user.assert_not_awaited()


def test_success_marks_only_email_delivery() -> None:
    delivery = service()
    row = delivery.store.begin.return_value[0]
    view = asyncio.run(delivery.ensure(USER))
    assert view.status == "pending"
    assert view.email_sent is True
    delivery.store.finish.assert_awaited_once_with(row)
    delivery.email.send.assert_awaited_once()
    assert "invitation_status" not in row._meta.fields_map
    assert "invitation_expires_at" not in row._meta.fields_map

    # Acceptance and rollback are read from LiteLLM, never written back.
    invitation = delivery.invitations.info.return_value
    delivery.invitations.info.return_value = replace(invitation, is_accepted=True)
    assert asyncio.run(delivery.status(USER)).status == "complete"
    delivery.invitations.info.return_value = invitation
    assert asyncio.run(delivery.status(USER)).status == "pending"
    delivery.invitations.info.side_effect = LiteLLMOnboardingError("invitation_status_unavailable", retryable=True)
    unavailable = asyncio.run(delivery.status(USER))
    assert unavailable.status == "unavailable"
    assert unavailable.invitation_url is None
    assert unavailable.invitation_expires_at is None
    assert unavailable.email_sent is True


@pytest.mark.parametrize(
    "error",
    [
        EmailDeliveryError("smtp_authentication_failed"),
        EmailDeliveryError("smtp_temporarily_unavailable", retryable=True),
        EmailDeliveryError("smtp_delivery_uncertain", ambiguous=True),
    ],
)
def test_delivery_failures_are_recorded_separately(error: EmailDeliveryError) -> None:
    delivery = service()
    delivery.email.send.side_effect = error
    asyncio.run(delivery.ensure(USER))
    row = delivery.store.begin.return_value[0]
    delivery.store.finish.assert_awaited_once_with(row, error.code, ambiguous=error.ambiguous)
    assert row.invitation_id == "private-invitation-token"


def test_identity_change_before_smtp_prevents_send() -> None:
    delivery = service()
    delivery.store.current.return_value = False
    asyncio.run(delivery.ensure(USER))
    delivery.email.send.assert_not_awaited()
    assert delivery.store.finish.call_args.args[1] == "smtp_identity_changed"


@pytest.mark.parametrize("error", [TimeoutError(), asyncio.CancelledError(), RuntimeError("private token")])
def test_unknown_or_cancelled_delivery_is_not_retryable(error: BaseException) -> None:
    delivery = service()
    delivery.email.send.side_effect = error
    if isinstance(error, asyncio.CancelledError):
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(delivery.ensure(USER))
    else:
        asyncio.run(delivery.ensure(USER))
    assert delivery.store.finish.call_args.kwargs["ambiguous"] is True
    assert "private" not in delivery.store.finish.call_args.args[1]


@pytest.mark.parametrize(
    "error_code,ambiguous,state",
    [
        (None, False, "sent"),
        ("smtp_authentication_failed", False, "failed"),
        ("smtp_delivery_uncertain", True, "ambiguous"),
    ],
)
def test_durable_outcomes_and_retry_delay(
    monkeypatch: pytest.MonkeyPatch, error_code: str | None, ambiguous: bool, state: str
) -> None:
    row = invitation_row()
    query = MagicMock()
    query.update = AsyncMock(return_value=1)
    monkeypatch.setattr("app.services.litellm_onboarding.LiteLLMUserOnboarding.filter", lambda **kwargs: query)
    monkeypatch.setattr("app.services.litellm_onboarding.LiteLLMUserOnboarding.get", AsyncMock(return_value=row))
    asyncio.run(OnboardingStore(LiteLLMOnboardingSettings()).finish(row, error_code, ambiguous=ambiguous))
    values = query.update.call_args.kwargs
    assert values["status"] == state
    assert (values.get("email_sent_at") is not None) == (state == "sent")
    if error_code:
        assert "email_sent_at" not in values
    assert "next_attempt_at" not in values
    assert "invitation_id" not in values


def test_retry_budget_exhaustion_blocks_email_only() -> None:
    delivery = service()
    delivery.email.send.side_effect = [EmailDeliveryError("smtp_connection_failed", retryable=True), None]
    asyncio.run(delivery.ensure(USER))
    assert delivery.email.send.await_count == 1
    # There is no timer or worker: only a later explicit ensure can try again.
    asyncio.run(delivery.ensure(USER))
    assert delivery.email.send.await_count == 2
    delivery.invitations.info.assert_awaited()
