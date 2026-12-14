"""Mock SMTP for MIME transport, privacy, non-blocking execution, and safe retry classification."""

import asyncio
import smtplib
import ssl
import threading
from dataclasses import replace
from email.message import EmailMessage
from unittest.mock import MagicMock

import pytest

from app.services.email import EmailDeliveryError, EmailService
from tests.test_smtp_config import smtp_service


@pytest.fixture
def smtp(monkeypatch: pytest.MonkeyPatch) -> MagicMock:
    connection = MagicMock()
    connection.send_message.return_value = {}
    constructor = MagicMock(return_value=connection)
    monkeypatch.setattr("app.services.email.smtplib.SMTP", constructor)
    connection.constructor = constructor
    return connection


def message(service: EmailService, recipient: str = "user@example.com") -> EmailMessage:
    return service.build_message(recipient, "Axon test", "private body", "<p>private body</p>")


def test_starttls_is_verified_and_precedes_authentication(smtp: MagicMock) -> None:
    service = smtp_service()
    email = message(service)
    asyncio.run(service.send(email))
    smtp.constructor.assert_called_once_with("smtp.gmail.com", 587, timeout=15)
    assert [call[0] for call in smtp.method_calls if call[0] != "constructor"] == [
        "ehlo",
        "starttls",
        "ehlo",
        "login",
        "send_message",
        "quit",
        "close",
    ]
    context = smtp.starttls.call_args.kwargs["context"]
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert context.check_hostname is True
    smtp.login.assert_called_once_with("sender@gmail.com", "abcdefghijklmnop")
    smtp.send_message.assert_called_once_with(email, from_addr="sender@gmail.com", to_addrs=["user@example.com"])
    smtp.set_debuglevel.assert_not_called()


def test_connection_check_does_not_send(smtp: MagicMock) -> None:
    asyncio.run(smtp_service().check_connection())
    smtp.login.assert_called_once()
    smtp.send_message.assert_not_called()


def test_disabled_service_opens_no_connection(smtp: MagicMock) -> None:
    service = EmailService(replace(smtp_service().settings, enabled=False))
    with pytest.raises(EmailDeliveryError, match="smtp_disabled"):
        asyncio.run(service.send(message(service)))
    smtp.constructor.assert_not_called()


@pytest.mark.parametrize(
    "method,error,code,retryable,ambiguous",
    [
        ("login", smtplib.SMTPAuthenticationError(535, b"secret-password"), "smtp_authentication_failed", False, False),
        ("login", smtplib.SMTPAuthenticationError(454, b"temporary"), "smtp_temporarily_unavailable", True, False),
        ("starttls", smtplib.SMTPNotSupportedError("secret"), "smtp_protocol_error", False, False),
        ("starttls", ssl.SSLCertVerificationError("secret"), "smtp_tls_verification_failed", False, False),
        ("login", TimeoutError("secret"), "smtp_connection_failed", True, False),
        ("send_message", smtplib.SMTPDataError(451, b"secret"), "smtp_temporarily_unavailable", True, False),
        (
            "send_message",
            smtplib.SMTPDataError(550, b"5.4.5 Daily sending quota exceeded secret"),
            "smtp_sending_limit",
            True,
            False,
        ),
        (
            "send_message",
            smtplib.SMTPDataError(552, b"message too large secret"),
            "smtp_message_rejected",
            False,
            False,
        ),
        ("send_message", smtplib.SMTPServerDisconnected("secret"), "smtp_delivery_uncertain", False, True),
        ("send_message", TimeoutError("https://example/onboarding?id=secret"), "smtp_delivery_uncertain", False, True),
        (
            "send_message",
            smtplib.SMTPRecipientsRefused({"secret@example.com": (450, b"secret")}),
            "smtp_temporarily_unavailable",
            True,
            False,
        ),
        (
            "send_message",
            smtplib.SMTPRecipientsRefused({"secret@example.com": (550, b"secret")}),
            "smtp_recipient_rejected",
            False,
            False,
        ),
    ],
)
def test_failures_are_classified_and_sanitized(
    smtp: MagicMock,
    method: str,
    error: Exception,
    code: str,
    retryable: bool,
    ambiguous: bool,
    caplog: pytest.LogCaptureFixture,
) -> None:
    getattr(smtp, method).side_effect = error
    service = smtp_service()
    with pytest.raises(EmailDeliveryError) as caught:
        asyncio.run(service.send(message(service)))
    assert caught.value.code == code
    assert caught.value.retryable is retryable
    assert caught.value.ambiguous is ambiguous
    if code == "smtp_sending_limit":
        assert caught.value.retry_after_seconds >= 3600
    assert "secret" not in caplog.text
    assert "secret" not in str(caught.value)
    assert "private body" not in caplog.text
    smtp.close.assert_called_once()
    if method in {"starttls", "login"}:
        smtp.send_message.assert_not_called()


def test_network_failure_before_connection_is_retryable(smtp: MagicMock) -> None:
    smtp.constructor.side_effect = OSError("private connection details")
    service = smtp_service()
    with pytest.raises(EmailDeliveryError) as caught:
        asyncio.run(service.send(message(service)))
    assert caught.value.retryable is True
    assert caught.value.ambiguous is False


def test_failed_quit_does_not_reclassify_success(smtp: MagicMock) -> None:
    smtp.quit.side_effect = smtplib.SMTPServerDisconnected("already accepted")
    service = smtp_service()
    asyncio.run(service.send(message(service)))
    smtp.send_message.assert_called_once()
    smtp.close.assert_called_once()


def test_refused_return_value_is_not_reported_as_success(smtp: MagicMock) -> None:
    smtp.send_message.return_value = {"user@example.com": (451, b"temporary")}
    service = smtp_service()
    with pytest.raises(EmailDeliveryError) as caught:
        asyncio.run(service.send(message(service)))
    assert caught.value.retryable is True


def test_multiple_users_receive_private_messages_and_independent_outcomes(smtp: MagicMock) -> None:
    service = smtp_service()
    smtp.send_message.side_effect = [smtplib.SMTPDataError(451, b"temporary"), {}]
    messages = [message(service, "one@example.com"), message(service, "two@example.com")]
    results = asyncio.run(service.send_many(messages))
    assert results[0].retryable is True
    assert results[1] is None
    assert "two@example.com" not in str(messages[0])
    assert "one@example.com" not in str(messages[1])


def test_smtp_runs_off_event_loop(smtp: MagicMock) -> None:
    caller = threading.get_ident()
    smtp_threads = []
    smtp.login.side_effect = lambda *args: smtp_threads.append(threading.get_ident())
    service = smtp_service()
    asyncio.run(service.send(message(service)))
    assert smtp_threads and smtp_threads[0] != caller


@pytest.mark.parametrize(
    "failure",
    [
        smtplib.SMTPAuthenticationError(535, b"invalid password"),
        smtplib.SMTPDataError(550, b"5.4.5 Daily sending quota exceeded"),
    ],
)
def test_batch_stops_after_account_wide_failure(smtp: MagicMock, failure: Exception) -> None:
    service = smtp_service()
    smtp.login.side_effect = failure
    results = asyncio.run(service.send_many([message(service), message(service, "other@example.com")]))
    assert len(results) == 2
    assert results[0] is results[1]
    smtp.constructor.assert_called_once()
