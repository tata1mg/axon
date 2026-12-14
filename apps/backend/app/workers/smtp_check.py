"""Manual SMTP verification: authenticate by default; --to sends a harmless test message."""

import argparse
import asyncio
import sys

from app.core.config import ConfigurationError, get_settings
from app.core.logging import configure_application_logging
from app.services.email import EmailDeliveryError, EmailService


async def run(recipients: list[str]) -> None:
    settings = get_settings()
    configure_application_logging(settings)
    service = EmailService(settings.smtp)
    if not recipients:
        await service.check_connection()
        sys.stdout.write("SMTP STARTTLS and authentication succeeded; no message sent.\n")
        return
    messages = [
        service.build_message(
            recipient,
            "Axon SMTP delivery check",
            "Your Axon SMTP delivery check succeeded.\n\nAxon Team\n",
            "<h1>Axon SMTP delivery check</h1><p>Your email service is configured correctly.</p><p>Axon Team</p>",
        )
        for recipient in dict.fromkeys(recipients)
    ]
    outcomes = await service.send_many(messages)
    failures = sum(outcome is not None for outcome in outcomes)
    sys.stdout.write(f"SMTP accepted: {len(outcomes) - failures}; failed: {failures}. Check recipients' inbox/spam.\n")
    if failures:
        raise SystemExit(1)


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify configured Gmail SMTP without invitation secrets")
    parser.add_argument("--to", nargs="+", default=[], help="Explicitly send diagnostic messages to these mailboxes")
    args = parser.parse_args()
    try:
        asyncio.run(run(args.to))
    except (ConfigurationError, EmailDeliveryError, ValueError):
        sys.stderr.write("SMTP check failed; verify configuration, App Password, network, and sanitized email logs.\n")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
