"""Map an identity-provider identity to Axon's stable numeric user ID.

Lookup order on every sign-in:

1. A row already linked to this (issuer, subject): that is the user. Keep its email and name current.
2. Otherwise a row with the same verified email that is not linked yet (imported from axon-auth), or
   that is linked to a different issuer (the deployment moved to a new provider): link it to this
   identity and keep its ID, so session backups, audit history, LiteLLM keys and spend carry over.
3. Otherwise create a new user with the next ID.

A row with this email already linked to a *different* subject of the *same* issuer is refused:
the provider is saying this is a different person, and an operator must resolve it.
"""

import logging
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from tortoise.exceptions import IntegrityError
from tortoise.transactions import in_transaction

from app.models.user import AxonUser

logger = logging.getLogger(__name__)

_CACHE_SECONDS = 60
_MAX_CACHE = 10_000
# Avoid a database write on every request just to record activity.
_LAST_LOGIN_RESOLUTION = timedelta(hours=1)


class IdentityConflictError(Exception):
    """The email belongs to an Axon user already linked to another identity of this provider."""


@dataclass(frozen=True, slots=True)
class VerifiedIdentity:
    issuer: str
    subject: str
    email: str
    name: str | None
    email_verified: bool


@dataclass(frozen=True, slots=True)
class ResolvedUser:
    user_id: int
    email: str
    name: str | None


_cache: OrderedDict[tuple[str, str], tuple[float, ResolvedUser]] = OrderedDict()


def clear_user_cache() -> None:
    _cache.clear()


async def resolve_user(identity: VerifiedIdentity) -> ResolvedUser:
    key = (identity.issuer, identity.subject)
    cached = _cache.get(key)
    if cached is not None and cached[0] > time.monotonic() and cached[1].email == identity.email:
        _cache.move_to_end(key)
        return cached[1]
    # A concurrent first sign-in can race this one to link or create; the retry then finds its row.
    for attempt in range(2):
        try:
            user = await _resolve(identity)
            break
        except IntegrityError:
            if attempt == 1:
                raise
    resolved = ResolvedUser(user_id=user.id, email=identity.email, name=identity.name or user.name)
    _cache[key] = (time.monotonic() + _CACHE_SECONDS, resolved)
    while len(_cache) > _MAX_CACHE:
        _cache.popitem(last=False)
    return resolved


async def _resolve(identity: VerifiedIdentity) -> AxonUser:
    now = datetime.now(UTC)
    user = await AxonUser.get_or_none(oidc_issuer=identity.issuer, oidc_subject=identity.subject)
    if user is not None:
        await _refresh_profile(user, identity, now)
        return user

    async with in_transaction():
        user = await AxonUser.select_for_update().get_or_none(email=identity.email)
        if user is None:
            user = await AxonUser.create(
                email=identity.email,
                name=identity.name,
                oidc_issuer=identity.issuer,
                oidc_subject=identity.subject,
                last_login_at=now,
            )
            logger.info("auth.user_created user_id=%s", user.id)
            return user
        if user.oidc_subject is not None and user.oidc_issuer == identity.issuer:
            logger.warning("auth.identity_conflict user_id=%s", user.id)
            raise IdentityConflictError
        if not identity.email_verified:
            # Never hand an existing account to an identity whose email the provider has not verified.
            raise IdentityConflictError
        relinked = user.oidc_subject is not None
        user.oidc_issuer = identity.issuer
        user.oidc_subject = identity.subject
        user.name = identity.name or user.name
        user.last_login_at = now
        await user.save(update_fields=["oidc_issuer", "oidc_subject", "name", "last_login_at", "updated_at"])
        logger.info("auth.user_linked user_id=%s relinked=%s", user.id, relinked)
        return user


async def _refresh_profile(user: AxonUser, identity: VerifiedIdentity, now: datetime) -> None:
    fields: list[str] = []
    if identity.name and identity.name != user.name:
        user.name = identity.name
        fields.append("name")
    last_login = user.last_login_at
    if last_login is not None and last_login.tzinfo is None:
        last_login = last_login.replace(tzinfo=UTC)
    if last_login is None or now - last_login > _LAST_LOGIN_RESOLUTION:
        user.last_login_at = now
        fields.append("last_login_at")
    if identity.email != user.email and identity.email_verified:
        previous = user.email
        user.email = identity.email
        try:
            await user.save(update_fields=[*fields, "email", "updated_at"])
            logger.info("auth.user_email_changed user_id=%s", user.id)
            return
        except IntegrityError:
            # Another row owns the new address. Keep the old one; the subject still identifies the user.
            user.email = previous
            logger.warning("auth.user_email_change_conflict user_id=%s", user.id)
    if fields:
        await user.save(update_fields=[*fields, "updated_at"])
