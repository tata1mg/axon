"""Request-driven LiteLLM dashboard invite links shown in the TUI.

The first authenticated TUI startup of every Axon user (new or pre-existing LiteLLM
account) generates one invite link and records it. Later startups never generate links;
they only check (until it happens) whether LiteLLM reports the latest invite accepted.
The browser proxy also reports registration as it happens, so access is granted immediately.
Users may explicitly generate a fresh link at any time.
"""

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from typing import Literal
from urllib.parse import urlencode

from pydantic import BaseModel, Field
from tortoise import connections
from tortoise.expressions import F

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.identity import LiteLLMIdentityClient, LiteLLMIdentityError
from app.clients.litellm.invitations import LiteLLMInvitation, LiteLLMInvitationClient, LiteLLMOnboardingError
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMDashboardInvitation

logger = logging.getLogger(__name__)

# Account states an operator must resolve; retrying alone cannot fix them.
ATTENTION_CODES = frozenset(
    {
        "user_blocked",
        "user_disabled",
        "privileged_role_review_required",
        "identity_ownership_review_required",
        "identity_conflict",
        "email_conflict",
    }
)
_TABLE = LiteLLMDashboardInvitation._meta.db_table
# Claim the automatic invite only when none was recorded and no live request owns it.
_CLAIM_SQL = f"""
INSERT INTO "{_TABLE}" AS existing (axon_user_id, user_email, status)
VALUES ($1, $2, 'creating')
ON CONFLICT (axon_user_id) DO UPDATE
SET status = 'creating', user_email = EXCLUDED.user_email, last_error_code = NULL, updated_at = now()
WHERE existing.status = 'failed' OR (existing.status = 'creating' AND existing.updated_at < $3)
RETURNING id, litellm_user_id
"""
# Explicit requests always proceed; they only ensure the row exists.
_RESERVE_SQL = f"""
INSERT INTO "{_TABLE}" AS existing (axon_user_id, user_email, status)
VALUES ($1, $2, 'creating')
ON CONFLICT (axon_user_id) DO UPDATE SET user_email = EXCLUDED.user_email, updated_at = now()
RETURNING id, litellm_user_id
"""
_FAIL_SQL = f"""
UPDATE "{_TABLE}"
SET status = CASE WHEN status = 'creating' THEN 'failed' ELSE status END,
    last_error_code = $2, updated_at = now()
WHERE id = $1
"""


def normalized_email(value: str) -> str:
    """One plain ASCII mailbox, matching LiteLLM's exact-email identity resolution."""
    email = value.strip().casefold() if isinstance(value, str) else ""
    local, _, domain = email.partition("@")
    if (
        not 3 <= len(email) <= 320
        or not local
        or not domain
        or "@" in domain
        or any(ord(character) <= 32 or ord(character) >= 127 for character in email)
        or any(character in email for character in ',;<>()[]\\"')
    ):
        raise ValueError("A single valid email address is required")
    return email


class OnboardingView(BaseModel):
    enabled: bool
    status: Literal[
        "disabled",
        "not_started",
        "preparing",
        "invited",
        "expired",
        "accepted",
        "attention_required",
        "unavailable",
    ]
    owner_id: str | None = None
    dashboard_url: str | None = None
    # Only from POST requests, and only for an unaccepted, unexpired invitation.
    invitation_url: str | None = Field(default=None, repr=False)
    invitation_created_at: datetime | None = None
    invitation_expires_at: datetime | None = None
    invitation_accepted_at: datetime | None = None
    # True only in the response of the request that generated the link.
    created: bool = False
    processing: bool = False
    retry_after_seconds: int | None = None
    reason: str | None = None


def _reason(code: str | None) -> tuple[Literal["attention_required", "unavailable"], str]:
    if code in ATTENTION_CODES:
        return "attention_required", "administrator_review_required"
    return "unavailable", "temporarily_unavailable"


class OnboardingStore:
    def __init__(self, settings: LiteLLMOnboardingSettings) -> None:
        self.settings = settings

    def stale_before(self) -> datetime:
        # A request that held a claim longer than its own deadline has died.
        return datetime.now(UTC) - timedelta(seconds=self.settings.request_timeout_seconds + 30)

    async def get(self, owner: int) -> LiteLLMDashboardInvitation | None:
        return await LiteLLMDashboardInvitation.filter(axon_user_id=owner).first()

    async def get_native(self, litellm_user_id: str) -> LiteLLMDashboardInvitation | None:
        return await LiteLLMDashboardInvitation.filter(litellm_user_id=litellm_user_id, status="created").first()

    async def claim(self, owner: int, email: str) -> tuple[int, str | None] | None:
        rows = await connections.get("default").execute_query_dict(_CLAIM_SQL, [owner, email, self.stale_before()])
        return (rows[0]["id"], rows[0]["litellm_user_id"]) if rows else None

    async def reserve(self, owner: int, email: str) -> tuple[int, str | None]:
        rows = await connections.get("default").execute_query_dict(_RESERVE_SQL, [owner, email])
        return rows[0]["id"], rows[0]["litellm_user_id"]

    async def record(
        self, row_id: int, email: str, litellm_user_id: str, invitation: LiteLLMInvitation
    ) -> LiteLLMDashboardInvitation:
        await LiteLLMDashboardInvitation.filter(id=row_id).update(
            status="created",
            user_email=email,
            litellm_user_id=litellm_user_id,
            invitation_id=invitation.invitation_id,
            invitation_created_at=invitation.created_at,
            invitation_expires_at=invitation.expires_at,
            invitations_created=F("invitations_created") + 1,
            last_error_code=None,
            updated_at=datetime.now(UTC),
        )
        return await LiteLLMDashboardInvitation.get(id=row_id)

    async def accept(self, row: LiteLLMDashboardInvitation) -> LiteLLMDashboardInvitation:
        await LiteLLMDashboardInvitation.filter(id=row.id, invitation_accepted_at__isnull=True).update(
            invitation_accepted_at=datetime.now(UTC), updated_at=datetime.now(UTC)
        )
        return await LiteLLMDashboardInvitation.get(id=row.id)

    async def fail(self, row_id: int, code: str) -> LiteLLMDashboardInvitation:
        # A failed regeneration keeps an earlier 'created' record intact.
        await connections.get("default").execute_query(_FAIL_SQL, [row_id, code])
        return await LiteLLMDashboardInvitation.get(id=row_id)


class OnboardingService:
    def __init__(
        self,
        settings: LiteLLMOnboardingSettings,
        identity: LiteLLMIdentityClient,
        invitations: LiteLLMInvitationClient,
    ) -> None:
        self.settings = settings
        self.store = OnboardingStore(settings)
        self.identity = identity
        self.invitations = invitations

    def view(
        self,
        user: AuthenticatedUser,
        row: LiteLLMDashboardInvitation | None,
        invitation: LiteLLMInvitation | None = None,
        *,
        error_code: str | None = None,
        include_link: bool = False,
    ) -> OnboardingView:
        if not self.settings.enabled:
            return OnboardingView(enabled=False, status="disabled")
        view = OnboardingView(
            enabled=True,
            status="not_started",
            owner_id=str(user.user_id),
            dashboard_url=self.settings.public_ui_base_url + "/ui/",
        )
        if row is not None:
            view.invitation_created_at = row.invitation_created_at
            view.invitation_expires_at = row.invitation_expires_at
            view.invitation_accepted_at = row.invitation_accepted_at
        if invitation is not None:
            view.status = "invited"
            view.created = True
            view.invitation_created_at = invitation.created_at
            view.invitation_expires_at = invitation.expires_at
            view.invitation_url = self._link(invitation.invitation_id)
        elif error_code is not None:
            view.status, view.reason = _reason(error_code)
        elif row is None:
            pass
        elif row.status == "created":
            self._recorded(view, row, include_link=include_link)
        elif row.status == "failed":
            view.status, view.reason = _reason(row.last_error_code)
        elif row.updated_at >= self.store.stale_before():
            view.status = "preparing"
            view.processing = True
            view.retry_after_seconds = 3
        return view

    def _recorded(self, view: OnboardingView, row: LiteLLMDashboardInvitation, *, include_link: bool) -> None:
        if row.invitation_accepted_at is not None:
            view.status = "accepted"
        elif row.invitation_expires_at is None or row.invitation_expires_at <= datetime.now(UTC):
            view.status = "expired"
        else:
            view.status = "invited"
            if include_link and row.invitation_id:
                view.invitation_url = self._link(row.invitation_id)

    def _link(self, invitation_id: str) -> str:
        # LiteLLM's native UI requires this exact query parameter for signup.
        return self.settings.public_ui_base_url + "/ui/onboarding?" + urlencode({"invitation_id": invitation_id})

    async def _reconcile(self, user: AuthenticatedUser, row: LiteLLMDashboardInvitation) -> OnboardingView:
        """Ask LiteLLM once per startup whether the latest invite was accepted, until it is."""
        if row.invitation_accepted_at is not None or not row.invitation_id or not row.litellm_user_id:
            return self.view(user, row)
        try:
            async with asyncio.timeout(self.settings.request_timeout_seconds):
                invitation = await self.invitations.info(row.litellm_user_id, row.invitation_id)
        except (LiteLLMOnboardingError, TimeoutError):
            # Unknown acceptance: keep offering the recorded, unexpired link.
            return self.view(user, row, include_link=True)
        if invitation.is_accepted:
            return await self._accept(user, row)
        return self.view(user, row, include_link=True)

    async def _accept(self, user: AuthenticatedUser, row: LiteLLMDashboardInvitation) -> OnboardingView:
        if not await self._join_access_groups(user):
            # Acceptance stays unrecorded so the next startup retries the join.
            view = self.view(user, row)
            view.status = "accepted"
            return view
        logger.info("onboarding.invitation_accepted axon_user_id=%s", user.user_id)
        return self.view(user, await self.store.accept(row))

    async def registered(self, litellm_user_id: str, invitation_id: str) -> None:
        """React to a dashboard registration seen by the browser proxy.

        The IDs come from the browser, so acceptance is always confirmed with LiteLLM first.
        Any failure here is recovered by the next TUI startup.
        """
        if not self.settings.enabled:
            return
        row = await self.store.get_native(litellm_user_id)
        if row is None or row.invitation_accepted_at is not None:
            return
        try:
            async with asyncio.timeout(self.settings.request_timeout_seconds):
                invitation = await self.invitations.info(litellm_user_id, invitation_id)
        except (LiteLLMOnboardingError, TimeoutError):
            logger.warning("onboarding.registration_check_failed axon_user_id=%s", row.axon_user_id)
            return
        if invitation.is_accepted:
            await self._accept(AuthenticatedUser(user_id=row.axon_user_id, user_email=row.user_email), row)

    async def _join_access_groups(self, user: AuthenticatedUser) -> bool:
        group_ids = self.settings.access_group_ids
        if not group_ids:
            return True
        try:
            async with asyncio.timeout(self.settings.request_timeout_seconds):
                await self.identity.join_access_groups(user, group_ids)
        except (LiteLLMIdentityError, TimeoutError) as error:
            # Identity errors are sanitized; they never contain upstream bodies or keys.
            logger.warning("onboarding.access_group_join_failed axon_user_id=%s error=%s", user.user_id, error)
            return False
        logger.info("onboarding.access_groups_joined axon_user_id=%s count=%s", user.user_id, len(group_ids))
        return True

    async def status(self, user: AuthenticatedUser) -> OnboardingView:
        """Local state only: no LiteLLM requests and never an invite link."""
        if not self.settings.enabled:
            return self.view(user, None)
        return self.view(user, await self.store.get(user.user_id))

    async def ensure(self, user: AuthenticatedUser) -> OnboardingView:
        """Generate the automatic invite once per user; afterwards only reconcile acceptance."""
        if not self.settings.enabled:
            return self.view(user, None)
        row = await self.store.get(user.user_id)
        if row is not None and row.status == "created":
            return await self._reconcile(user, row)
        claim = await self.store.claim(user.user_id, normalized_email(user.user_email))
        if claim is None:
            # Recorded meanwhile, or another live request is generating it.
            return self.view(user, await self.store.get(user.user_id))
        return await self._generate(user, *claim)

    async def regenerate(self, user: AuthenticatedUser) -> OnboardingView:
        """Explicit user action: always generate a fresh invite link."""
        if not self.settings.enabled:
            return self.view(user, None)
        reservation = await self.store.reserve(user.user_id, normalized_email(user.user_email))
        return await self._generate(user, *reservation)

    async def _native_user(self, user: AuthenticatedUser, litellm_user_id: str | None) -> str:
        try:
            native = await self.identity.onboarding_user(user, litellm_user_id)
        except LiteLLMOnboardingError as error:
            if error.code != "mapped_user_missing" or litellm_user_id is None:
                raise
            # The recorded native user was deleted; resolve again by verified email.
            native = await self.identity.onboarding_user(user, None)
        return native["user_id"]

    async def _generate(self, user: AuthenticatedUser, row_id: int, litellm_user_id: str | None) -> OnboardingView:
        email = normalized_email(user.user_email)
        code: str
        try:
            async with asyncio.timeout(self.settings.request_timeout_seconds):
                native_user_id = await self._native_user(user, litellm_user_id)
                invitation = await self.invitations.create(native_user_id)
        except LiteLLMOnboardingError as error:
            code = error.code
        except LiteLLMIdentityError as error:
            code = "user_disabled" if error.status_code == 403 else "identity_sync_failed"
        except TimeoutError:
            code = "invitation_request_timed_out"
        except asyncio.CancelledError:
            await self.store.fail(row_id, "invitation_request_cancelled")
            raise
        except Exception:  # noqa: BLE001 - upstream exceptions can contain private setup links
            code = "invitation_request_failed"
        else:
            row = await self.store.record(row_id, email, native_user_id, invitation)
            logger.info("onboarding.invitation_created axon_user_id=%s count=%s", user.user_id, row.invitations_created)
            return self.view(user, row, invitation)
        logger.warning("onboarding.invitation_failed axon_user_id=%s code=%s", user.user_id, code)
        row = await self.store.fail(row_id, code)
        return self.view(user, row, error_code=code)
