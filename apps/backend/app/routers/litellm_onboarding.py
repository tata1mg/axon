"""Owner-only LiteLLM dashboard invite links: automatic once per user, explicit on demand."""

from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from tortoise.exceptions import BaseORMException

from app.authentication import litellm_identity, require_authenticated_user
from app.clients.auth_service import AuthData, AuthenticatedUser, AuthServiceError
from app.clients.litellm.dependencies import LITELLM_TRANSPORT_STATE_KEY, get_litellm_identity_client
from app.clients.litellm.invitations import LiteLLMInvitationClient
from app.core.config import get_settings
from app.services.litellm_onboarding import OnboardingService, OnboardingView, normalized_email

router = APIRouter(prefix="/api/v1/litellm/onboarding", tags=["litellm-onboarding"])
NO_STORE = {"Cache-Control": "no-store"}


def _identity(auth: AuthData) -> AuthenticatedUser:
    try:
        user = litellm_identity(auth)
        normalized_email(user.user_email)
    except (AuthServiceError, ValueError):
        raise HTTPException(422, "Verified identity is unavailable", headers=NO_STORE) from None
    return user


def _service(request: Request) -> OnboardingService:
    settings = get_settings()
    transport = getattr(request.app.state, LITELLM_TRANSPORT_STATE_KEY)
    return OnboardingService(
        settings.litellm.onboarding,
        get_litellm_identity_client(request),
        LiteLLMInvitationClient(settings.litellm, transport),
    )


async def _run(
    request: Request,
    response: Response,
    auth: AuthData,
    action: Callable[[OnboardingService, AuthenticatedUser], Awaitable[OnboardingView]],
) -> OnboardingView:
    response.headers.update(NO_STORE)
    if not get_settings().litellm.onboarding.enabled:
        return OnboardingView(enabled=False, status="disabled")
    user = _identity(auth)
    try:
        view = await action(_service(request), user)
    except BaseORMException:
        raise HTTPException(503, "Dashboard setup is temporarily unavailable", headers=NO_STORE) from None
    if view.processing:
        response.status_code = 202
    return view


@router.get("", response_model=OnboardingView)
async def onboarding_status(
    request: Request, response: Response, auth: Annotated[AuthData, Depends(require_authenticated_user)]
) -> OnboardingView:
    """Local record only; never contacts LiteLLM or returns an invite link."""
    return await _run(request, response, auth, OnboardingService.status)


@router.post("/ensure", response_model=OnboardingView)
async def ensure_onboarding(
    request: Request, response: Response, auth: Annotated[AuthData, Depends(require_authenticated_user)]
) -> OnboardingView:
    """Generate the automatic invite link only if none was recorded for this user."""
    return await _run(request, response, auth, OnboardingService.ensure)


@router.post("/invitation", response_model=OnboardingView)
async def create_invitation(
    request: Request, response: Response, auth: Annotated[AuthData, Depends(require_authenticated_user)]
) -> OnboardingView:
    """Always generate a fresh invite link for the caller."""
    return await _run(request, response, auth, OnboardingService.regenerate)
