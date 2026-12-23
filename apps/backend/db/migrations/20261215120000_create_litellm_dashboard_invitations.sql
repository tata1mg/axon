-- migrate:up
-- One row per Axon user recording that a LiteLLM dashboard invite link was generated.
-- 'created' means the automatic startup invite is done; users can still generate new links.
CREATE TABLE "META_HARNESS_litellm_dashboard_invitations" (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    axon_user_id BIGINT NOT NULL UNIQUE CHECK (axon_user_id > 0),
    user_email VARCHAR(320) NOT NULL CHECK (length(btrim(user_email)) > 0),
    status VARCHAR(16) NOT NULL DEFAULT 'creating',
    litellm_user_id VARCHAR(256),
    invitation_id VARCHAR(256),
    invitation_created_at TIMESTAMPTZ,
    invitation_expires_at TIMESTAMPTZ,
    -- Set once LiteLLM reports an invitation accepted; never re-checked afterwards.
    invitation_accepted_at TIMESTAMPTZ,
    invitations_created INTEGER NOT NULL DEFAULT 0 CHECK (invitations_created >= 0),
    last_error_code VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "META_HARNESS_dashboard_invitation_status" CHECK (
        status IN ('creating', 'created', 'failed')
    ),
    CONSTRAINT "META_HARNESS_dashboard_invitation_created" CHECK (
        status <> 'created' OR (
            invitation_id IS NOT NULL
            AND invitation_created_at IS NOT NULL
            AND invitation_expires_at IS NOT NULL
            AND invitations_created > 0
        )
    ),
    CONSTRAINT "META_HARNESS_dashboard_invitation_accepted" CHECK (
        invitation_accepted_at IS NULL OR status = 'created'
    ),
    CONSTRAINT "META_HARNESS_dashboard_invitation_binding" CHECK (
        invitation_id IS NULL OR (
            length(invitation_id) > 0
            AND litellm_user_id IS NOT NULL AND length(litellm_user_id) > 0
        )
    )
);

-- migrate:down
DROP TABLE "META_HARNESS_litellm_dashboard_invitations";
