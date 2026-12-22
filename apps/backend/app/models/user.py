"""Axon user directory for OIDC sign-in. See the matching dbmate migration."""

from tortoise import fields

from app.models.base import BaseModel


class AxonUser(BaseModel):
    """One person. ``id`` is the stable numeric user ID; the provider identity links to it."""

    id = fields.BigIntField(primary_key=True, generated=True)
    email = fields.CharField(max_length=320, unique=True)
    name = fields.CharField(max_length=256, null=True)
    oidc_issuer = fields.CharField(max_length=512, null=True)
    oidc_subject = fields.CharField(max_length=255, null=True)
    created_at = fields.DatetimeField(auto_now_add=True)
    updated_at = fields.DatetimeField(auto_now=True)
    last_login_at = fields.DatetimeField(null=True)

    class Meta:
        table = "users"
