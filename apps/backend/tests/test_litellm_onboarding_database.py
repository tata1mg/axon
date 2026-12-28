"""Disposable PostgreSQL checks for the per-user invite-link record and its claim."""

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import asyncpg
import pytest
from tortoise import Tortoise

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.invitations import LiteLLMOnboardingError
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMDashboardInvitation
from app.services.litellm_onboarding import OnboardingService, OnboardingStore
from tests.test_litellm_onboarding import invitation_info
from tests.test_session_database import disposable_db as _disposable_db

ROOT = Path(__file__).resolve().parents[1]
TABLE = "META_HARNESS_litellm_dashboard_invitations"
UP, DOWN = (
    (ROOT / "db/migrations/20261215120000_create_litellm_dashboard_invitations.sql")
    .read_text()
    .split("-- migrate:down")
)
disposable_db = _disposable_db
USER = AuthenticatedUser(user_id=42, user_email="user@example.com")
SETTINGS = LiteLLMOnboardingSettings(enabled=True, public_ui_base_url="https://axon.example")


async def setup(dsn: str) -> None:
    connection = await asyncpg.connect(dsn)
    try:
        await connection.execute(UP)
        await connection.execute(DOWN)
        await connection.execute(UP)
    finally:
        await connection.close()
    await Tortoise.init(db_url=dsn, modules={"models": ["app.models"]}, _enable_global_fallback=True)


def onboarding(**create: object) -> OnboardingService:
    identity = MagicMock()
    identity.onboarding_user = AsyncMock(return_value={"user_id": "native-user"})
    invitations = MagicMock()
    invitations.create = AsyncMock(**({"return_value": invitation_info()} | create))
    invitations.info = AsyncMock(return_value=invitation_info())
    return OnboardingService(SETTINGS, identity, invitations)


def test_first_startup_records_link_and_later_startups_do_nothing(disposable_db: str) -> None:
    async def check() -> None:
        await setup(disposable_db)
        try:
            service = onboarding()
            first = await service.ensure(USER)
            assert first.created is True
            assert first.invitation_url is not None
            row = await LiteLLMDashboardInvitation.get(axon_user_id=42)
            assert (row.status, row.invitations_created, row.litellm_user_id) == ("created", 1, "native-user")
            assert row.invitation_created_at is not None

            again = await service.ensure(USER)
            assert (again.status, again.created) == ("invited", False)
            assert again.invitation_url == first.invitation_url
            service.invitations.create.assert_awaited_once()

            service.invitations.info.return_value = invitation_info(is_accepted=True)
            assert (await service.ensure(USER)).status == "accepted"
            accepted_at = (await LiteLLMDashboardInvitation.get(axon_user_id=42)).invitation_accepted_at
            assert accepted_at is not None
            service.invitations.info.reset_mock()
            assert (await service.ensure(USER)).status == "accepted"
            service.invitations.info.assert_not_awaited()

            fresh = await service.regenerate(USER)
            assert fresh.created is True
            row = await LiteLLMDashboardInvitation.get(axon_user_id=42)
            assert row.invitations_created == 2
            # A new link does not forget that the account was already activated.
            assert row.invitation_accepted_at == accepted_at
            assert await LiteLLMDashboardInvitation.all().count() == 1
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_registration_records_acceptance_by_native_user(disposable_db: str) -> None:
    async def check() -> None:
        await setup(disposable_db)
        try:
            service = onboarding()
            await service.ensure(USER)
            service.invitations.info.return_value = invitation_info(is_accepted=True)
            await service.registered("someone-else", "private-invitation-token")
            assert (await LiteLLMDashboardInvitation.get(axon_user_id=42)).invitation_accepted_at is None
            await service.registered("native-user", "private-invitation-token")
            assert (await LiteLLMDashboardInvitation.get(axon_user_id=42)).invitation_accepted_at is not None
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_competing_startups_generate_one_automatic_link(disposable_db: str) -> None:
    async def check() -> None:
        await setup(disposable_db)
        try:
            store = OnboardingStore(SETTINGS)
            claims = await asyncio.gather(*(store.claim(42, USER.user_email) for _ in range(5)))
            assert len([claim for claim in claims if claim is not None]) == 1
            # A live claim blocks others; a stale one (dead request) can be reclaimed.
            assert await store.claim(42, USER.user_email) is None
            await LiteLLMDashboardInvitation.filter(axon_user_id=42).update(
                updated_at=datetime.now(UTC) - timedelta(hours=1)
            )
            assert await store.claim(42, USER.user_email) is not None
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_failed_automatic_attempt_retries_next_startup(disposable_db: str) -> None:
    async def check() -> None:
        await setup(disposable_db)
        try:
            service = onboarding(side_effect=LiteLLMOnboardingError("invitation_request_rejected"))
            assert (await service.ensure(USER)).status == "unavailable"
            row = await LiteLLMDashboardInvitation.get(axon_user_id=42)
            assert (row.status, row.last_error_code) == ("failed", "invitation_request_rejected")
            assert (await service.status(USER)).status == "unavailable"

            service.invitations.create.side_effect = None
            service.invitations.create.return_value = invitation_info()
            assert (await service.ensure(USER)).created is True
            row = await LiteLLMDashboardInvitation.get(axon_user_id=42)
            assert (row.status, row.last_error_code) == ("created", None)
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


def test_failed_regeneration_keeps_the_recorded_link(disposable_db: str) -> None:
    async def check() -> None:
        await setup(disposable_db)
        try:
            service = onboarding()
            await service.ensure(USER)
            service.invitations.create.side_effect = LiteLLMOnboardingError("invitation_request_rejected")
            assert (await service.regenerate(USER)).status == "unavailable"
            row = await LiteLLMDashboardInvitation.get(axon_user_id=42)
            assert (row.status, row.invitations_created) == ("created", 1)
            assert (await service.ensure(USER)).status == "invited"
        finally:
            await Tortoise.close_connections()

    asyncio.run(check())


@pytest.mark.parametrize(
    "values",
    [
        {"status": "created"},
        {"status": "sent"},
        {"invitation_id": "token"},
        {"invitation_accepted_at": datetime.now(UTC)},
    ],
)
def test_constraints_reject_inconsistent_records(disposable_db: str, values: dict) -> None:
    async def check() -> None:
        await setup(disposable_db)
        await Tortoise.close_connections()
        connection = await asyncpg.connect(disposable_db)
        try:
            columns = ", ".join(["axon_user_id", "user_email", *values])
            placeholders = ", ".join(f"${index}" for index in range(1, len(values) + 3))
            with pytest.raises(asyncpg.CheckViolationError):
                await connection.execute(
                    f'INSERT INTO "{TABLE}" ({columns}) VALUES ({placeholders})',
                    42,
                    "user@example.com",
                    *values.values(),
                )
        finally:
            await connection.close()

    asyncio.run(check())
