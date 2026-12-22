# Sign in with an OpenID Connect provider

Axon can authenticate with any standards-compliant OpenID Connect (OIDC) provider —
Keycloak, Dex, Authentik, Zitadel, Okta, Microsoft Entra ID — instead of the private
axon-auth (deputydev-auth) service. `AUTH.MODE` in the backend's `config.json` selects
which one is used; `axon_auth` stays the default, so nothing changes until you switch.

## How it works

| Piece | axon-auth mode | OIDC mode |
|---|---|---|
| CLI sign-in | backend pairing ID, polled | `axon auth login`: browser with PKCE and a `127.0.0.1` redirect; `--device` prints a code for SSH/headless machines |
| Credential the CLI stores | encrypted axon-auth blob (`extension_auth_token`) | provider tokens (`axon_oidc_session`) in the same shared file, mode `0600` |
| Every API request | backend calls axon-auth | backend verifies the access token's signature locally against the provider's published keys (cached); no network call |
| Refresh | backend refreshes, returns `x-session-refresh-token` | CLI refreshes directly with the provider, under the shared file lock, shortly before expiry |
| Who the user is | axon-auth's numeric `user_id` | Axon's own `META_HARNESS_users` table maps the provider identity (`iss` + `sub`) to the same numeric `user_id` |
| Admin console | axon-auth pairing in a new tab | Authorization Code + PKCE as a confidential client; the session cookie holds the provider's tokens, refreshed by the backend |

The numeric `user_id` is used everywhere: session backup ownership, admin audit events,
LiteLLM key derivation and `axon_user_id` metadata, `x-litellm-end-user-id` spend
attribution, and telemetry. Keeping it stable is what makes the migration invisible.

### How sign-ins map to users

On each sign-in (the result is cached for a minute):

1. A row already linked to this provider identity (`oidc_issuer`, `oidc_subject`) is the user.
   A changed name or verified email is updated in place.
2. Otherwise, a row with the same **verified** email that is not linked yet (for example
   an imported axon-auth user) is linked, and keeps its ID. So is a row linked to a
   *different* issuer, which happens when the deployment moves to a new provider.
3. Otherwise a new user is created with the next ID.

If the email is already linked to a different subject of the **same** issuer, sign-in is
refused with `identity_conflict` (HTTP 403). The provider is saying this is a different person.
Resolve it in the database (clear that row's `oidc_issuer`/`oidc_subject`) after review.

## Backend configuration

```json
"AUTH": {
  "MODE": "oidc",
  "OIDC": {
    "ISSUER": "https://idp.example.com/realms/axon",
    "CLI_CLIENT_ID": "axon-cli",
    "ADMIN_CLIENT_ID": "axon-admin",
    "ADMIN_CLIENT_SECRET": "…",
    "ADMIN_REDIRECT_URI": "https://axon.example.com/api/v1/admin/oidc/callback",
    "AUDIENCES": ["axon-cli", "axon-admin"],
    "SCOPES": ["openid", "email", "profile", "offline_access"],
    "ALLOWED_EMAIL_DOMAINS": ["example.com"],
    "REQUIRE_EMAIL_VERIFIED": true
  }
}
```

- `ISSUER` must match the provider's discovery document exactly, and must be HTTPS (loopback HTTP is allowed for local development).
- `AUDIENCES` (default: both client IDs) must contain one of the access token's `aud` values.
- The three `ADMIN_*` keys are needed only for the admin console; set all of them or none.
  `ADMIN_REDIRECT_URI` is the browser-visible URL, including any `PUBLIC_BASE_PATH`.
- Only asymmetric signatures (RS*, PS*, ES*) are accepted.
- When an access token carries no `email`/`email_verified`, the backend reads them from the
  provider's userinfo endpoint (cached until the token expires).
- `GET /api/v1/auth/config` publishes the issuer, CLI client ID and scopes (never secrets) so the
  CLI knows how to sign in. A backend without that route is treated as axon-auth by the CLI.

### Provider setup

Create two clients:

- **`axon-cli`**: public client (no secret), Authorization Code with PKCE (S256), the
  Device Authorization grant, and refresh tokens. Allow loopback redirects
  `http://127.0.0.1:<any port>/callback` (RFC 8252).
- **`axon-admin`**: confidential client, Authorization Code with PKCE, refresh tokens,
  redirect URI = `ADMIN_REDIRECT_URI`.

Provider notes (not exercised in this repository's tests; check against your version):

- **Keycloak**: access tokens default to `aud: account`. Add an *Audience* mapper so they
  include `axon-cli`/`axon-admin`. Enable "OAuth 2.0 Device Authorization Grant" on `axon-cli`.
  The email claims are in access tokens by default.
- **Dex**: a `public: true` client with no `redirectURIs` accepts any loopback redirect.
  Request `offline_access` to get refresh tokens. Static passwords are fine for local development.
- **Google directly**: Google's access tokens are opaque, not JWTs, so put Dex or Keycloak in front of Google Workspace.

## Migrating from axon-auth

Run the import **before** switching modes. A user who signs in before being imported gets
a new ID, and LiteLLM identity sync fails closed for them: their email is already bound to
their old `axon_user_id`, so requests are refused with "belongs to a different auth user".

1. Apply the migration (adds `META_HARNESS_users`): `./deployment/run_migrations.sh`.
2. Export users from the axon-auth database:
   ```sh
   psql "$AXON_AUTH_DATABASE_URL" -c "\copy (SELECT id, email, name FROM users ORDER BY id) TO 'axon-auth-users.csv' CSV HEADER"
   ```
3. Import, keeping IDs (safe to re-run; duplicate or invalid rows are reported and skipped):
   ```sh
   cd apps/backend
   uv run python -m deployment.import_axon_auth_users axon-auth-users.csv --dry-run
   uv run python -m deployment.import_axon_auth_users axon-auth-users.csv
   ```
4. Set `AUTH.MODE` to `oidc`, configure `AUTH.OIDC`, and restart the backend.
5. Users run `axon auth login` once with a CLI that includes OIDC support. An older CLI gets
   `503 Browser login is not configured` and must be upgraded. The first sign-in links
   their imported row, keeping their session backups, audit history, LiteLLM keys and spend.
6. Admins sign in to the console again. Membership still comes from `ADMIN_DASHBOARD.MEMBERS`.

To roll back, set `AUTH.MODE` back to `axon_auth`. The users table stays and is ignored.
A new axon-auth login replaces the saved OIDC tokens on each machine.

## Known limits of this first version

- `axon auth logout` removes local tokens but does not revoke them at the provider.
- One issuer at a time. Moving providers relinks users by verified email on their next sign-in.
- The user cache is per process (one minute), and the signing-key cache follows `JWKS_CACHE_SECONDS`. Revocation therefore takes effect when the access token expires, so keep provider access-token lifetimes short (5–15 minutes).
- `email_unverified`, `email_domain_not_allowed` and `identity_conflict` are new auth reason codes. Older CLIs show them as a generic rejection.
