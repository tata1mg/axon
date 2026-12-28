"""Automatic once-per-user invite links, explicit regeneration, and sanitized failures."""

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.identity import LiteLLMIdentityError
from app.clients.litellm.invitations import LiteLLMInvitation, LiteLLMOnboardingError
from app.core.config import ConfigurationError, LiteLLMOnboardingSettings, _litellm_onboarding
from app.models.litellm_onboarding import LiteLLMDashboardInvitation
from app.services.litellm_onboarding import OnboardingService, OnboardingStore, normalized_email

USER = AuthenticatedUser(user_id=42, user_email="Recipient@Example.com ")
SETTINGS = LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example/litellm-admin")


def invitation_info(**values: object) -> LiteLLMInvitation:
    now = datetime.now(UTC)
    return LiteLLMInvitation(
        **{
            "invitation_id": "private-invitation-token",
            "user_id": "native-user",
            "is_accepted": False,
            "created_at": now,
            "expires_at": now + timedelta(days=7),
            **values,
        }
    )


def invitation_row(**values: object) -> LiteLLMDashboardInvitation:
    now = datetime.now(UTC)
    return LiteLLMDashboardInvitation(
        **{
            "id": 1,
            "axon_user_id": 42,
            "user_email": "recipient@example.com",
            "status": "created",
            "litellm_user_id": "native-user",
            "invitation_id": "private-invitation-token",
            "invitation_created_at": now,
            "invitation_expires_at": now + timedelta(days=7),
            "invitations_created": 1,
            "updated_at": now,
            **values,
        }
    )


def service(row: LiteLLMDashboardInvitation | None = None) -> OnboardingService:
    identity = MagicMock()
    identity.onboarding_user = AsyncMock(return_value={"user_id": "native-user"})
    identity.join_access_groups = AsyncMock()
    invitations = MagicMock()
    invitations.create = AsyncMock(return_value=invitation_info())
    invitations.info = AsyncMock(return_value=invitation_info())
    onboarding = OnboardingService(SETTINGS, identity, invitations)
    onboarding.store = MagicMock(spec=OnboardingStore)
    onboarding.store.stale_before.return_value = datetime.now(UTC) - timedelta(minutes=2)
    onboarding.store.get = AsyncMock(return_value=row)
    onboarding.store.claim = AsyncMock(return_value=(1, None))
    onboarding.store.reserve = AsyncMock(return_value=(1, "native-user"))
    onboarding.store.record = AsyncMock(side_effect=lambda *_args: invitation_row())
    onboarding.store.accept = AsyncMock(
        side_effect=lambda record: invitation_row(invitation_accepted_at=datetime.now(UTC))
    )
    onboarding.store.fail = AsyncMock(
        side_effect=lambda _row_id, code: invitation_row(
            status="failed", last_error_code=code, invitation_id=None, invitation_created_at=None
        )
    )
    return onboarding


def test_disabled_onboarding_does_nothing() -> None:
    onboarding = service()
    onboarding.settings = replace(SETTINGS, enabled=False)
    for action in (onboarding.status, onboarding.ensure, onboarding.regenerate):
        assert asyncio.run(action(USER)).status == "disabled"
    onboarding.store.get.assert_not_awaited()
    onboarding.store.claim.assert_not_awaited()
    onboarding.store.reserve.assert_not_awaited()


def test_new_user_without_record_gets_and_records_link() -> None:
    onboarding = service(row=None)
    view = asyncio.run(onboarding.ensure(USER))
    assert view.status == "invited"
    assert view.created is True
    assert view.invitation_url == (
        "https://axon.example/litellm-admin/ui/onboarding?invitation_id=private-invitation-token"
    )
    assert view.dashboard_url == "https://axon.example/litellm-admin/ui/"
    assert view.owner_id == "42"
    onboarding.store.claim.assert_awaited_once_with(42, "recipient@example.com")
    onboarding.identity.onboarding_user.assert_awaited_once_with(USER, None)
    onboarding.invitations.create.assert_awaited_once_with("native-user")
    row_id, email, native, invitation = onboarding.store.record.call_args.args
    assert (row_id, email, native) == (1, "recipient@example.com", "native-user")
    assert invitation.invitation_id == "private-invitation-token"
    assert "private-invitation-token" not in repr(view)


def test_previous_failure_is_claimed_again_with_known_native_user() -> None:
    onboarding = service(row=invitation_row(status="failed", invitation_id=None, last_error_code="x"))
    onboarding.store.claim.return_value = (1, "native-user")
    assert asyncio.run(onboarding.ensure(USER)).created is True
    onboarding.identity.onboarding_user.assert_awaited_once_with(USER, "native-user")


def test_recorded_pending_invite_is_reoffered_but_never_regenerated() -> None:
    onboarding = service(row=invitation_row())
    view = asyncio.run(onboarding.ensure(USER))
    assert (view.status, view.created) == ("invited", False)
    assert view.invitation_url.endswith("invitation_id=private-invitation-token")
    onboarding.invitations.info.assert_awaited_once_with("native-user", "private-invitation-token")
    onboarding.store.accept.assert_not_awaited()
    onboarding.store.claim.assert_not_awaited()
    onboarding.identity.onboarding_user.assert_not_awaited()
    onboarding.invitations.create.assert_not_awaited()


def test_acceptance_is_detected_once_and_recorded() -> None:
    onboarding = service(row=invitation_row())
    onboarding.invitations.info.return_value = invitation_info(is_accepted=True)
    view = asyncio.run(onboarding.ensure(USER))
    assert (view.status, view.invitation_url) == ("accepted", None)
    assert view.invitation_accepted_at is not None
    onboarding.store.accept.assert_awaited_once()

    onboarding = service(row=invitation_row(invitation_accepted_at=datetime.now(UTC)))
    assert asyncio.run(onboarding.ensure(USER)).status == "accepted"
    onboarding.invitations.info.assert_not_awaited()
    assert asyncio.run(onboarding.status(USER)).status == "accepted"


def test_acceptance_joins_configured_access_groups_once() -> None:
    settings = replace(SETTINGS, access_group_ids=("group-a", "group-b"))
    onboarding = service(row=invitation_row())
    onboarding.settings = settings
    asyncio.run(onboarding.ensure(USER))
    onboarding.identity.join_access_groups.assert_not_awaited()

    onboarding.invitations.info.return_value = invitation_info(is_accepted=True)
    assert asyncio.run(onboarding.ensure(USER)).status == "accepted"
    onboarding.identity.join_access_groups.assert_awaited_once_with(USER, ("group-a", "group-b"))
    onboarding.store.accept.assert_awaited_once()

    onboarding = service(row=invitation_row(invitation_accepted_at=datetime.now(UTC)))
    onboarding.settings = settings
    asyncio.run(onboarding.ensure(USER))
    onboarding.identity.join_access_groups.assert_not_awaited()


@pytest.mark.parametrize("error", [LiteLLMIdentityError("down"), TimeoutError()])
def test_failed_access_group_join_is_retried_on_the_next_startup(error: Exception) -> None:
    onboarding = service(row=invitation_row())
    onboarding.settings = replace(SETTINGS, access_group_ids=("group-a",))
    onboarding.invitations.info.return_value = invitation_info(is_accepted=True)
    onboarding.identity.join_access_groups.side_effect = error
    view = asyncio.run(onboarding.ensure(USER))
    assert (view.status, view.invitation_url) == ("accepted", None)
    onboarding.store.accept.assert_not_awaited()

    onboarding.identity.join_access_groups.side_effect = None
    asyncio.run(onboarding.ensure(USER))
    onboarding.store.accept.assert_awaited_once()


def registration_service(row: LiteLLMDashboardInvitation | None, **info: object) -> OnboardingService:
    onboarding = service()
    onboarding.settings = replace(SETTINGS, access_group_ids=("group-a",))
    onboarding.store.get_native = AsyncMock(return_value=row)
    onboarding.invitations.info.return_value = invitation_info(**info)
    return onboarding


def test_registration_joins_access_groups_immediately() -> None:
    onboarding = registration_service(invitation_row(), is_accepted=True)
    asyncio.run(onboarding.registered("native-user", "older-token"))
    # The invitation actually used is confirmed, even if a newer link was generated since.
    onboarding.invitations.info.assert_awaited_once_with("native-user", "older-token")
    user, groups = onboarding.identity.join_access_groups.await_args.args
    assert (user.user_id, user.user_email, groups) == (42, "recipient@example.com", ("group-a",))
    onboarding.store.accept.assert_awaited_once()


def test_registration_is_never_trusted_without_litellm_confirmation() -> None:
    onboarding = registration_service(invitation_row(), is_accepted=False)
    asyncio.run(onboarding.registered("native-user", "token"))
    onboarding.invitations.info.side_effect = LiteLLMOnboardingError("invitation_request_rejected")
    asyncio.run(onboarding.registered("native-user", "token"))
    onboarding.identity.join_access_groups.assert_not_awaited()
    onboarding.store.accept.assert_not_awaited()


def test_registration_ignores_unknown_and_already_accepted_users() -> None:
    for row in (None, invitation_row(invitation_accepted_at=datetime.now(UTC))):
        onboarding = registration_service(row, is_accepted=True)
        asyncio.run(onboarding.registered("native-user", "token"))
        onboarding.invitations.info.assert_not_awaited()
        onboarding.identity.join_access_groups.assert_not_awaited()


@pytest.mark.parametrize("value", ["group-a", None, [""], [1], ["../key/delete"], ["a b"]])
def test_config_rejects_invalid_access_group_ids(value: object) -> None:
    with pytest.raises(ConfigurationError, match="ACCESS_GROUP_IDS"):
        _litellm_onboarding({"ONBOARDING": {"ACCESS_GROUP_IDS": value}})


def test_config_reads_access_group_ids() -> None:
    group_id = "00000000-0000-4000-8000-000000000001"
    config = {"ONBOARDING": {"ACCESS_GROUP_IDS": [group_id, group_id]}}
    assert _litellm_onboarding(config).access_group_ids == (group_id,)
    assert _litellm_onboarding({}).access_group_ids == ()


def test_expired_unaccepted_invite_offers_no_link() -> None:
    expired = invitation_row(invitation_expires_at=datetime.now(UTC) - timedelta(seconds=1))
    onboarding = service(row=expired)
    view = asyncio.run(onboarding.ensure(USER))
    assert (view.status, view.invitation_url) == ("expired", None)
    onboarding.invitations.create.assert_not_awaited()


def test_unknown_acceptance_keeps_offering_the_recorded_link() -> None:
    onboarding = service(row=invitation_row())
    onboarding.invitations.info.side_effect = LiteLLMOnboardingError("invitation_status_unavailable")
    view = asyncio.run(onboarding.ensure(USER))
    assert view.status == "invited"
    assert view.invitation_url is not None
    onboarding.store.accept.assert_not_awaited()


def test_concurrent_claim_reports_progress_without_generating() -> None:
    onboarding = service(row=None)
    onboarding.store.claim.return_value = None
    onboarding.store.get.side_effect = [None, invitation_row(status="creating", invitation_id=None)]
    view = asyncio.run(onboarding.ensure(USER))
    assert (view.status, view.processing, view.invitation_url) == ("preparing", True, None)
    onboarding.invitations.create.assert_not_awaited()


def test_explicit_regeneration_always_creates_a_fresh_link() -> None:
    onboarding = service(row=invitation_row())
    renewed = invitation_info(invitation_id="fresh-token")
    onboarding.invitations.create.return_value = renewed
    view = asyncio.run(onboarding.regenerate(USER))
    assert view.created is True
    assert view.invitation_url.endswith("invitation_id=fresh-token")
    onboarding.store.reserve.assert_awaited_once_with(42, "recipient@example.com")
    onboarding.identity.onboarding_user.assert_awaited_once_with(USER, "native-user")


def test_deleted_native_user_is_resolved_again_by_email() -> None:
    onboarding = service()
    onboarding.identity.onboarding_user.side_effect = [
        LiteLLMOnboardingError("mapped_user_missing"),
        {"user_id": "replacement-user"},
    ]
    assert asyncio.run(onboarding.regenerate(USER)).created is True
    assert onboarding.identity.onboarding_user.await_args_list[1].args == (USER, None)
    onboarding.invitations.create.assert_awaited_once_with("replacement-user")


def test_status_is_local_and_never_returns_a_link() -> None:
    onboarding = service(row=invitation_row())
    view = asyncio.run(onboarding.status(USER))
    assert (view.status, view.invitation_url) == ("invited", None)
    onboarding.invitations.info.assert_not_awaited()
    onboarding.identity.onboarding_user.assert_not_awaited()
    onboarding.invitations.create.assert_not_awaited()
    onboarding.store.get.return_value = None
    assert asyncio.run(onboarding.status(USER)).status == "not_started"
    stale = invitation_row(status="creating", updated_at=datetime.now(UTC) - timedelta(hours=1))
    onboarding.store.get.return_value = stale
    assert asyncio.run(onboarding.status(USER)).status == "not_started"


@pytest.mark.parametrize(
    "error,code,status",
    [
        (
            LiteLLMOnboardingError("privileged_role_review_required"),
            "privileged_role_review_required",
            "attention_required",
        ),
        (
            LiteLLMOnboardingError("identity_ownership_review_required"),
            "identity_ownership_review_required",
            "attention_required",
        ),
        (LiteLLMIdentityError("disabled", status_code=403), "user_disabled", "attention_required"),
        (LiteLLMIdentityError("down"), "identity_sync_failed", "unavailable"),
        (
            LiteLLMOnboardingError("invitation_creation_uncertain", ambiguous=True),
            "invitation_creation_uncertain",
            "unavailable",
        ),
        (TimeoutError(), "invitation_request_timed_out", "unavailable"),
        (
            RuntimeError("https://private/ui/onboarding?invitation_id=secret"),
            "invitation_request_failed",
            "unavailable",
        ),
    ],
)
def test_failures_are_recorded_and_sanitized(error: BaseException, code: str, status: str) -> None:
    onboarding = service(row=None)
    onboarding.invitations.create.side_effect = error
    view = asyncio.run(onboarding.ensure(USER))
    onboarding.store.fail.assert_awaited_once_with(1, code)
    onboarding.store.record.assert_not_awaited()
    assert view.status == status
    assert view.invitation_url is None
    assert view.created is False
    assert "secret" not in view.model_dump_json()


def test_cancellation_releases_the_claim() -> None:
    onboarding = service(row=None)
    onboarding.invitations.create.side_effect = asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(onboarding.ensure(USER))
    onboarding.store.fail.assert_awaited_once_with(1, "invitation_request_cancelled")


@pytest.mark.parametrize(
    "value", ["", "missing-at", "a@b@c", "a b@example.com", "Name <a@example.com>", "é@example.com"]
)
def test_rejects_unusable_email(value: str) -> None:
    with pytest.raises(ValueError):
        normalized_email(value)
