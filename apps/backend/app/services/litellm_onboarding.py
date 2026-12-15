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
from app.clients.litellm.invitations import LiteLLMInvitation, LiteLLMInvitationClient, LiteLLMOnboardingError
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMUserOnboarding
from app.services.email import EmailDeliveryError, EmailService

logger = logging.getLogger(__name__)


class OnboardingView(BaseModel):
    enabled: bool
    status: Literal[
        "disabled", "not_started", "preparing", "pending", "expired", "complete", "attention_required", "unavailable"
    ]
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
    invitation: LiteLLMInvitation | None = None,
    *,
    unavailable: bool = False,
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
    view.processing = row.status == "sending"
    view.retry_after_seconds = 3 if view.processing else None
    if view.processing and invitation is None:
        view.status = "preparing"
        return view
    if unavailable or (
        (row.invitation_id is not None or invitation is not None)
        and (
            invitation is None
            or invitation.invitation_id != row.invitation_id
            or invitation.user_id != row.litellm_user_id
        )
    ):
        # Never expose a cached link or expiry when LiteLLM cannot confirm it.
        view.status = "unavailable"
        view.reason = "temporarily_unavailable"
        return view
    if invitation is None:
        view.status = "preparing"
    elif invitation.is_accepted:
        view.status = "complete"
        view.invitation_expires_at = invitation.expires_at
    elif invitation.expires_at <= datetime.now(UTC):
        view.status = "expired"
        view.invitation_expires_at = invitation.expires_at
    else:
        view.status = "pending"
        view.invitation_expires_at = invitation.expires_at
        # LiteLLM's native UI requires this exact query parameter for signup credentials.
        view.invitation_url = (
            settings.public_ui_base_url + "/ui/onboarding?" + urlencode({"invitation_id": invitation.invitation_id})
        )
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

    async def begin(
        self, user: AuthenticatedUser, invitation: LiteLLMInvitation | None = None
    ) -> tuple[LiteLLMUserOnboarding, bool]:
        await self.get(user.user_id)
        email = user.user_email.strip().casefold()
        async with in_transaction() as database:
            await database.execute_query(
                'INSERT INTO "META_HARNESS_litellm_invitation_emails" (axon_user_id, user_email) '
                "VALUES ($1, $2) ON CONFLICT (axon_user_id) DO NOTHING",
                [user.user_id, email],
            )
            row = (
                await LiteLLMUserOnboarding.filter(axon_user_id=user.user_id)
                .using_db(database)
                .select_for_update()
                .get()
            )
            if row.user_email != email or row.status in {"sending", "ambiguous"}:
                return row, False
            if row.invitation_id:
                # The lookup happened before taking the lock. A concurrent renewal
                # must not turn that earlier response into permission to send again.
                if (
                    invitation is None
                    or invitation.invitation_id != row.invitation_id
                    or invitation.user_id != row.litellm_user_id
                    or invitation.is_accepted
                ):
                    return row, False
                if row.status == "sent" and invitation.expires_at > datetime.now(UTC):
                    return row, False
            elif row.status == "sent":
                return row, False
            # Commit this marker before external work. Keep any previous receipt
            # while renewing an expired invitation; SMTP failure doesn't undo it.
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
        ).exists()

    async def finish(
        self, row: LiteLLMUserOnboarding, error_code: str | None = None, *, ambiguous: bool = False
    ) -> LiteLLMUserOnboarding:
        values = {
            "status": "ambiguous" if ambiguous else "failed" if error_code else "sent",
            "last_error_code": error_code,
            "updated_at": datetime.now(UTC),
        }
        if error_code is None:
            values["email_sent_at"] = datetime.now(UTC)
        await LiteLLMUserOnboarding.filter(id=row.id, status="sending", user_email=row.user_email).update(**values)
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

    async def _invitation(
        self, user: AuthenticatedUser, row: LiteLLMUserOnboarding | None
    ) -> LiteLLMInvitation | None:
        if (
            row is None
            or row.user_email != user.user_email.strip().casefold()
            or row.status in {"sending", "ambiguous"}
            or not row.invitation_id
        ):
            return None
        if not row.litellm_user_id:
            raise LiteLLMOnboardingError("invitation_binding_unavailable")
        return await self.invitations.info(row.litellm_user_id, row.invitation_id)

    async def status(self, user: AuthenticatedUser) -> OnboardingView:
        if not self.settings.enabled:
            return public_view(self.settings, None, user)
        row = await self.store.get(user.user_id)
        try:
            invitation = await self._invitation(user, row)
        except LiteLLMOnboardingError:
            return public_view(self.settings, row, user, unavailable=True)
        return public_view(self.settings, row, user, invitation)

    async def ensure(self, user: AuthenticatedUser) -> OnboardingView:
        if not self.settings.enabled:
            return public_view(self.settings, None, user)
        row = await self.store.get(user.user_id)
        try:
            invitation = await self._invitation(user, row)
        except LiteLLMOnboardingError:
            return public_view(self.settings, row, user, unavailable=True)
        row, should_send = await self.store.begin(user, invitation)
        if not should_send:
            if row.status == "sending":
                return public_view(self.settings, row, user)
            if row.invitation_id and (
                invitation is None
                or invitation.invitation_id != row.invitation_id
                or invitation.user_id != row.litellm_user_id
            ):
                # Another request finished provisioning or renewing while we read.
                return await self.status(user)
            return public_view(self.settings, row, user, invitation)
        return await self._deliver(user, row, invitation)

    async def _deliver(
        self, user: AuthenticatedUser, row: LiteLLMUserOnboarding, invitation: LiteLLMInvitation | None
    ) -> OnboardingView:
        try:
            async with asyncio.timeout(self.settings.request_timeout_seconds):
                invitation = await self._prepare(user, row, invitation)
                if invitation.is_accepted:
                    row = await self.store.finish(row, "invitation_already_accepted")
                    return public_view(self.settings, row, user, invitation)
                await self._send(user, row, invitation)
        except LiteLLMIdentityError:
            row = await self.store.finish(row, "identity_sync_failed")
            return public_view(self.settings, row, user, unavailable=True)
        except (LiteLLMOnboardingError, EmailDeliveryError) as error:
            row = await self.store.finish(row, error.code, ambiguous=error.ambiguous)
            return public_view(
                self.settings, row, user, invitation, unavailable=isinstance(error, LiteLLMOnboardingError)
            )
        except (TimeoutError, asyncio.CancelledError) as error:
            row = await self.store.finish(row, "invitation_delivery_uncertain", ambiguous=True)
            if isinstance(error, asyncio.CancelledError):
                raise
            return public_view(self.settings, row, user, unavailable=True)
        except Exception:  # noqa: BLE001 - upstream exceptions can contain private setup links
            logger.warning("onboarding.request_failed")
            row = await self.store.finish(row, "invitation_delivery_uncertain", ambiguous=True)
            return public_view(self.settings, row, user, unavailable=True)
        row = await self.store.finish(row)
        return public_view(self.settings, row, user, invitation)

    async def _prepare(
        self, user: AuthenticatedUser, row: LiteLLMUserOnboarding, invitation: LiteLLMInvitation | None
    ) -> LiteLLMInvitation:
        native = await self.identity.onboarding_user(user, row.litellm_user_id)
        if row.invitation_id and (
            invitation is None
            or invitation.invitation_id != row.invitation_id
            or invitation.user_id != native["user_id"]
        ):
            raise LiteLLMOnboardingError("invitation_binding_unavailable")
        row.litellm_user_id = native["user_id"]
        await row.save(update_fields=["litellm_user_id", "updated_at"])
        if invitation is None or (not invitation.is_accepted and invitation.expires_at <= datetime.now(UTC)):
            invitation = await self.invitations.create(row.litellm_user_id)
        row.invitation_id = invitation.invitation_id
        await row.save(update_fields=["invitation_id", "updated_at"])
        return invitation

    async def _send(
        self, user: AuthenticatedUser, row: LiteLLMUserOnboarding, invitation: LiteLLMInvitation
    ) -> None:
        # The template reuses public_view; import here to avoid a module cycle.
        from app.services.onboarding_email_template import invitation_message

        message = invitation_message(self.email, self.settings, row, user, invitation)
        if not await self.store.current(row):
            raise EmailDeliveryError("smtp_identity_changed")
        await self.email.send(message)
