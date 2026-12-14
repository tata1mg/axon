"""Disposable PostgreSQL checks for inline delivery receipts and duplicate guards."""

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import asyncpg
import pytest
from tortoise import Tortoise

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.invitations import LiteLLMInvitation
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMUserOnboarding
from app.services.litellm_onboarding import OnboardingService, OnboardingStore
from tests.test_session_database import disposable_db as _disposable_db
from tests.test_smtp_config import smtp_service

ROOT = Path(__file__).resolve().parents[1]
UP, DOWN = (
    (ROOT / "db/migrations/20261214190000_create_litellm_invitation_emails.sql").read_text().split("-- migrate:down")
)
disposable_db = _disposable_db
USER = AuthenticatedUser(user_id=42, user_email="user@example.com")


async def setup(dsn: str) -> OnboardingStore:
    connection = await asyncpg.connect(dsn)
    try:
        await connection.execute(UP)
        await connection.execute(DOWN)
        await connection.execute(UP)
    finally:
        await connection.close()
    await Tortoise.init(db_url=dsn, modules={"models": ["app.models"]}, _enable_global_fallback=True)
    await LiteLLMUserOnboarding.create(
        axon_user_id=42,
        user_email=USER.user_email,
        litellm_user_id="native-user",
        invitation_id="private-invitation",
        invitation_status="pending",
        invitation_expires_at=datetime.now(UTC) + timedelta(days=7),
    )
    return OnboardingStore(LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example"))


def test_competing_workers_and_restarts_do_not_repeat_known_send(disposable_db: str) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            claims = await asyncio.gather(store.begin(USER), store.begin(USER))
            claimed = [row for row, should_send in claims if should_send]
            assert len(claimed) == 1
            await store.finish(claimed[0])
            row, should_send = await OnboardingStore(store.settings).begin(USER)
            assert should_send is False
            assert row.status == "sent"
            assert row.email_sent_at is not None
            assert row.invitation_status == "pending"
            assert await LiteLLMUserOnboarding.all().count() == 1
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
            identity.onboarding_user = AsyncMock(return_value={"user_id": "native-user"})
            invitations = MagicMock()
            invitations.info = AsyncMock(
                return_value=LiteLLMInvitation(
                    "private-invitation", "native-user", False, datetime.now(UTC), datetime.now(UTC) + timedelta(days=7)
                )
            )
            delivery = OnboardingService(store.settings, identity, invitations, smtp_service())
            assert (await delivery.ensure(USER)).status == "sent"
            assert (await delivery.ensure(USER)).status == "sent"
            smtp.send_message.assert_called_once()
            assert smtp.send_message.call_args.kwargs["to_addrs"] == [USER.user_email]
            assert await LiteLLMUserOnboarding.filter(status="sent").count() == 1
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_crashed_sender_becomes_ambiguous_not_automatically_retried(disposable_db: str) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            row, claimed = await store.begin(USER)
            assert claimed
            await LiteLLMUserOnboarding.filter(id=row.id).update(updated_at=datetime.now(UTC) - timedelta(minutes=10))
            assert (await store.get(42)).status == "ambiguous"
            assert (await store.begin(USER))[1] is False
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
            row, claimed = await store.begin(USER)
            assert claimed
            await store.finish(row, "smtp_connection_failed")
            assert (await store.get(42)).status == "failed"
            retried, claimed = await store.begin(USER)
            assert claimed
            assert retried.invitation_id == row.invitation_id
            await store.finish(retried)
            assert (await store.begin(USER))[1] is False
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


@pytest.mark.parametrize(
    "changes",
    [
        {"user_email": "other@example.com"},
        {"invitation_status": "accepted"},
        {"status": "sent", "email_sent_at": datetime.now(UTC)},
        {"status": "ambiguous"},
    ],
)
def test_ineligible_rows_cannot_be_claimed(disposable_db: str, changes: dict) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            await LiteLLMUserOnboarding.filter(axon_user_id=42).update(**changes)
            assert (await store.begin(USER))[1] is False
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_identity_change_fences_claim_before_transmission(disposable_db: str) -> None:
    async def check() -> None:
        store = await setup(disposable_db)
        try:
            row, claimed = await store.begin(USER)
            assert claimed
            assert await store.current(row) is True
            await LiteLLMUserOnboarding.filter(id=row.id).update(user_email="new@example.com")
            assert await store.current(row) is False
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())
