"""Invitation email content, built only from the existing trusted onboarding view."""

import hashlib
from datetime import UTC
from email.message import EmailMessage
from html import escape

from app.clients.auth_service import AuthenticatedUser
from app.clients.litellm.invitations import LiteLLMInvitation
from app.core.config import LiteLLMOnboardingSettings
from app.models.litellm_onboarding import LiteLLMUserOnboarding
from app.services.email import EmailService
from app.services.litellm_onboarding import public_view


def invitation_message(
    service: EmailService,
    settings: LiteLLMOnboardingSettings,
    row: LiteLLMUserOnboarding,
    user: AuthenticatedUser,
    invitation: LiteLLMInvitation,
) -> EmailMessage:
    view = public_view(settings, row, user, invitation)
    if view.status != "pending" or not view.invitation_url or not view.invitation_expires_at:
        raise ValueError("A synchronized, unaccepted, unexpired invitation is required")
    expires = view.invitation_expires_at.astimezone(UTC).strftime("%d %B %Y at %H:%M UTC")
    greeting = f"Hello {user.user_name[:256]}," if user.user_name else "Hello,"
    text = (
        f"{greeting}\n\n"
        "You're invited to the Axon / LiteLLM dashboard, where you can view your usage and keys.\n\n"
        "Set your password securely using your personal setup link:\n"
        f"{view.invitation_url}\n\n"
        f"This invitation expires on {expires}. Do not share this personal link.\n\n"
        f"After setting your password, sign in to the dashboard:\n{view.dashboard_url}\n\n"
        "If you weren't expecting this invitation, you can ignore this email or contact your Axon administrator.\n\n"
        "Best regards,\nAxon Team\n"
    )
    html = f"""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;background:#f3f5f8;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
<table role="presentation" style="width:100%;border-collapse:collapse"><tr><td style="padding:32px 16px">
<table role="presentation" style="max-width:600px;width:100%;margin:auto;background:#fff;border-radius:12px">
<tr><td style="padding:36px">
<p style="font-size:14px;font-weight:bold;letter-spacing:2px;color:#4f46e5">AXON</p>
<h1 style="font-size:26px;line-height:1.3">Your LiteLLM dashboard is ready</h1>
<p>{escape(greeting)}</p>
<p>You're invited to the <strong>Axon / LiteLLM dashboard</strong>, where you can view your usage and keys.</p>
<p>Use your personal, secure invitation to set your password and activate dashboard access.</p>
<p style="margin:28px 0"><a href="{escape(view.invitation_url, quote=True)}"
style="background:#4f46e5;color:#fff;text-decoration:none;padding:14px 24px;border-radius:6px;display:inline-block">
Set your password</a></p>
<p style="font-size:14px"><strong>Invitation expires:</strong> {escape(expires)}.<br>
This link is personal. Please do not forward or share it.</p>
<p style="font-size:14px">If the button doesn't work, copy this link into your browser:<br>
<a href="{escape(view.invitation_url, quote=True)}" style="overflow-wrap:anywhere">{escape(view.invitation_url)}</a></p>
<p>Already set your password? <a href="{escape(view.dashboard_url or "", quote=True)}">Sign in to your dashboard</a>.</p>
<p style="font-size:13px;color:#6b7280">If you weren't expecting this invitation, ignore this email or contact
 your Axon administrator.</p>
<p style="margin-top:28px">Best regards,<br><strong>Axon Team</strong></p>
</td></tr></table></td></tr></table>
</body></html>"""
    # Stable per invitation/recipient, without embedding the invitation secret in headers.
    digest = hashlib.sha256(f"{row.invitation_id}\0{row.user_email}".encode()).hexdigest()
    domain = service.settings.from_email.rsplit("@", 1)[-1]
    return service.build_message(
        row.user_email,
        "You're invited to your Axon / LiteLLM dashboard",
        text,
        html,
        message_id=f"<axon-onboarding-{digest}@{domain}>",
    )
