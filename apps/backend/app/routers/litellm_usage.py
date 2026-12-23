"""The caller's own LiteLLM usage, shown in the Axon header."""

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException

from app.authentication import litellm_identity, require_authenticated_user
from app.clients.auth_service import AuthData, AuthServiceError
from app.clients.litellm.dependencies import get_litellm_usage_client
from app.clients.litellm.usage import DailyUsage, LiteLLMUsageClient, LiteLLMUsageError

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/litellm/usage", tags=["litellm-usage"])
NO_STORE = {"Cache-Control": "no-store"}


@router.get("/today", response_model=DailyUsage)
async def usage_today(
    auth: Annotated[AuthData, Depends(require_authenticated_user)],
    usage: Annotated[LiteLLMUsageClient, Depends(get_litellm_usage_client)],
) -> DailyUsage:
    """Totals for the current UTC day; the user always comes from the verified session."""
    try:
        user = litellm_identity(auth)
    except AuthServiceError:
        raise HTTPException(422, "Verified identity is unavailable", headers=NO_STORE) from None
    try:
        return await usage.today(user)
    except LiteLLMUsageError as error:
        logger.warning("litellm_usage.failed reason=%s", error)
        raise HTTPException(503, "Usage is temporarily unavailable", headers=NO_STORE) from None
