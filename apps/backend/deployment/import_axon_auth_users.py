"""One-time import of axon-auth users into Axon's own users table, keeping their numeric IDs.

Run this before switching AUTH.MODE to oidc, so each person's first OIDC sign-in links to the ID
their session backups, audit events, LiteLLM keys and telemetry already use.

1. Export from the axon-auth (deputydev-auth) database:

       psql "$AXON_AUTH_DATABASE_URL" -c "\\copy (SELECT id, email, name FROM users ORDER BY id) TO 'axon-auth-users.csv' CSV HEADER"

2. Apply the users migration (deployment/run_migrations.sh), then from apps/backend:

       uv run python -m deployment.import_axon_auth_users axon-auth-users.csv --dry-run
       uv run python -m deployment.import_axon_auth_users axon-auth-users.csv

Re-running is safe: rows whose ID or email already exist are skipped. The ID sequence is moved
past the highest imported ID so new users never collide with imported ones.
"""

import argparse
import asyncio
import csv
import re
import sys
from pathlib import Path

from tortoise import Tortoise
from tortoise.transactions import in_transaction

from app.core.config import get_settings

TABLE = '"META_HARNESS_users"'
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def read_users(path: Path) -> tuple[list[tuple[int, str, str | None]], list[str]]:
    """Valid (id, email, name) rows, one per email (lowest ID wins), plus warnings."""
    rows: dict[str, tuple[int, str, str | None]] = {}
    warnings: list[str] = []
    with path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None or not {"id", "email"} <= set(reader.fieldnames):
            raise SystemExit("CSV must have a header with at least id and email columns")
        for line, record in enumerate(reader, start=2):
            try:
                user_id = int(record["id"])
            except (TypeError, ValueError):
                warnings.append(f"line {line}: invalid id, skipped")
                continue
            email = (record.get("email") or "").strip().casefold()
            if user_id <= 0 or not _EMAIL.fullmatch(email) or len(email) > 320:
                warnings.append(f"line {line}: invalid id or email, skipped")
                continue
            name = (record.get("name") or "").strip()[:256] or None
            existing = rows.get(email)
            if existing is not None:
                keep = min(existing, (user_id, email, name))
                warnings.append(f"line {line}: duplicate email (IDs {existing[0]} and {user_id}); keeping {keep[0]}")
                rows[email] = keep
                continue
            rows[email] = (user_id, email, name)
    return sorted(rows.values()), warnings


async def import_users(path: Path, *, dry_run: bool) -> None:
    users, warnings = read_users(path)
    for warning in warnings:
        print(f"warning: {warning}", file=sys.stderr)  # noqa: T201 - operator CLI
    settings = get_settings()
    await Tortoise.init(config=settings.database.tortoise_config())
    try:
        inserted = 0
        async with in_transaction() as transaction:
            for user_id, email, name in users:
                # execute_query reports no rows for INSERT ... RETURNING; the dict variant returns them.
                result = await transaction.execute_query_dict(
                    f"INSERT INTO {TABLE} (id, email, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id",
                    [user_id, email, name],
                )
                inserted += len(result)
            # Keep generated IDs above every imported one.
            await transaction.execute_query(
                f"SELECT setval(pg_get_serial_sequence('{TABLE}', 'id'), GREATEST((SELECT max(id) FROM {TABLE}), 1))"
            )
            if dry_run:
                raise _DryRunError
    except _DryRunError:
        print(f"dry run: would import {inserted} of {len(users)} users (rolled back)")  # noqa: T201
        return
    finally:
        await Tortoise.close_connections()
    print(f"imported {inserted} of {len(users)} users; {len(users) - inserted} already present")  # noqa: T201


class _DryRunError(Exception):
    """Raised inside the transaction to roll a dry run back."""


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("csv", type=Path, help="CSV exported from axon-auth with id,email,name columns")
    parser.add_argument("--dry-run", action="store_true", help="validate and count without committing")
    args = parser.parse_args()
    asyncio.run(import_users(args.csv, dry_run=args.dry_run))


if __name__ == "__main__":
    main()
