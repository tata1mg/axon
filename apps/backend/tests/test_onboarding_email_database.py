"""Disposable PostgreSQL checks for inline delivery receipts and duplicate guards."""

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import asyncpg
import pytest
from tortoise import Tortoise

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.invitations import LiteLLMInvitation, LiteLLMOnboardingError
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMUserOnboarding
from app.services.litellm_onboarding import OnboardingService, OnboardingStore
from tests.test_session_database import disposable_db as _disposable_db
from tests.test_smtp_config import invitation_info, smtp_service

ROOT = Path(__file__).resolve().parents[1]
UP, DOWN = (
    (ROOT / "db/migrations/20261214190000_create_litellm_invitation_emails.sql").read_text().split("-- migrate:down")
)
disposable_db = _disposable_db
USER = AuthenticatedUser(user_id=42, user_email="user@example.com")
INVITATION = invitation_info(invitation_id="private-invitation")


async def setup(dsn: str) -> OnboardingStore:
    connection = await asyncpg.connect(dsn)
    try:
        await connection.execute(UP)
        await connection.execute(DOWN)
        await connection.execute(UP)
        columns = await connection.fetch(
            "SELECT column_name FROM information_schema.columns WHERE table_name = $1",
            "META_HARNESS_litellm_invitation_emails",
        )
        assert {"user_name", "invitation_status", "invitation_expires_at"}.isdisjoint(
            column["column_name"] for column in columns
        )
    finally:
        await connection.close()
    await Tortoise.init(db_url=dsn, modules={"models": ["app.models"]}, _enable_global_fallback=True)
    await LiteLLMUserOnboarding.create(
        axon_user_id=42,
        user_email=USER.user_email,
        litellm_user_id=INVITATION.user_id,
        invitation_id=INVITATION.invitation_id,
    )
    return OnboardingStore(LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example"))


def test_competing_workers_and_restarts_do_not_repeat_known_send(disposable_db: str) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            claims = await asyncio.gather(store.begin(USER, INVITATION), store.begin(USER, INVITATION))
            claimed = [row for row, should_send in claims if should_send]
            assert len(claimed) == 1
            sent = await store.finish(claimed[0])
            row, should_send = await OnboardingStore(store.settings).begin(USER, INVITATION)
            assert should_send is False
            assert row.status == "sent"
            assert row.email_sent_at is not None
            assert await LiteLLMUserOnboarding.all().count() == 1

            expired = replace(INVITATION, expires_at=datetime.now(UTC) - timedelta(seconds=1))
            renewals = await asyncio.gather(store.begin(USER, expired), store.begin(USER, expired))
            renewed = [row for row, should_send in renewals if should_send]
            assert len(renewed) == 1
            assert renewed[0].email_sent_at == sent.email_sent_at
            # A completed renewal changes the invitation binding. A contender's
            # earlier expired snapshot must not authorize a second renewal.
            renewed[0].invitation_id = "renewed-invitation"
            await renewed[0].save(update_fields=["invitation_id", "updated_at"])
            await store.finish(renewed[0])
            assert (await store.begin(USER, expired))[1] is False
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_worker_sends_once_using_mock_smtp(disposable_db: str, monkeypatch: pytest.MonkeyPatch) -> None:
    smtp = MagicMock()
    smtp.send_message.return_value = {}
    monkeypatch.setattr("app.services.email.smtplib.SMTP", MagicMock(return_value=smtp))

    async def check() -> None:
        store = await setup(disposable_db)
        try:
            identity = MagicMock()
            identity.onboarding_user = AsyncMock(return_value={"user_id": INVITATION.user_id})
            invitations = MagicMock()
            invitations.info = AsyncMock(return_value=INVITATION)
            delivery = OnboardingService(store.settings, identity, invitations, smtp_service())
            assert (await delivery.ensure(USER)).status == "pending"
            assert (await delivery.ensure(USER)).email_sent is True
            smtp.send_message.assert_called_once()
            assert smtp.send_message.call_args.kwargs["to_addrs"] == [USER.user_email]
            assert await LiteLLMUserOnboarding.filter(status="sent").count() == 1

            invitations.info.return_value = replace(INVITATION, is_accepted=True)
            assert (await delivery.status(USER)).status == "complete"
            invitations.info.return_value = INVITATION
            assert (await delivery.status(USER)).status == "pending"
            invitations.info.return_value = replace(INVITATION, expires_at=datetime.now(UTC) - timedelta(seconds=1))
            assert (await delivery.status(USER)).status == "expired"
            renewed = replace(INVITATION, invitation_id="renewed-invitation")
            invitations.create = AsyncMock(return_value=renewed)
            assert (await delivery.ensure(USER)).status == "pending"
            assert smtp.send_message.call_count == 2
            invitations.create.assert_awaited_once_with(INVITATION.user_id)
            invitations.info.return_value = renewed
            assert (await delivery.ensure(USER)).status == "pending"
            assert smtp.send_message.call_count == 2

            invitations.info.side_effect = LiteLLMOnboardingError("invitation_status_unavailable", retryable=True)
            unavailable = await delivery.status(USER)
            assert unavailable.status == "unavailable"
            assert unavailable.invitation_url is None
            assert unavailable.invitation_expires_at is None
            assert (await delivery.ensure(USER)).status == "unavailable"
            assert smtp.send_message.call_count == 2
            await LiteLLMUserOnboarding.filter(axon_user_id=42).update(status="sending")
            invitations.info.reset_mock()
            assert (await delivery.status(USER)).processing is True
            invitations.info.assert_not_awaited()
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_crashed_sender_becomes_ambiguous_not_automatically_retried(disposable_db: str) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            row, claimed = await store.begin(USER, INVITATION)
            assert claimed
            await LiteLLMUserOnboarding.filter(id=row.id).update(updated_at=datetime.now(UTC) - timedelta(minutes=10))
            assert (await store.get(42)).status == "ambiguous"
            assert (await store.begin(USER, INVITATION))[1] is False
            await store.finish(row)
            current = await LiteLLMUserOnboarding.get(id=row.id)
            assert current.status == "ambiguous"
            assert current.email_sent_at is None
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_retry_wait_is_durable_and_reuses_invitation(disposable_db: str) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            row, claimed = await store.begin(USER, INVITATION)
            assert claimed
            await store.finish(row, "smtp_connection_failed")
            assert (await store.get(42)).status == "failed"
            retried, claimed = await store.begin(USER, INVITATION)
            assert claimed
            assert retried.invitation_id == row.invitation_id
            sent = await store.finish(retried)
            assert (await store.begin(USER, INVITATION))[1] is False
            expired = replace(INVITATION, expires_at=datetime.now(UTC) - timedelta(seconds=1))
            renewal, claimed = await store.begin(USER, expired)
            assert claimed
            failed = await store.finish(renewal, "smtp_connection_failed")
            assert failed.status == "failed"
            assert failed.email_sent_at == sent.email_sent_at
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


@pytest.mark.parametrize(
    "changes,invitation",
    [
        ({"user_email": "other@example.com"}, INVITATION),
        ({}, replace(INVITATION, is_accepted=True)),
        ({"status": "sent", "email_sent_at": datetime.now(UTC)}, INVITATION),
        ({"status": "ambiguous"}, INVITATION),
    ],
)
def test_ineligible_rows_cannot_be_claimed(disposable_db: str, changes: dict, invitation: LiteLLMInvitation) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            await LiteLLMUserOnboarding.filter(axon_user_id=42).update(**changes)
            assert (await store.begin(USER, invitation))[1] is False
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_identity_change_fences_claim_before_transmission(disposable_db: str) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            row, claimed = await store.begin(USER, INVITATION)
            assert claimed
            assert await store.current(row) is True
            await LiteLLMUserOnboarding.filter(id=row.id).update(user_email="new@example.com")
            assert await store.current(row) is False
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())
