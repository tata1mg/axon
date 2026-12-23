"""Per-user record of generated LiteLLM dashboard invite links; no email or work queue."""

from tortoise import fields

from app.models.base import BaseModel


class LiteLLMDashboardInvitation(BaseModel):
    id = fields.BigIntField(primary_key=True, generated=True)
    axon_user_id = fields.BigIntField(unique=True)
    user_email = fields.CharField(max_length=320)
    # creating: a request is generating the first link; created: a link was generated;
    # failed: the automatic attempt failed and will run again on the next startup.
    status = fields.CharField(max_length=16, default="creating")
    litellm_user_id = fields.CharField(max_length=256, null=True)
    invitation_id = fields.CharField(max_length=256, null=True)
    invitation_created_at = fields.DatetimeField(null=True)
    invitation_expires_at = fields.DatetimeField(null=True)
    invitation_accepted_at = fields.DatetimeField(null=True)
    invitations_created = fields.IntField(default=0)
    last_error_code = fields.CharField(max_length=64, null=True)
    created_at = fields.DatetimeField(auto_now_add=True)
    updated_at = fields.DatetimeField(auto_now=True)

    class Meta:
        table = "litellm_dashboard_invitations"
