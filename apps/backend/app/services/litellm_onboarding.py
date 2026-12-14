"""Request-driven LiteLLM invitations and a small, per-user email receipt."""

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from typing import Literal
from urllib.parse import urlencode

from pydantic import BaseModel, Field
from tortoise.transactions import in_transaction

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.identity import LiteLLMIdentityClient, LiteLLMIdentityError
from app.clients.litellm.invitations import LiteLLMInvitationClient, LiteLLMOnboardingError
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMUserOnboarding
from app.services.email import EmailDeliveryError, EmailService

logger = logging.getLogger(__name__)


class OnboardingView(BaseModel):
    enabled: bool
    status: Literal["disabled", "not_started", "preparing", "pending", "expired", "complete", "attention_required"]
    owner_id: str | None = None
    invitation_url: str | None = Field(default=None, repr=False)
    invitation_expires_at: datetime | None = None
    dashboard_url: str | None = None
    processing: bool = False
    retry_after_seconds: int | None = None
    reason: str | None = None
    email_sent: bool = False
    email_sent_at: datetime | None = None


def public_view(
    settings: LiteLLMOnboardingSettings,
    row: LiteLLMUserOnboarding | None,
    user: AuthenticatedUser,
) -> OnboardingView:
    if not settings.enabled:
        return OnboardingView(enabled=False, status="disabled")
    view = OnboardingView(
        enabled=True,
        status="not_started",
        owner_id=str(user.user_id),
        dashboard_url=settings.public_ui_base_url + "/ui/",
    )
    if row is None:
        return view
    if row.user_email != user.user_email.strip().casefold() or row.status == "ambiguous":
        view.status = "attention_required"
        view.reason = "administrator_review_required"
        return view
    view.email_sent = row.email_sent_at is not None
    view.email_sent_at = row.email_sent_at
    view.invitation_expires_at = row.invitation_expires_at
    if row.invitation_status == "accepted":
        view.status = "complete"
    elif (
        row.invitation_status == "pending"
        and row.invitation_id
        and row.invitation_expires_at
        and row.invitation_expires_at > datetime.now(UTC)
    ):
        view.status = "pending"
        # LiteLLM's native UI requires this exact query parameter for signup credentials.
        view.invitation_url = (
            settings.public_ui_base_url + "/ui/onboarding?" + urlencode({"invitation_id": row.invitation_id})
        )
    elif row.invitation_id:
        view.status = "expired"
    else:
        view.status = "preparing"
    view.processing = row.status == "sending"
    view.retry_after_seconds = 3 if view.processing else None
    if row.status == "failed":
        view.reason = "temporarily_unavailable"
    return view


class OnboardingStore:
    def __init__(self, settings: LiteLLMOnboardingSettings) -> None:
        self.settings = settings

    async def get(self, owner: int) -> LiteLLMUserOnboarding | None:
        row = await LiteLLMUserOnboarding.filter(axon_user_id=owner).first()
        if row is not None and row.status == "sending":
            cutoff = datetime.now(UTC) - timedelta(seconds=self.settings.request_timeout_seconds + 30)
            if row.updated_at < cutoff:
                # A dead request may have sent SMTP DATA. Never blindly repeat it.
                await LiteLLMUserOnboarding.filter(id=row.id, status="sending", updated_at=row.updated_at).update(
                    status="ambiguous", last_error_code="invitation_delivery_uncertain", updated_at=datetime.now(UTC)
                )
                row = await LiteLLMUserOnboarding.get(id=row.id)
        return row

    async def begin(self, user: AuthenticatedUser) -> tuple[LiteLLMUserOnboarding, bool]:
        await self.get(user.user_id)
        email = user.user_email.strip().casefold()
        async with in_transaction() as database:
            await database.execute_query(
                'INSERT INTO "META_HARNESS_litellm_invitation_emails" (axon_user_id, user_email, user_name) '
                "VALUES ($1, $2, $3) ON CONFLICT (axon_user_id) DO NOTHING",
                [user.user_id, email, user.user_name[:256] if user.user_name else None],
            )
            row = (
                await LiteLLMUserOnboarding.filter(axon_user_id=user.user_id)
                .using_db(database)
                .select_for_update()
                .get()
            )
            if (
                row.user_email != email
                or row.email_sent_at is not None
                or row.invitation_status == "accepted"
                or row.status in {"sending", "ambiguous"}
            ):
                return row, False
            # Commit this marker before any external operation. No transaction is
            # held open during LiteLLM or SMTP, and concurrent requests cannot send twice.
            row.status = "sending"
            row.last_error_code = None
            await row.save(using_db=database, update_fields=["status", "last_error_code", "updated_at"])
            return row, True

    async def current(self, row: LiteLLMUserOnboarding) -> bool:
        return await LiteLLMUserOnboarding.filter(
            id=row.id,
            status="sending",
            user_email=row.user_email,
            litellm_user_id=row.litellm_user_id,
            invitation_id=row.invitation_id,
            invitation_status="pending",
            invitation_expires_at__gt=datetime.now(UTC),
        ).exists()

    async def finish(
        self, row: LiteLLMUserOnboarding, error_code: str | None = None, *, ambiguous: bool = False
    ) -> LiteLLMUserOnboarding:
        await LiteLLMUserOnboarding.filter(id=row.id, status="sending", user_email=row.user_email).update(
            status="ambiguous" if ambiguous else "failed" if error_code else "sent",
            email_sent_at=None if error_code else datetime.now(UTC),
            last_error_code=error_code,
            updated_at=datetime.now(UTC),
        )
        return await LiteLLMUserOnboarding.get(id=row.id)


class OnboardingService:
    def __init__(
        self,
        settings: LiteLLMOnboardingSettings,
        identity: LiteLLMIdentityClient,
        invitations: LiteLLMInvitationClient,
        email: EmailService,
    ) -> None:
        if settings.enabled and not email.settings.enabled:
            raise ValueError("SMTP must be enabled for LiteLLM onboarding")
        self.settings = settings
        self.store = OnboardingStore(settings)
        self.identity = identity
        self.invitations = invitations
        self.email = email

    async def status(self, user: AuthenticatedUser) -> LiteLLMUserOnboarding | None:
        row = await self.store.get(user.user_id)
        if (
            row is not None
            and row.user_email == user.user_email.strip().casefold()
            and row.status == "sent"
            and row.invitation_status == "pending"
        ):
            try:
                invitation = await self.invitations.info(row.litellm_user_id, row.invitation_id)
            except LiteLLMOnboardingError:
                return row
            if invitation.is_accepted:
                row.invitation_status = "accepted"
                await row.save(update_fields=["invitation_status", "updated_at"])
        return row

    async def ensure(self, user: AuthenticatedUser) -> LiteLLMUserOnboarding | None:
        if not self.settings.enabled:
            return None
        row, should_send = await self.store.begin(user)
        if not should_send:
            return row
        try:
            async with asyncio.timeout(self.settings.request_timeout_seconds):
                if not await self._prepare(user, row):
                    return await self.store.finish(row, "invitation_already_accepted")
                await self._send(row)
        except LiteLLMIdentityError:
            return await self.store.finish(row, "identity_sync_failed")
        except (LiteLLMOnboardingError, EmailDeliveryError) as error:
            return await self.store.finish(row, error.code, ambiguous=error.ambiguous)
        except (TimeoutError, asyncio.CancelledError) as error:
            row = await self.store.finish(row, "invitation_delivery_uncertain", ambiguous=True)
            if isinstance(error, asyncio.CancelledError):
                raise
            return row
        except Exception:  # noqa: BLE001 - upstream exceptions can contain private setup links
            logger.warning("onboarding.request_failed")
            return await self.store.finish(row, "invitation_delivery_uncertain", ambiguous=True)
        return await self.store.finish(row)

    async def _prepare(self, user: AuthenticatedUser, row: LiteLLMUserOnboarding) -> bool:
        native = await self.identity.onboarding_user(user, row.litellm_user_id)
        row.litellm_user_id = native["user_id"]
        await row.save(update_fields=["litellm_user_id", "updated_at"])
        invitation = None
        if row.invitation_id:
            invitation = await self.invitations.info(row.litellm_user_id, row.invitation_id)
        if invitation is None or (not invitation.is_accepted and invitation.expires_at <= datetime.now(UTC)):
            invitation = await self.invitations.create(row.litellm_user_id)
        row.invitation_id = invitation.invitation_id
        row.invitation_expires_at = invitation.expires_at
        row.invitation_status = "accepted" if invitation.is_accepted else "pending"
        await row.save(update_fields=["invitation_id", "invitation_expires_at", "invitation_status", "updated_at"])
        return not invitation.is_accepted

    async def _send(self, row: LiteLLMUserOnboarding) -> None:
        # The template reuses public_view; import here to avoid a module cycle.
        from app.services.onboarding_email_template import invitation_message

        message = invitation_message(self.email, self.settings, row)
        if not await self.store.current(row):
            raise EmailDeliveryError("smtp_identity_changed")
        await self.email.send(message)
