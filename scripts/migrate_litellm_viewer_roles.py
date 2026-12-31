#!/usr/bin/env python3
"""Migrate LiteLLM internal users to viewers through the proxy management API."""

import argparse
import logging
import os
import sys
from getpass import getpass
from typing import Any

import httpx

_SOURCE_ROLE = "internal_user"
_TARGET_ROLE = "internal_user_viewer"
_PAGE_SIZE = 100
logger = logging.getLogger(__name__)


class MigrationError(Exception):
    """A sanitized error that excludes upstream response bodies and credentials."""


def _base_url(value: str) -> httpx.URL:
    try:
        url = httpx.URL(value)
    except httpx.InvalidURL as error:
        raise argparse.ArgumentTypeError("Invalid LiteLLM base URL") from error
    if url.host and not (url.userinfo or url.query or url.fragment):
        if url.scheme == "https" or (url.scheme == "http" and url.host in {"localhost", "127.0.0.1", "::1"}):
            return url
    raise argparse.ArgumentTypeError("Use an HTTPS base URL or loopback HTTP, without credentials, query, or fragment")


def _request(
    client: httpx.Client,
    method: str,
    path: str,
    *,
    params: dict[str, str] | None = None,
    payload: dict[str, str] | None = None,
) -> dict[str, Any]:
    try:
        response = client.request(method, path, params=params, json=payload)
        response.raise_for_status()
    except httpx.HTTPStatusError as error:
        raise MigrationError(f"{method} {path} returned HTTP {error.response.status_code}") from error
    except httpx.RequestError as error:
        raise MigrationError(f"{method} {path} failed ({type(error).__name__})") from error
    try:
        data = response.json()
    except ValueError as error:
        raise MigrationError(f"{method} {path} returned invalid JSON") from error
    if not isinstance(data, dict):
        raise MigrationError(f"{method} {path} did not return a JSON object")
    return data


def _user_identity(record: object) -> tuple[str, str | None]:
    if not isinstance(record, dict):
        raise MigrationError("LiteLLM returned an invalid user record")
    user_id = record.get("user_id")
    role = record.get("user_role")
    if not isinstance(user_id, str) or not user_id.strip() or (role is not None and not isinstance(role, str)):
        raise MigrationError("LiteLLM returned a user with an invalid ID or role")
    return user_id, role


def _list_roles(client: httpx.Client) -> dict[str, str | None]:
    """Scan a stable, unfiltered user list in full before making any writes."""
    roles: dict[str, str | None] = {}
    pagination: tuple[int, int] | None = None
    page = 1
    while True:
        data = _request(
            client,
            "GET",
            "/user/list",
            params={"page": str(page), "page_size": str(_PAGE_SIZE), "sort_by": "user_id", "sort_order": "asc"},
        )
        users = data.get("users")
        total = data.get("total")
        total_pages = data.get("total_pages")
        if (
            not isinstance(users, list)
            or len(users) > _PAGE_SIZE
            or type(total) is not int
            or total < 0
            or type(total_pages) is not int
            or total_pages < 0
            or type(data.get("page")) is not int
            or data["page"] != page
        ):
            raise MigrationError(f"LiteLLM returned invalid pagination on page {page}")
        if pagination is None:
            pagination = (total, total_pages)
        elif pagination != (total, total_pages):
            raise MigrationError("The LiteLLM user list changed during the scan; rerun the migration")
        for user in users:
            user_id, role = _user_identity(user)
            if user_id in roles:
                raise MigrationError("LiteLLM returned a duplicate user ID; rerun the migration")
            roles[user_id] = role
        if page >= total_pages:
            if len(roles) != total:
                raise MigrationError("LiteLLM did not return every user; rerun the migration")
            return roles
        if not users:
            raise MigrationError(f"LiteLLM returned an empty user page before the scan completed (page {page})")
        page += 1


def _current_role(client: httpx.Client, user_id: str) -> str | None:
    data = _request(client, "GET", "/user/info", params={"user_id": user_id})
    resolved_id, role = _user_identity(data.get("user_info", data))
    if resolved_id != user_id:
        raise MigrationError("LiteLLM returned the wrong user for a role check")
    return role


def _migrate(client: httpx.Client, *, apply: bool) -> None:
    roles = _list_roles(client)
    # Allowlist the source role rather than trying to enumerate every admin role.
    candidates = [user_id for user_id, role in roles.items() if role == _SOURCE_ROLE]
    logger.info(
        "Scanned %d users: %d eligible, %d untouched.", len(roles), len(candidates), len(roles) - len(candidates)
    )
    if not apply:
        for user_id in candidates:
            logger.info("Would change %r: %s -> %s", user_id, _SOURCE_ROLE, _TARGET_ROLE)
        logger.info("Dry run: no changes made. Pass --apply to write changes.")
        return

    logger.warning("Avoid concurrent role edits: LiteLLM cannot make the role check and update atomic.")
    updated = 0
    for user_id in candidates:
        if _current_role(client, user_id) != _SOURCE_ROLE:
            logger.warning("Skipped %r: no longer an %s account.", user_id, _SOURCE_ROLE)
            continue
        _request(client, "POST", "/user/update", payload={"user_id": user_id, "user_role": _TARGET_ROLE})
        if _current_role(client, user_id) != _TARGET_ROLE:
            raise MigrationError(f"Could not verify the role update for {user_id!r}")
        updated += 1
        logger.info("Updated %r: %s -> %s", user_id, _SOURCE_ROLE, _TARGET_ROLE)
    logger.info("Updated %d users; skipped %d whose role changed after the scan.", updated, len(candidates) - updated)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, type=_base_url, help="LiteLLM proxy URL, not the Axon backend URL")
    parser.add_argument("--apply", action="store_true", help="Apply updates. The default is a read-only preview.")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    try:
        master_key = os.environ.get("LITELLM_MASTER_KEY", "").strip()
        if not master_key and sys.stdin.isatty() and sys.stderr.isatty():
            master_key = getpass("LiteLLM master key: ").strip()
        if not master_key or not master_key.isascii() or not master_key.isprintable() or " " in master_key:
            parser.error("Provide a valid LiteLLM master key via LITELLM_MASTER_KEY or the interactive prompt")
        with httpx.Client(
            base_url=args.base_url,
            headers={"Authorization": f"Bearer {master_key}"},
            timeout=15.0,
            follow_redirects=False,
        ) as client:
            _migrate(client, apply=args.apply)
    except MigrationError as error:
        logger.error("Migration stopped: %s", error)
        if args.apply:
            logger.error("Earlier updates may have applied. Run a fresh dry run to check what remains.")
        return 1
    except EOFError:
        parser.error("No LiteLLM master key provided; set LITELLM_MASTER_KEY for non-interactive use")
    except KeyboardInterrupt:
        logger.warning("Interrupted. If applying, run a fresh dry run to check what remains.")
        return 130
    return 0


if __name__ == "__main__":
    raise SystemExit(main())