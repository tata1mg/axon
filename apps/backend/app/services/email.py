"""Async facade over authenticated TLS SMTP, with sanitized delivery errors.

Retry scheduling belongs to the caller's durable queue, not an in-memory loop.
Never enable smtplib debug output: it exposes authentication and message bodies.
"""

import asyncio
import logging
import smtplib
import ssl
from collections.abc import Iterable
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

from app.core.smtp import SMTPSettings, validate_email_address

logger = logging.getLogger(__name__)


class EmailDeliveryError(Exception):
    sentry_raise = False

    def __init__(
        self, code: str, *, retryable: bool = False, ambiguous: bool = False, retry_after_seconds: int = 0
    ) -> None:
        super().__init__(code)
        self.code = code
        self.retryable = retryable
        self.ambiguous = ambiguous
        self.retry_after_seconds = retry_after_seconds


def _response_error(code: int, response: bytes) -> EmailDeliveryError:
    # Gmail can use a permanent SMTP code for a temporary daily quota. Inspect
    # only for classification; never copy server response text into errors/logs.
    quota = any(marker in response.lower() for marker in (b"5.4.5", b"daily", b"quota", b"sending limit"))
    if quota:
        return EmailDeliveryError("smtp_sending_limit", retryable=True, retry_after_seconds=3600)
    if 400 <= code < 500:
        return EmailDeliveryError("smtp_temporarily_unavailable", retryable=True)
    if code in {534, 535, 538}:
        return EmailDeliveryError("smtp_authentication_failed")
    return EmailDeliveryError("smtp_message_rejected")


def _delivery_error(error: Exception, transmitting: bool) -> EmailDeliveryError:
    if isinstance(error, smtplib.SMTPRecipientsRefused):
        failures = [_response_error(code, response) for code, response in error.recipients.values()]
        return next(
            (failure for failure in failures if failure.retryable), EmailDeliveryError("smtp_recipient_rejected")
        )
    if isinstance(error, smtplib.SMTPResponseException):
        return _response_error(error.smtp_code, error.smtp_error)
    if isinstance(error, ssl.SSLCertVerificationError):
        return EmailDeliveryError("smtp_tls_verification_failed")
    # SMTPException inherits OSError: do not mistake unsupported TLS/auth for
    # a transient network problem. Disconnections are the network exception.
    if isinstance(error, smtplib.SMTPServerDisconnected) or (
        isinstance(error, OSError) and not isinstance(error, smtplib.SMTPException)
    ):
        return EmailDeliveryError(
            "smtp_delivery_uncertain" if transmitting else "smtp_connection_failed",
            retryable=not transmitting,
            ambiguous=transmitting,
        )
    return EmailDeliveryError("smtp_protocol_error", ambiguous=transmitting)


def _recipient(message: EmailMessage) -> str:
    recipients = message.get_all("To", [])
    if len(recipients) != 1 or message.get_all("Cc") or message.get_all("Bcc"):
        raise EmailDeliveryError("smtp_invalid_recipient")
    return validate_email_address(str(recipients[0]))


def _close(connection: smtplib.SMTP) -> None:
    # A failed QUIT after DATA acknowledgement must not trigger a duplicate.
    try:
        connection.quit()
    except (OSError, smtplib.SMTPException):
        pass
    finally:
        try:
            connection.close()
        except (OSError, smtplib.SMTPException):
            pass


class EmailService:
    def __init__(self, settings: SMTPSettings) -> None:
        self.settings = settings

    def build_message(
        self, recipient: str, subject: str, text: str, html: str, *, message_id: str | None = None
    ) -> EmailMessage:
        recipient = validate_email_address(recipient)
        message = EmailMessage()
        message["From"] = Address(self.settings.from_name, addr_spec=self.settings.from_email)
        message["To"] = recipient
        message["Subject"] = subject
        message["Date"] = formatdate(localtime=False, usegmt=True)
        message["Message-ID"] = message_id or make_msgid(domain=self.settings.from_email.rsplit("@", 1)[-1])
        message.set_content(text)
        message.add_alternative(html, subtype="html")
        return message

    def _deliver(self, message: EmailMessage | None) -> None:
        if not self.settings.enabled:
            raise EmailDeliveryError("smtp_disabled")
        connection: smtplib.SMTP | None = None
        transmitting = False
        try:
            context = ssl.create_default_context()
            # Port 465 uses implicit TLS; every other port must support STARTTLS.
            if self.settings.port == 465:
                connection = smtplib.SMTP_SSL(
                    self.settings.host, self.settings.port, timeout=self.settings.timeout_seconds, context=context
                )
            else:
                connection = smtplib.SMTP(self.settings.host, self.settings.port, timeout=self.settings.timeout_seconds)
                connection.ehlo()
                # No cleartext authentication or fallback if STARTTLS is unavailable.
                connection.starttls(context=context)
            connection.ehlo()
            connection.login(self.settings.user, self.settings.app_password)
            if message is not None:
                # One private recipient per message; bulk callers send separate messages.
                recipient = _recipient(message)
                transmitting = True
                refused = connection.send_message(message, from_addr=self.settings.from_email, to_addrs=[recipient])
                transmitting = False
                if refused:
                    code, response = next(iter(refused.values()))
                    raise _response_error(code, response)
        except EmailDeliveryError:
            raise
        except (OSError, ValueError) as exc:
            raise _delivery_error(exc, transmitting) from None
        finally:
            if connection is not None:
                _close(connection)

    async def check_connection(self) -> None:
        """Verify TLS and authentication without transmitting an email."""
        await asyncio.to_thread(self._deliver, None)

    async def send(self, message: EmailMessage) -> None:
        try:
            await asyncio.to_thread(self._deliver, message)
        except EmailDeliveryError as exc:
            logger.warning("email.failed reason=%s", exc.code)
            raise
        logger.info("email.accepted")

    async def send_many(self, messages: Iterable[EmailMessage]) -> list[EmailDeliveryError | None]:
        """Send private, individual messages; return per-message outcomes without exposing recipients."""
        results: list[EmailDeliveryError | None] = []
        suspended: EmailDeliveryError | None = None
        for message in messages:
            if suspended is not None:
                results.append(suspended)
                continue
            try:
                await self.send(message)
                results.append(None)
            except EmailDeliveryError as exc:
                results.append(exc)
                # Do not repeatedly authenticate or consume quota after a known
                # account-wide failure. The caller can durably reschedule each result.
                if exc.code in {"smtp_authentication_failed", "smtp_sending_limit", "smtp_disabled"}:
                    suspended = exc
        return results
