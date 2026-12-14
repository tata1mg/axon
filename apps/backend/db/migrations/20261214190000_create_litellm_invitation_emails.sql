-- migrate:up
-- A receipt and an in-flight duplicate guard, not a queue or a retry scheduler.
CREATE TABLE "META_HARNESS_litellm_invitation_emails" (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    axon_user_id BIGINT NOT NULL UNIQUE CHECK (axon_user_id > 0),
    user_email VARCHAR(320) NOT NULL CHECK (length(btrim(user_email)) > 0),
    user_name VARCHAR(256),
    litellm_user_id VARCHAR(256),
    invitation_id VARCHAR(256),
    invitation_status VARCHAR(16),
    invitation_expires_at TIMESTAMPTZ,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    email_sent_at TIMESTAMPTZ,
    last_error_code VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "META_HARNESS_invitation_email_status" CHECK (
        status IN ('pending', 'sending', 'sent', 'failed', 'ambiguous')
    ),
    CONSTRAINT "META_HARNESS_invitation_email_receipt" CHECK (
        (status = 'sent') = (email_sent_at IS NOT NULL)
    ),
    CONSTRAINT "META_HARNESS_invitation_email_binding" CHECK (
        invitation_status IS NULL OR (
            invitation_status IN ('pending', 'accepted', 'expired')
            AND invitation_id IS NOT NULL AND length(invitation_id) > 0
            AND litellm_user_id IS NOT NULL AND length(litellm_user_id) > 0
            AND invitation_expires_at IS NOT NULL
        )
    )
);

-- migrate:down
DROP TABLE "META_HARNESS_litellm_invitation_emails";