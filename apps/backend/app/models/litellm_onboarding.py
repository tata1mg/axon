"""One invitation email receipt per verified Axon user; no background work queue."""

from tortoise import fields

from app.models.base import BaseModel


class LiteLLMUserOnboarding(BaseModel):
    id = fields.BigIntField(primary_key=True, generated=True)
    axon_user_id = fields.BigIntField(unique=True)
    user_email = fields.CharField(max_length=320)
    user_name = fields.CharField(max_length=256, null=True)
    litellm_user_id = fields.CharField(max_length=256, null=True)
    invitation_id = fields.CharField(max_length=256, null=True)
    invitation_status = fields.CharField(max_length=16, null=True)
    invitation_expires_at = fields.DatetimeField(null=True)
    status = fields.CharField(max_length=16, default="pending")
    email_sent_at = fields.DatetimeField(null=True)
    last_error_code = fields.CharField(max_length=64, null=True)
    created_at = fields.DatetimeField(auto_now_add=True)
    updated_at = fields.DatetimeField(auto_now=True)

    class Meta:
        table = "litellm_invitation_emails"
