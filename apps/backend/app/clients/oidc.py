"""OpenID Connect provider client: discovery, signing keys, token checks and code exchange.

Access tokens are verified locally against the provider's published signing keys (JWKS), so an
ordinary API request makes no network call. The provider is contacted only to refresh cached
discovery metadata or keys, to read userinfo when an access token carries no email, and for the
admin dashboard's code exchange and refresh.
"""

import asyncio
import base64
import hashlib
import logging
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, urlencode

import httpx
import jwt
from fastapi import Request

from app.core.oidc import OidcSettings

logger = logging.getLogger(__name__)

OIDC_CLIENT_STATE_KEY = "oidc_client"
# Never refetch keys for an unknown kid more often than this, so forged tokens cannot hammer the provider.
_MIN_JWKS_REFRESH_SECONDS = 30
_MAX_USERINFO_CACHE = 4096
_MAX_RESPONSE_BYTES = 256 * 1024


class OidcTokenError(Exception):
    """The token is not acceptable. ``reason`` is a sanitized auth reason code."""

    def __init__(self, reason: str, message: str = "Token rejected") -> None:
        super().__init__(message)
        self.reason = reason


class OidcUnavailableError(Exception):
    """The provider could not be reached or answered with something unusable."""


@dataclass(frozen=True, slots=True)
class ProviderMetadata:
    issuer: str
    jwks_uri: str
    token_endpoint: str
    authorization_endpoint: str
    userinfo_endpoint: str | None
    device_authorization_endpoint: str | None
    end_session_endpoint: str | None


@dataclass(frozen=True, slots=True)
class TokenSet:
    access_token: str
    refresh_token: str | None
    id_token: str | None
    expires_in: int | None


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def pkce_challenge(verifier: str) -> str:
    return b64url(hashlib.sha256(verifier.encode("ascii")).digest())


class OidcClient:
    def __init__(self, settings: OidcSettings) -> None:
        self.settings = settings
        # trust_env: a public identity provider may sit behind the deployment's egress proxy or custom CA.
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(settings.http_timeout_seconds),
            follow_redirects=False,
            trust_env=True,
        )
        self._metadata: ProviderMetadata | None = None
        self._metadata_expires = 0.0
        # kid -> (key, the algorithm the provider declared for it, if any)
        self._jwks: dict[str, tuple[jwt.PyJWK, str | None]] = {}
        self._jwks_expires = 0.0
        self._jwks_fetched_at = 0.0
        self._lock = asyncio.Lock()
        self._userinfo: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()

    async def close(self) -> None:
        await self._client.aclose()

    # ---- provider metadata and keys -------------------------------------------------------

    async def _get_json(self, url: str, *, headers: dict[str, str] | None = None) -> dict[str, Any]:
        try:
            response = await self._client.get(url, headers=headers)
        except httpx.HTTPError as exc:
            raise OidcUnavailableError("Identity provider is unreachable") from exc
        if response.status_code in {401, 403}:
            raise OidcTokenError("access_token_invalid")
        if not response.is_success or len(response.content) > _MAX_RESPONSE_BYTES:
            raise OidcUnavailableError(f"Identity provider returned HTTP {response.status_code}")
        try:
            payload = response.json()
        except ValueError as exc:
            raise OidcUnavailableError("Identity provider returned invalid JSON") from exc
        if not isinstance(payload, dict):
            raise OidcUnavailableError("Identity provider returned invalid JSON")
        return payload

    async def metadata(self) -> ProviderMetadata:
        now = time.monotonic()
        if self._metadata is not None and now < self._metadata_expires:
            return self._metadata
        async with self._lock:
            if self._metadata is not None and time.monotonic() < self._metadata_expires:
                return self._metadata
            url = f"{self.settings.issuer.rstrip('/')}/.well-known/openid-configuration"
            try:
                payload = await self._get_json(url)
            except OidcUnavailableError:
                if self._metadata is not None:
                    # Keep serving with the last known metadata through a provider blip.
                    logger.warning("OIDC discovery refresh failed; using cached metadata")
                    return self._metadata
                raise
            if payload.get("issuer") != self.settings.issuer:
                raise OidcUnavailableError("Discovery document issuer does not match AUTH.OIDC.ISSUER")

            def endpoint(name: str, required: bool = False) -> str | None:
                value = payload.get(name)
                if value is None and not required:
                    return None
                if not isinstance(value, str) or not value.startswith(("https://", "http://")):
                    raise OidcUnavailableError(f"Discovery document has no valid {name}")
                return value

            self._metadata = ProviderMetadata(
                issuer=self.settings.issuer,
                jwks_uri=endpoint("jwks_uri", True) or "",
                token_endpoint=endpoint("token_endpoint", True) or "",
                authorization_endpoint=endpoint("authorization_endpoint", True) or "",
                userinfo_endpoint=endpoint("userinfo_endpoint"),
                device_authorization_endpoint=endpoint("device_authorization_endpoint"),
                end_session_endpoint=endpoint("end_session_endpoint"),
            )
            self._metadata_expires = time.monotonic() + self.settings.jwks_cache_seconds
            return self._metadata

    async def _refresh_jwks(self, *, force: bool) -> None:
        async with self._lock:
            now = time.monotonic()
            if not force and self._jwks and now < self._jwks_expires:
                return
            if force and now - self._jwks_fetched_at < _MIN_JWKS_REFRESH_SECONDS:
                return
            self._jwks_fetched_at = now
        metadata = await self.metadata()
        try:
            payload = await self._get_json(metadata.jwks_uri)
        except OidcUnavailableError:
            if self._jwks:
                logger.warning("OIDC signing key refresh failed; using cached keys")
                return
            raise
        keys: dict[str, tuple[jwt.PyJWK, str | None]] = {}
        raw_keys = payload.get("keys")
        for raw in raw_keys if isinstance(raw_keys, list) else []:
            if not isinstance(raw, dict) or raw.get("use") not in (None, "sig"):
                continue
            try:
                key = jwt.PyJWK(raw)
            except jwt.PyJWTError:
                # Skip key types this backend cannot use (for example encryption-only keys).
                continue
            declared = raw.get("alg")
            keys[key.key_id or ""] = (key, declared if isinstance(declared, str) else None)
        if not keys:
            raise OidcUnavailableError("Identity provider published no usable signing keys")
        async with self._lock:
            self._jwks = keys
            self._jwks_expires = time.monotonic() + self.settings.jwks_cache_seconds

    async def _signing_key(self, kid: str | None) -> tuple[jwt.PyJWK, str | None]:
        await self._refresh_jwks(force=False)
        key = self._find_key(kid)
        if key is None:
            # The provider may have rotated keys since the last fetch.
            await self._refresh_jwks(force=True)
            key = self._find_key(kid)
        if key is None:
            raise OidcTokenError("access_token_invalid", "Unknown signing key")
        return key

    def _find_key(self, kid: str | None) -> tuple[jwt.PyJWK, str | None] | None:
        if kid is not None:
            return self._jwks.get(kid)
        # A provider with a single unnamed key may omit kid.
        return next(iter(self._jwks.values())) if len(self._jwks) == 1 else None

    # ---- token checks ---------------------------------------------------------------------

    async def verify_jwt(self, token: str, *, audiences: tuple[str, ...], nonce: str | None = None) -> dict[str, Any]:
        """Verify signature, issuer, audience and lifetime; return the claims."""
        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError as exc:
            raise OidcTokenError("access_token_invalid", "Malformed token") from exc
        algorithm = header.get("alg")
        if algorithm not in self.settings.algorithms:
            raise OidcTokenError("access_token_invalid", "Unsupported token algorithm")
        kid = header.get("kid")
        key, declared_algorithm = await self._signing_key(kid if isinstance(kid, str) else None)
        if declared_algorithm is not None and declared_algorithm != algorithm:
            raise OidcTokenError("access_token_invalid", "Signing key algorithm mismatch")
        try:
            claims = jwt.decode(
                token,
                key=key.key,
                algorithms=[algorithm],
                audience=list(audiences),
                issuer=self.settings.issuer,
                leeway=self.settings.leeway_seconds,
                options={"require": ["exp", "iss", "sub", "aud"]},
            )
        except jwt.ExpiredSignatureError as exc:
            raise OidcTokenError("session_expired", "Token expired") from exc
        except jwt.PyJWTError as exc:
            raise OidcTokenError("access_token_invalid", "Token rejected") from exc
        if nonce is not None and claims.get("nonce") != nonce:
            raise OidcTokenError("access_token_invalid", "Token nonce mismatch")
        if not isinstance(claims.get("sub"), str) or not claims["sub"]:
            raise OidcTokenError("access_token_invalid", "Token has no subject")
        return claims

    async def verify_access_token(self, token: str) -> dict[str, Any]:
        return await self.verify_jwt(token, audiences=self.settings.audiences)

    async def userinfo(self, token: str, expires_at: float) -> dict[str, Any]:
        """Profile claims for a token that carries none; cached until the token expires."""
        cache_key = hashlib.sha256(token.encode("utf-8")).hexdigest()
        cached = self._userinfo.get(cache_key)
        now = time.time()
        if cached is not None and cached[0] > now:
            self._userinfo.move_to_end(cache_key)
            return cached[1]
        metadata = await self.metadata()
        if metadata.userinfo_endpoint is None:
            return {}
        payload = await self._get_json(metadata.userinfo_endpoint, headers={"Authorization": f"Bearer {token}"})
        self._userinfo[cache_key] = (min(expires_at, now + 300), payload)
        while len(self._userinfo) > _MAX_USERINFO_CACHE:
            self._userinfo.popitem(last=False)
        return payload

    # ---- admin dashboard (confidential client) --------------------------------------------

    def _admin_auth(self) -> tuple[str, str]:
        settings = self.settings
        if settings.admin_client_id is None or settings.admin_client_secret is None:
            raise OidcUnavailableError("Admin OIDC client is not configured")
        # RFC 6749 2.3.1: form-encode both parts before HTTP Basic.
        return quote(settings.admin_client_id, safe=""), quote(settings.admin_client_secret, safe="")

    async def admin_authorization_url(self, *, state: str, nonce: str, code_verifier: str) -> str:
        metadata = await self.metadata()
        query = urlencode(
            {
                "response_type": "code",
                "client_id": self.settings.admin_client_id,
                "redirect_uri": self.settings.admin_redirect_uri,
                "scope": " ".join(self.settings.scopes),
                "state": state,
                "nonce": nonce,
                "code_challenge": pkce_challenge(code_verifier),
                "code_challenge_method": "S256",
            }
        )
        separator = "&" if "?" in metadata.authorization_endpoint else "?"
        return f"{metadata.authorization_endpoint}{separator}{query}"

    async def _token_request(self, form: dict[str, str]) -> TokenSet:
        metadata = await self.metadata()
        try:
            response = await self._client.post(
                metadata.token_endpoint, data=form, auth=self._admin_auth(), headers={"Accept": "application/json"}
            )
        except httpx.HTTPError as exc:
            raise OidcUnavailableError("Identity provider is unreachable") from exc
        if response.status_code in {400, 401}:
            # invalid_grant and friends: the code or refresh token is no longer usable.
            raise OidcTokenError("refresh_rejected", "Token request rejected")
        if not response.is_success:
            raise OidcUnavailableError(f"Identity provider returned HTTP {response.status_code}")
        try:
            payload = response.json()
        except ValueError as exc:
            raise OidcUnavailableError("Identity provider returned invalid JSON") from exc
        access_token = payload.get("access_token") if isinstance(payload, dict) else None
        if not isinstance(access_token, str) or not access_token:
            raise OidcUnavailableError("Token response has no access token")
        refresh_token = payload.get("refresh_token")
        id_token = payload.get("id_token")
        expires_in = payload.get("expires_in")
        return TokenSet(
            access_token=access_token,
            refresh_token=refresh_token if isinstance(refresh_token, str) and refresh_token else None,
            id_token=id_token if isinstance(id_token, str) and id_token else None,
            expires_in=expires_in if isinstance(expires_in, int) else None,
        )

    async def admin_exchange_code(self, code: str, code_verifier: str) -> TokenSet:
        return await self._token_request(
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self.settings.admin_redirect_uri or "",
                "code_verifier": code_verifier,
            }
        )

    async def admin_refresh(self, refresh_token: str) -> TokenSet:
        return await self._token_request({"grant_type": "refresh_token", "refresh_token": refresh_token})


def get_oidc_client(request: Request) -> OidcClient:
    client = getattr(request.app.state, OIDC_CLIENT_STATE_KEY, None)
    if not isinstance(client, OidcClient):
        raise RuntimeError("OIDC client is not initialized")
    return client
