"""Owner-only invitation status and inline, deduplicated email delivery."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from tortoise.exceptions import BaseORMException

from app.authentication import litellm_identity, require_authenticated_user
from app.clients.auth_service import AuthData, AuthenticatedUser, AuthServiceError
from app.clients.litellm.dependencies import LITELLM_TRANSPORT_STATE_KEY, get_litellm_identity_client
from app.clients.litellm.invitations import LiteLLMInvitationClient
from app.core.config import get_settings
from app.core.smtp import validate_email_address
from app.services.email import EmailService
from app.services.litellm_onboarding import OnboardingService, OnboardingView, public_view

router = APIRouter(prefix="/api/v1/litellm/onboarding", tags=["litellm-onboarding"])


def _identity(auth: AuthData) -> AuthenticatedUser:
    try:
        user = litellm_identity(auth)
        validate_email_address(user.user_email.strip().casefold())
    except (AuthServiceError, ValueError):
        raise HTTPException(422, "Verified identity is unavailable", headers={"Cache-Control": "no-store"}) from None
    return user


def _service(request: Request) -> OnboardingService:
    settings = get_settings()
    transport = getattr(request.app.state, LITELLM_TRANSPORT_STATE_KEY)
    return OnboardingService(
        settings.litellm.onboarding,
        get_litellm_identity_client(request),
        LiteLLMInvitationClient(settings.litellm, transport),
        EmailService(settings.smtp),
    )


@router.get("", response_model=OnboardingView)
async def onboarding_status(
    request: Request, response: Response, auth: Annotated[AuthData, Depends(require_authenticated_user)]
) -> OnboardingView:
    response.headers["Cache-Control"] = "no-store"
    settings = get_settings().litellm.onboarding
    if not settings.enabled:
        return OnboardingView(enabled=False, status="disabled")
    user = _identity(auth)
    try:
        row = await _service(request).status(user)
    except BaseORMException:
        raise HTTPException(503, "Dashboard setup is temporarily unavailable") from None
    return public_view(settings, row, user)


@router.post("/ensure", response_model=OnboardingView)
async def ensure_onboarding(
    request: Request, response: Response, auth: Annotated[AuthData, Depends(require_authenticated_user)]
) -> OnboardingView:
    response.headers["Cache-Control"] = "no-store"
    settings = get_settings().litellm.onboarding
    if not settings.enabled:
        return OnboardingView(enabled=False, status="disabled")
    user = _identity(auth)
    try:
        row = await _service(request).ensure(user)
    except BaseORMException:
        raise HTTPException(503, "Dashboard setup is temporarily unavailable") from None
    view = public_view(settings, row, user)
    response.status_code = 202 if view.processing else 200
    return view
