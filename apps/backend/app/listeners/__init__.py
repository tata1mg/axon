"""Application lifecycle listener registration."""

from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager

from fastapi import FastAPI

from app.clients.auth_service import AUTH_SERVICE_CLIENT_STATE_KEY, AuthServiceClient
from app.clients.oidc import OIDC_CLIENT_STATE_KEY, OidcClient
from app.core.config import get_settings
from app.listeners.database import close_database, initialize_database
from app.listeners.litellm import close_litellm_proxy, initialize_litellm_proxy
from app.listeners.storage import close_storage, initialize_storage
from app.observability.sentry import sentry_lifespan
from app.proxies.otel import close_otel_proxy, initialize_otel_proxy
from app.telemetry import close_backend_telemetry, initialize_backend_telemetry


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Start dependencies in order and close initialized resources in reverse order."""
    # The outer Sentry context captures failures after dependency cleanup, then
    # flushes before Starlette/uvicorn can see and re-report the same exception.
    async with sentry_lifespan(), AsyncExitStack() as stack:
        await initialize_backend_telemetry(app)
        stack.push_async_callback(close_backend_telemetry, app)

        await initialize_database(app)
        stack.push_async_callback(close_database, app)

        await initialize_litellm_proxy(app)
        stack.push_async_callback(close_litellm_proxy, app)

        await initialize_storage(app)
        stack.push_async_callback(close_storage, app)

        auth_settings = get_settings().auth_service
        if auth_settings is not None:
            auth_client = AuthServiceClient(auth_settings)
            setattr(app.state, AUTH_SERVICE_CLIENT_STATE_KEY, auth_client)
            stack.push_async_callback(auth_client.close)

        oidc_settings = get_settings().oidc
        if oidc_settings is not None:
            # Discovery and signing keys load lazily on first use, so a provider outage
            # at startup degrades sign-in instead of blocking the whole backend.
            oidc_client = OidcClient(oidc_settings)
            setattr(app.state, OIDC_CLIENT_STATE_KEY, oidc_client)
            stack.push_async_callback(oidc_client.close)

        await initialize_otel_proxy(app)
        stack.push_async_callback(close_otel_proxy, app)

        yield
