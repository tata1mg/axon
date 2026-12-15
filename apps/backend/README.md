# Axon Backend

The centralized management API for Axon CLI installations. It also serves the `apps/frontend` console as static files from the same origin.

## Prerequisites

- Python 3.14
- [uv](https://docs.astral.sh/uv/)

## Setup

```bash
cd apps/backend
cp config_template.json config.json # already created locally; repeat when resetting it
make install
```

`config.json` is local and git-ignored. Keep `config_template.json` updated whenever the configuration shape changes.

The backend loads `config.json` from this directory and validates it before serving requests. The Vortex audit in [`VORTEX_REFERENCE.md`](VORTEX_REFERENCE.md) describes the former stack and is not current implementation guidance.

## Terminal execution policy

`TERMINAL_PERMISSIONS.YOLO_MODE` grants eligibility for the CLI's user-level `/yolo`
toggle. It does not itself enable autonomous execution: users must explicitly save their
local preference with `/yolo`. That preference is shared by existing and future sessions
using the same user configuration directory and survives restarts. Without saved consent,
sessions default to Standard. Set the policy to `false` to prohibit YOLO for all users,
regardless of saved preferences; missing policy also prohibits it.
`REQUIRE_APPROVAL_COMMANDS` applies only in Standard, while `BLOCKED_COMMANDS` is a
best-effort literal-prefix list in both modes, not OS isolation. YOLO allows wrappers and
complex syntax even when the blocklist cannot verify their contents.

The supported settings are `YOLO_MODE`, `REQUIRE_APPROVAL_COMMANDS`, `BLOCKED_COMMANDS`,
and `APPROVAL_TIMEOUT_SECONDS`; see `config_template.json`. Remove the obsolete
`ALLOW_YOLO_MODE` and `AUTO_APPROVE_COMMANDS` keys from private deployment configuration
before upgrading. Unknown settings fail validation. Policy changes take effect on the next
CLI launch after the backend restarts, not in already-running sessions.

## Local LiteLLM

To use LiteLLM running on the host at port 4000, set these fields in the ignored `config.json` (keep the other connection-pool settings):

```json
"LITELLM": {
  "UPSTREAM_URL": "http://localhost:4000",
  "UPSTREAM_ROOT_PATH": "/",
  "API_KEY": "replace-with-litellm-master-key",
  "DECISION_TIMEOUT_SECONDS": 120,
  "READ_TIMEOUT_SECONDS": 360,
  "MANAGEMENT_MAX_CONNECTIONS": 20,
  "DECISION_MAX_CONCURRENCY": 10,
  "IDENTITY_SYNC_ENABLED": true,
  "TEAM_ID": "",
  "TEAM_ROLE": "user"
}
```

For a backend running inside Docker on macOS, use `http://host.docker.internal:4000` instead. `API_KEY` is read only from JSON, never environment variables. Restart the backend after changing settings. Keep real credentials out of `config_template.json` and restrict access to your local `config.json`.

Use stock LiteLLM with a PostgreSQL database and set `API_KEY` to its master key for native user/team synchronization. With `IDENTITY_SYNC_ENABLED: true`, the backend provisions verified users, memberships in the configured LiteLLM team, and backend-only virtual keys through LiteLLM's management APIs. No custom authentication hook or shared identity-signing secret is needed. With synchronization disabled, the proxy uses `API_KEY` directly; it may be empty for a private deployment without upstream key authentication. The CLI continues to authenticate through Axon's backend using a saved Axon session, not the LiteLLM master key.

### Gmail SMTP invitation delivery (required for onboarding)

Invitation delivery runs inside `POST /api/v1/litellm/onboarding/ensure`, which the TUI calls
automatically after sign-in/session startup. **No worker, queue, or scheduled retries are required.**

1. Check the per-user record in `META_HARNESS_litellm_invitation_emails`.
2. If `email_sent_at` exists, return the existing invitation without sending again.
3. Otherwise resolve/create the verified user's native LiteLLM account, create or reuse its
   unexpired invitation, send it through Gmail, and persist `status=sent` plus `email_sent_at`.

Existing ordinary LiteLLM users follow the same path without an approval list; their roles are
preserved. Conflicting ownership, blocked accounts, and privileged accounts still fail safely.
New native users receive `internal_user_viewer`. No invitation is sent to a caller-supplied address.

The table has only identity, invitation, delivery status/error, and timestamp fields. A short
transaction reserves a send before external calls, so concurrent requests cannot duplicate it.
Known failures can be retried by a later explicit ensure request, reusing a valid invitation.
Interrupted/uncertain sends are marked `ambiguous` for review, never blindly retried. SMTP cannot
guarantee exactly-once delivery; `sent` means Gmail accepted the message, not guaranteed inbox arrival.
A previously sent invitation is not automatically renewed or emailed again after expiry.

SMTP remains mandatory whenever `LITELLM.ONBOARDING.ENABLED` is true. Configure `ENABLED`,
`PUBLIC_UI_BASE_URL`, and optionally `REQUEST_TIMEOUT_SECONDS` (default/maximum 120) in that section.
Keep LiteLLM's own `send_invite_email=false` to avoid sending through two email providers.

Configure the backend using environment variables injected by your deployment secret manager:

```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=your-account@gmail.com
SMTP_APP_PASSWORD=your-google-app-password
SMTP_FROM_EMAIL=your-account@gmail.com
SMTP_FROM_NAME=Axon Team
SMTP_ENABLED=true
SMTP_TIMEOUT_SECONDS=15
```

Enable Google 2-Step Verification and create a **Google App Password**, not your normal Gmail
password. Google Workspace addresses are supported when your administrator permits App Passwords.
Use the authenticated mailbox as `SMTP_FROM_EMAIL`, or an alias already verified in Gmail.
Credentials are never checked into the template. Environment variables override the private
`SMTP` object in `config.json`; either mechanism is supported, but prefer injected secrets.
Python does **not** automatically load `.env` files: export variables or inject them into the backend.
STARTTLS with certificate/hostname verification is mandatory; only Gmail port 587 is accepted.
`SMTP_TIMEOUT_SECONDS` bounds socket operations (1–30 seconds); the complete inline request is
bounded by `REQUEST_TIMEOUT_SECONDS`. Restart the backend after configuration changes.

For a fresh local database, apply `20261214190000_create_litellm_invitation_emails.sql` through the
normal dbmate migration workflow. The earlier development-only worker migrations were replaced;
reset only your disposable/local Axon database before applying this revised migration chain.
Do not apply this development reset procedure to a deployed database with data to preserve.

Emails include HTML and plain text, the actual LiteLLM expiry, and a setup link using the native
`/ui/onboarding?invitation_id=...` parameter. Never log message objects, App Passwords, invitation
IDs, onboarding tokens, or links. The SMTP diagnostic below is still available; it is not a worker.

#### SMTP verification

Automated tests mock SMTP and never authenticate against Gmail:

```sh
uv run --frozen pytest -q tests/test_smtp_config.py tests/test_email_service.py tests/test_onboarding_email.py
uv run --frozen pytest -q tests/test_onboarding_email_database.py
```

Database tests reuse the disposable-PostgreSQL fixture, create/drop a random test database, and
skip if unavailable. Optionally set `SESSION_TEST_POSTGRES_URL` to a local test server where your
role can create disposable databases; they never use the application's configured database.
They verify migration up/down/up, competing requests, sent-record deduplication, and uncertain sends.

After injecting real SMTP secrets, verify TLS/authentication **without sending**, then explicitly
send harmless diagnostic emails to mailboxes you control:

```sh
uv run --frozen python -m app.workers.smtp_check
uv run --frozen python -m app.workers.smtp_check --to you@example.com colleague@example.com
```

Check inbox/spam and the visible sender. These commands contain no invitation links and do not
alter onboarding records. For an end-to-end pilot, authenticate one eligible Axon test user, request
onboarding using the normal TUI, and verify one email, a working password-setup link, authoritative
expiry, and no second email on repeated ensure requests. Real Gmail delivery requires network access and valid
credentials and is intentionally never part of automated tests.

### LiteLLM browser dashboard (optional)

The CLI/API proxy at `/litellm/*` always requires an Axon session. To expose LiteLLM's
own browser login instead, set `LITELLM.UI_ENABLED` to `true` in private `config.json`.
It defaults to `false`; enabling it registers a separate `/litellm-admin/*` pass-through
before the frontend catch-all. This is the **whole native LiteLLM namespace**, including
its dashboard APIs, not just static UI files. LiteLLM must enforce its own authentication
and authorization. Never enable it against an unauthenticated LiteLLM deployment.

For production at `https://deputydev.ai/axon/litellm-admin/ui/`, configure LiteLLM:

```yaml
environment:
  SERVER_ROOT_PATH: /axon/litellm-admin
  PROXY_BASE_URL: https://deputydev.ai
```

Use LiteLLM v1.72.3 or newer and a pinned image. The UI directory must be writable
because LiteLLM rewrites its assets at startup; on a read-only filesystem, point
`LITELLM_UI_PATH` to a writable volume. Keep strong master/UI credentials configured.

In the backend's `config.json`, retain the other settings and update:

```json
"LITELLM": {
  "UI_ENABLED": true,
  "UPSTREAM_URL": "http://your-private-litellm-host:4000",
  "UPSTREAM_ROOT_PATH": "/axon/litellm-admin",
  "API_KEY": "your-existing-litellm-master-key",
  "IDENTITY_SYNC_ENABLED": true
}
```

`UPSTREAM_URL` is the private origin only. The configured `UPSTREAM_ROOT_PATH` is used
by both proxies and all identity/decision calls. Assuming ingress forwards `/axon/*`
to this backend and strips `/axon`, the browser request `/axon/litellm-admin/ui/`
becomes backend `/litellm-admin/ui/`, then upstream `/axon/litellm-admin/ui/`.
An existing CLI request `/axon/litellm/v1/chat/completions` keeps its public URL and
is forwarded to upstream `/axon/litellm-admin/v1/chat/completions` after Axon authentication.
The browser mount's bare root redirects to the configured upstream root plus `/ui/`.
Use the same public LiteLLM prefix in `SERVER_ROOT_PATH` and `UPSTREAM_ROOT_PATH`.
If the upstream root is `/`, root-relative redirects fall back to the browser's ASGI mount
(including an ingress root path when supplied). This fallback does not rewrite HTML/assets;
LiteLLM still needs its correct public root configuration for those URLs.

The browser proxy does **not** call Axon authentication, synchronize identities, or inject
the configured master key/virtual keys. It forwards the browser's own LiteLLM authorization,
API-key headers, login cookies, request bodies, and native responses (including 401/403).
Separate `Set-Cookie` headers and cookie security attributes are preserved. Explicit Axon
session/identity headers and named Axon session-cookie fields are stripped. Other cookies
are passed through, so scope unrelated sensitive application cookies away from this path.
The shared upstream pool does not retain browser cookies or merge client-default credentials.
Redirects to the private upstream origin are made root-relative; external SSO redirects and
malformed Location headers are preserved without a policy-parser crash. Dynamic HTML, login,
and session responses use `Cache-Control: no-store`. Successful static assets under the known
Next.js `/_next/static/` namespaces preserve native cache headers only when the response has
no `Set-Cookie` or credential-dependent `Vary`; caching is never invented for an uncached asset.
HTTP streaming is supported; WebSockets are not. Both modes use one shared request/response
lifecycle for body iteration, diagnostics, transport errors, cancellation and response closure.
The existing `/litellm/*` credential handling and protections remain unchanged.

Browser request limits are optional positive integers in `LITELLM`; existing configurations
need no edits:

| Setting | Default | Scope |
| --- | --- | --- |
| `UI_BODY_IDLE_TIMEOUT_SECONDS` | 30 | Waiting for the first and each subsequent incoming body frame |
| `UI_WRITE_TIMEOUT_SECONDS` | 30 | Each upstream socket write |
| `UI_REQUEST_TIMEOUT_SECONDS` | 360 | Total time through body ingestion and upstream response headers, including pool waits |
| `UI_MAX_REQUEST_BODY_BYTES` | 33554432 (32 MiB) | Declared and actually streamed browser request bytes |

Idle/total browser request timeouts return a sanitized 408; oversized bodies return 413.
An aborted upload releases the upstream connection. Upstream transport failures retain the
sanitized 502 behavior. These bounds do not cap response-stream duration or change CLI/API
upload timeouts. Request paths in both modes are limited to 8192 bytes and four percent-decoding
layers; oversized, excessively encoded, and dot-segment paths return 400 before body/key handling.
Enabling the browser mount emits `LiteLLM UI proxy mounted at /litellm-admin` at INFO level.

Restart/redeploy both services after changing their configuration. No separate Nginx location
is needed if ingress already sends the new path to this backend without an Axon session gate.
If ingress only forwards selected paths, add `/axon/litellm-admin/*` there as well. Keep the
LiteLLM port private. Verify the public UI login/assets, a denied anonymous dashboard API call,
a valid prefixed `/v1/models` request against LiteLLM, and existing CLI inference before rollout.

### LiteLLM connection pools and stream timeouts

Each backend worker owns separate HTTP pools for proxy streams and buffered identity/decision calls.
`MAX_CONNECTIONS` limits the streaming pool (default 100); `MANAGEMENT_MAX_CONNECTIONS` limits the
buffered pool (default 20), so stalled streams cannot consume provisioning capacity.
`DECISION_MAX_CONCURRENCY` (default 10, must be less than `MANAGEMENT_MAX_CONNECTIONS`) caps
in-flight recommendation decisions per worker so they cannot starve identity sync; requests beyond
the cap fail fast with a sanitized 502 instead of queueing.
`POOL_TIMEOUT_SECONDS` bounds streaming pool waits; buffered calls use their identity/decision
request timeouts, including while waiting for a connection.

`READ_TIMEOUT_SECONDS` is a positive integer (default 360) limiting upstream inactivity while waiting
for response headers or the next network chunk. It is not a total stream-duration limit: active
streams can run longer. Non-streaming requests send nothing until they finish, so it must exceed
the longest non-streaming client budget: Pi web search (`stream: false`) allows up to 300 seconds.
A timeout before response headers produces a sanitized 502; after headers it aborts the stream
and releases the upstream connection, without attempting to send a second HTTP response.

After the final upload frame, a disconnect watcher cancels and joins upstream forwarding when
its downstream client leaves, including during pool/header waits or response streaming. Upload
reads retain exclusive ownership of ASGI `receive()` until that final frame; no body read-ahead
is introduced. Response closure (including HTTPX's automatic EOF close) and final resource cleanup
finish before cancellation propagates, and cleanup failures do not replace an existing error.
This does not impose a total-generation deadline or new upload/downstream-send timeouts.

### Provisioning users into an existing LiteLLM team

With `IDENTITY_SYNC_ENABLED: true`, set `LITELLM.TEAM_ID` to an **existing LiteLLM team ID** and `TEAM_ROLE` to `"user"` (default) or `"admin"`. This assigns all provisioned Axon users to that team and binds their backend-only virtual keys to it. `TEAM_ROLE` is the **team membership role**, not the global LiteLLM user role, which remains `internal_user`. Grant `admin` only if those users should manage the team.

```json
"TEAM_ID": "your-existing-litellm-team-id",
"TEAM_ROLE": "user"
```

New users are created with a `teams` entry and `auto_create_key: false`; existing users missing membership are added through `/team/member_add`. The configured team must already exist and be active: provisioning fails rather than creating a replacement or falling back to another team. `TEAM_ID` must be nonempty when identity synchronization is enabled; missing/empty values fail startup. Axon never provisions teams from auth-service identity fields.

Native users are resolved **only by the verified auth-service email**, normalized by trimming whitespace and case-folding. The backend searches `/user/list?user_email=...`, verifies an exact email match locally (LiteLLM's filter is a substring search), and follows pagination. Ambiguous, malformed, unavailable, or excessive lookup results fail closed. A missing email is created through `/user/new` **without `user_id`**, letting LiteLLM generate its native ID; a competing create is accepted only after an exact-email read-back. There is no lookup fallback to an Axon account or membership ID.

All LiteLLM team memberships and native virtual-key ownership checks use that email-resolved native ID. Axon requires a positive integer `user_id` from auth-service `GET /v2/get-auth-data` and ignores auth `user_team_id`, `team_id`, organization, and role fields. User and key metadata store the auth ID as a scalar string under `axon_user_id`; a missing user reference is merged through a metadata-only `/user/update` and read back before issuing/caching a key. An existing conflicting auth user reference fails closed. Native IDs, unrelated metadata (including historical membership references), and policies are preserved. The cache includes verified email, auth user ID, and configured LiteLLM team.

Virtual keys are deterministic HMACs over a user-ID-specific namespace, native LiteLLM user ID, verified auth user ID, and configured LiteLLM team ID, signed with the backend master key. This intentionally generates new keys instead of reusing membership-scoped keys, even if the old membership ID equals the user ID. Existing users are reused by email; old keys and historical spend/usage remain untouched. Old key-specific budgets, restrictions, and spend counters are **not copied** to new keys; user/team policies still apply. Review key policy and explicitly retire old keys if appropriate. No manual native user-ID edits or auth-service changes are needed. See the [user-ID cutover checklist](../../docs/user-id-cutover.md).

No maximum budget is sent. Set budgets, model access, MCP permissions, and other policy in the LiteLLM UI. User roles, budgets, model/MCP permissions, unrelated metadata, and existing membership roles are preserved; changing `TEAM_ROLE` affects newly granted memberships, not existing ones.

New backend-managed keys use `key_type: "default"` with an explicit route allowlist:
`["llm_api_routes", "/key/info", "/v2/user/info", "/team/*", "/v1/systemone"]`. Do not combine that list with the
`llm_api` key preset: LiteLLM overwrites explicit routes with the preset. This allows inference,
model recommendations via `/v1/systemone`, the two CLI key/user metadata reads, and all `/team/*` paths. The team wildcard is not read-only:
team writes are allowed through the key route gate, but LiteLLM's native role, membership, and
endpoint authorization checks still apply. It does not grant proxy-admin privileges or permit
key/user management writes.
The proxy pins GET `/key/info` to the current backend credential's SHA-256 hash, replacing any
caller-supplied `key` query parameters. LiteLLM therefore echoes only a hash, never the backend
credential, and callers cannot use this route to inspect another key. Other routes remain streamed unchanged.

After a backend restart, identity provisioning lazily upgrades active keys with a previous
harness default (`["llm_api_routes"]`, `["llm_api_routes", "/key/info", "/v2/user/info"]`,
or `["llm_api_routes", "/key/info", "/v2/user/info", "/team/*"]`)
only when their metadata identifies them as this harness's key for
the same verified user (`source=meta-harness` and matching `axon_user_id`). Legacy membership
markers never authorize an upgrade. Native key
ownership is separately checked against the email-resolved LiteLLM user and selected team. The upgrade changes
only `allowed_routes` and is read back before caching the key. Custom route lists, unmanaged keys,
blocked/expired keys, budgets, spend, and MCP grants are not changed. No key recreation or login
reset is required. MCP still requires separately registered servers and grants.

Restart the backend after changing these settings. Changing `TEAM_ID` selects a different user/team key; it does not remove old memberships or revoke old keys. This is a provisioning setting only—the proxy allowlist and inference-body attribution are unchanged.

### LiteLLM request diagnostics

In addition to Uvicorn access logs, the backend emits one diagnostic line per LiteLLM request.
Successful requests use INFO; failures use WARNING. Cancelled requests and disconnected clients
use INFO. An app-only console handler is installed when no application/deployment handler exists;
it does not enable HTTP client debug logging or replace deployment logging configuration.
`LOG_FORMAT: "json"` (the default) wraps these diagnostics in the correlated service-log schema
described below; `LOG_FORMAT: "text"` retains the human-readable form.

Text-format example (timings and ID are illustrative):

```text
WARNING: app.proxies.litellm LiteLLM request request_id=8f96f2e7 method=GET path=/key/info stage=upstream reason=upstream_permission_denied upstream_status=403 status=403 credential_mode=virtual_key upstream_duration_ms=12.4 duration_ms=18.2 completed=true error_type=none
```

- `request_id` is returned as `X-Request-ID`, including on auth/provisioning/transport errors,
  and forwarded to LiteLLM for proxied requests. Safe caller-supplied IDs are retained; others
  are replaced with a UUID.
- `stage` distinguishes `session_auth`, proxy readiness (`proxy`), `identity_sync`, `upstream`,
  `upstream_stream`, and `downstream_stream`.
- `upstream_status` preserves the original LiteLLM status; `status` is the response sent to the
  CLI. Upstream 401 and 403 still become a sanitized 403; `upstream_authentication_failed` versus
  `upstream_permission_denied` distinguishes them in diagnostics without invalidating the Axon session.
- `credential_mode=virtual_key` means native user/team credentials; `configured_key` means
  identity sync is disabled and the configured API key is used. `unresolved` means no key mode
  was resolved. `browser` means the optional dashboard proxy forwards only browser-supplied
  credentials; native 401/403 responses are preserved for that flow. A 403 from the CLI's
  `/key/info`, `/v2/user/info`, or `/mcp` should prompt inspection of
  LiteLLM endpoint permissions, user/team/key policy, and MCP permissions—not a CLI login reset.
- `upstream_duration_ms` measures the forwarded call to response headers (not identity provisioning);
  `duration_ms` covers the full request, including auth, provisioning, and streaming. `completed=false`
  distinguishes an interrupted stream even when HTTP 200 headers have already been sent.

Diagnostics log the actual encoded proxy-relative pathname for both the API and browser dashboard
proxies, including resource IDs and paths outside the static endpoint list. Query strings, headers
(including authorization and cookies), bodies, and raw exception text/tracebacks are excluded.
Resource identifiers and any other sensitive values embedded in pathnames are retained. Service
span names and metric route labels still use low-cardinality route templates, not arbitrary path IDs.
Exact upstream error bodies remain redacted because LiteLLM can include backend-only keys in them;
use the correlated LiteLLM server logs for detailed policy denial reasons. If deployment logging is
provided, enable INFO for the `app` namespace to see successful-request diagnostics.

### LiteLLM lifecycle and pool-pressure diagnostics

Each worker maintains bounded lifecycle diagnostics independently of telemetry export. Pool-timeout
snapshots are WARNING logs, rate-limited to one per second per worker; every timeout is still counted.
They include the request ID, PID, qualified exception/cause classes, active counts by phase, event
counts and up to three oldest sampled requests. Startup logs record the configured origin/root,
connection limits and timeouts without keys. Cleanup errors log only the resource and exception class.
Completion diagnostics additionally expose `exception_class` and `cleanup_error_class`.

With `OPEN_TELEMETRY.ENABLED` and `METRICS_ENABLED`, these worker-local metrics are exported:

| Metric | Meaning |
| --- | --- |
| `axon.litellm.requests.active` | Exact application counts by `pool` and `phase` |
| `axon.litellm.requests.sampled_oldest_age` | Oldest sampled active-request age, in seconds, by pool |
| `axon.litellm.request.duration` | Full observed request lifetime, including cleanup |
| `axon.litellm.phase.duration` | Time in preparation, awaiting headers, open response, cleanup, or buffered request |
| `axon.litellm.events` | Pool timeouts, other transport failures, cancellations, disconnects and cleanup failures |

Phases are application state, **not HTTPX connection occupancy**. `awaiting_headers` includes pool
wait, connect, upload and header I/O, not exclusively acquisition. `open_response` covers manually
streamed HTTP responses, including ordinary JSON/UI assets, not only SSE. Buffered management
requests use `buffered_request` for their entire HTTP call. Counts include all observed requests;
age/request-ID samples are limited to 128 active requests per worker and can omit older overflow
requests. Metric labels use fixed route templates, pool/phase/event names and exception classes;
correlation IDs appear only in logs/snapshots, never metric labels. No request/response content,
credentials, headers, query strings or raw exception messages are added by this instrumentation.

These diagnostics neither resize/reset pools nor retry requests. Existing event-loop monitoring
remains separately controlled by `EVENT_LOOP_MONITORING`; no threadpool settings are changed.

## Serving the console frontend

This service also serves `apps/frontend`. The console is a Vite build — an `index.html` plus content-hashed files under `assets/` — with nothing to run, so hosting it here keeps one origin, one deploy, and one version for the API and the UI, and removes CORS entirely.

Routing, in match order:

| Path | Served by |
| --- | --- |
| `/api/v1/*` | FastAPI routers |
| `/install.sh` | Public, unauthenticated CLI installer |
| `/api/v1/auth/browser-login` | Existing public browser-login start POST and GET polling at `/{session_id}` |
| `/api/v1/cli/config` | Session-authenticated, non-secret telemetry, search, and Pi preferences |
| `/api/v1/admin/*` | Admin dashboard API (`ADMIN_DASHBOARD.ENABLED`); cookie-held axon-auth session plus config-listed role. 404 when disabled |
| `/api/v1/catalog` | Session-authenticated, published organization catalog for `axon hub` (see [Organization catalog](#organization-catalog)) |
| `/litellm/*` | Session-authenticated LiteLLM proxy; streaming, native identity, and model authorization |
| `/litellm-admin/*` | Opt-in browser proxy (`LITELLM.UI_ENABLED`); LiteLLM's own login/auth, no backend credential injection |
| `/api/v1/otel/v1/{traces,metrics,logs}` | Session-authenticated OTLP/HTTP proxy with authoritative identity |
| `/api/v1/cli/releases/*` | Public release discovery, hashes, and CloudFront downloads; private upload-signing POST |
| `/ping` | FastAPI liveness route |
| `/docs`, `/openapi.json` | FastAPI |
| `/assets/*` | the console build, cached permanently (filenames are content-hashed) |
| everything else | the console build, falling back to `index.html` so client-side routes resolve |

The mount is registered in `app/main.py` *after* the API routers, including `/install.sh`. Starlette matches routes in registration order, so the catch-all at `/` can only be reached once every registered route has been tried.

`/install.sh` serves the repository's `apps/cli/install.sh` with only its default release base URL substituted from `CLI_INSTALL.RELEASES_URL` in `config.json`. The Docker image copies that same script alongside the backend. Set `RELEASES_URL` to `https://YOUR_ORIGIN/api/v1/cli/releases` (no trailing slash); it is public and must contain no credentials. The script resolves `/latest/VERSION` once, picks `darwin-arm64` or `darwin-x64` from the CPU (a Rosetta-translated shell on Apple Silicon still gets `darwin-arm64`), then fetches `/<version>/checksums-<target>.txt` and `/<version>/axon-<target>.gz`. Downloads redirect to short-lived **signed CloudFront** URLs; S3 presigned GET is available internally but bypasses the cache. Installer, release pointer, checksums, and redirect responses are not cached. Users can install with `curl -fsSL https://YOUR_ORIGIN/install.sh | sh` or download the script for inspection first.

### Deployment under a path prefix

For `https://deputydev.ai/axon/`, keep the public mount consistent across the CLI, backend configuration, and ingress:

| Setting | Production value |
| --- | --- |
| CLI build/publishing `AXON_SERVICE_ORIGIN` | `https://deputydev.ai/axon` (no trailing slash) |
| Backend `CLI_INSTALL.RELEASES_URL` | `https://deputydev.ai/axon/api/v1/cli/releases` |
| Backend `AUTH_SERVICE.BROWSER_LOGIN_URL` | The actual browser login application's HTTPS URL ending in `/external-auth`; include its mount if applicable |
| Backend `ADMIN_DASHBOARD.PUBLIC_BASE_PATH` | `/axon`, so admin cookies are scoped to `/axon/api/v1/admin` |

Ingress must strip `/axon` before forwarding to this app: `/axon/install.sh` becomes `/install.sh`, `/axon/api/v1/*` becomes `/api/v1/*`, and `/axon/litellm/*` becomes `/litellm/*`. Preserve HTTP methods, ordered queries, and streaming responses. Forward the entire mount, not only installer/release URLs. The backend's internal routes do not gain a hard-coded `/axon` prefix.

Restart the backend after changing its ignored `config.json` and rebuild the CLI with the prefixed service base. `CLI_RELEASES.KEY_PREFIX` controls S3 object keys independently; do not change CloudFront's distribution origin to a URL containing `/axon`.

The Dockerfile builds the console using `apps/frontend/config_template.json`, which sets `VITE_BASE_PATH` to `/axon/` and `BASE_API_URL` to `/axon`. Asset requests such as `/axon/assets/index-….js` must also have `/axon` stripped by ingress. No custom frontend build arguments are needed; change the template and rebuild the image for root hosting or another prefix. See [frontend build-time deployment paths](../frontend/README.md#build-time-deployment-paths).

The console is not the external-auth application. Only use `https://deputydev.ai/axon/external-auth` for `BROWSER_LOGIN_URL` if your deployment actually serves the login page there.

Public smoke checks after publication:

```bash
curl -i https://deputydev.ai/axon/install.sh
curl -i https://deputydev.ai/axon/api/v1/cli/releases/latest/VERSION
curl -i https://deputydev.ai/axon/api/v1/cli/releases/0.2.0/checksums.txt
```

The release base URL itself has no GET route. An empty `LATEST_VERSION` intentionally makes `/latest/VERSION` return 503 until a verified release is promoted.

### Admin dashboard

The console serves an admin dashboard at `/admin` (`/axon/admin` in production). It is the home for organization-wide management; the first version provides sign-in, roles, and an audit log. It is disabled unless configured:

```json
"ADMIN_DASHBOARD": {
  "ENABLED": true,
  "PUBLIC_BASE_PATH": "/axon",
  "MEMBERS": { "lead@example.com": "admin", "oncall@example.com": "viewer" },
  "SESSION_TTL_SECONDS": 28800,
  "LOGIN_TIMEOUT_SECONDS": 600,
  "SECURE_COOKIES": true
}
```

- **Access is configuration.** `MEMBERS` maps email addresses (case-insensitive) to `admin` (view and change) or `viewer` (view only). The dashboard can list members but never grant access; edit `config.json` and restart. Roles are re-read on every request, so removing someone ends their dashboard session on the next request. Enabling requires `AUTH_SERVICE` and at least one `admin`.
- **Sign-in uses axon-auth.** The dashboard starts the same browser-login pairing as the CLI, opens `AUTH_SERVICE.BROWSER_LOGIN_URL` in a new tab, and polls. It is a separate, browser-bound exchange: the login cookie (HttpOnly) holds a random secret, and the browser URL carries only a pairing ID derived one-way from it. The dashboard poll needs the secret, and the public CLI poll route (`/api/v1/auth/browser-login/{id}`) refuses dashboard pairing IDs, so code that reads the login URL cannot collect the credential. This assumes axon-auth's own session lookup is reachable only from the backend. On success the backend verifies the axon-auth session, checks the email against `MEMBERS`, and stores that axon-auth session credential in an HttpOnly cookie. There is no dashboard session table.
- **Every request is verified with axon-auth**, like a CLI bearer token. Credential rotations update the cookie on every response, error responses included, and are never exposed as a readable header. Signing out clears the cookie, even when the sign-out cannot be audited (that returns a 500 that still deletes the cookie); the dashboard shows "signed out" only after the server confirms the session is gone. the axon-auth session itself remains valid until axon-auth expires it. `SESSION_TTL_SECONDS` only caps how long the browser keeps the cookie.
- **Cookies** are HttpOnly, `SameSite=Strict`, and scoped to `PUBLIC_BASE_PATH + /api/v1/admin`, so the LiteLLM proxies on the same origin never receive them; the LiteLLM UI proxy also strips them by name. Set `SECURE_COOKIES` to `false` only for local plain-HTTP development. A credential that cannot fit in a browser cookie (about 3.9 KB after encoding) fails sign-in with a clear 503 rather than silently.
- **CSRF and cross-origin.** Every admin request must send `X-Axon-Admin: 1` and must not be `Sec-Fetch-Site: cross-site`. Together with `SameSite=Strict`, that blocks cross-site use without a separate CSRF token.
- **Audit log.** `META_HARNESS_admin_audit_events` (migration `20261117120000`) records sign-ins, denied sign-ins, sign-outs, and catalog changes. New admin features must record every write with `AdminAuditLog.record(...)`.

As with the CLI, anyone who completes a sign-in link started by someone else hands that browser their session. Only open sign-in tabs that you started.

To add a dashboard feature: add routes on an `APIRouter` using `AdminRoute` and `dependencies=[Depends(require_admin_api)]` (see `app/routers/admin.py`), require a role with the `AnyAdmin`/`FullAdmin` dependencies from `app/services/admin/guards.py`, and register a page in `apps/frontend/src/admin/sections.ts`.

For local development, set `PUBLIC_BASE_PATH` to `""` and `SECURE_COOKIES` to `false`, run the frontend with root-based paths, and open `http://localhost:8010/admin`.

### Organization catalog

Admins curate MCP servers (and, as a preview, skills) that developers install from `axon hub`. The
design and the rollout plan are in [`docs/hub-catalog-plan.md`](../../docs/hub-catalog-plan.md).
Migration `20261117160000` adds two tables; it seeds nothing, so admins create entries through the
dashboard.

- `META_HARNESS_catalog_items` holds one row per entry: `kind` (`mcp`, `skill`), `slug` (the name
  users install under, unique per kind), `status` (`draft`, `published`, `archived`), and the
  admin's working `draft`. Every write must send the row's current `lock_version`; a stale one
  returns 409.
- `META_HARNESS_catalog_item_revisions` is append-only. Publishing validates the draft, stores a
  normalized copy as revision N+1, and points the item at it. Revisions cannot be deleted with their
  item.
- **Validation is structural.** Drafts may be saved incomplete; reads return their `errors` and
  `warnings`. Publishing requires no errors. Warnings (unpinned `npx`/`uvx` packages, literal
  credential values, `http://` URLs, missing descriptions or prerequisites, non-`codemode` exposure)
  are guidance for the dashboard and never block publishing. Spec schemas, warnings, and install tiers
  (`one_click`, `guided`, `manual`) live in `app/services/catalog/specs.py`.
- **Admin routes** are under `/api/v1/admin/catalog` (viewers read, admins write): `items`
  (list, create), `items/{id}` (get, `PATCH` the draft, slug, `featured` or `sort_order`, `DELETE`
  only if never published), `items/{id}/publish`, `unpublish`, `archive`, `unarchive`,
  `items/{id}/revisions[/{n}]`, `items/{id}/revisions/{n}/restore` (copies into the draft), and
  `validate`. Each write records a `catalog.*` audit event in the same transaction as the change.
- **Client route.** `GET /api/v1/catalog?kinds=mcp:1,skill:0` requires a CLI bearer session and
  returns published items whose kind and spec version the client names (default `mcp:1`). Unknown
  kinds are ignored, so older backends serve newer clients.

### Web search

Web search is implemented by the standalone Pi extension, not a separate backend search API.
The backend publishes the non-secret `WEB_SEARCH` preferences through `/api/v1/cli/config`.
The CLI pins the extension to its authenticated local relay, which forwards the completion through
`/litellm/v1/chat/completions`. The backend authenticates the session and resolves the same native
LiteLLM user/team key used for ordinary model calls. No provider or admin key is sent to Pi.

Set `WEB_SEARCH.ENABLED=true` to register the tool on managed launches; the template defaults to false.
`MODEL` defaults to `gemini-3.8-flash` and must name a search-capable LiteLLM alias.
`ALLOWED_MODELS` supplies additional managed model preferences, not server-side permissions.
All preferences are validated and projected to client config: timeout, query/result/token/source limits,
`TEMPERATURE`, `THINKING_LEVEL`, `SEARCH_CONTEXT_SIZE`, `USE_URL_CONTEXT`, and `REQUIRE_GROUNDING`.
The extension owns its system prompt, adds the current UTC date, requests `web_search_options`,
parses raw provider grounding/citations, and returns token usage plus LiteLLM's response cost to Pi.

`THINKING_LEVEL` accepts `"low"`, `"medium"`, or `"high"`; null leaves model reasoning unchanged.
The extension sends it as LiteLLM `reasoning_effort`. `SEARCH_CONTEXT_SIZE` accepts the same levels;
null sends `web_search_options: {}`. **Gemini ignores search context size in LiteLLM 1.104.0**,
so it is an optional preference for providers that support it, not a Gemini search-depth control.
`USE_URL_CONTEXT` adds the Gemini-specific URL-context tool. `REQUIRE_GROUNDING` defaults to true
and rejects answers without citations or search queries. `MAX_OUTPUT_TOKENS` remains the model's
thinking/output budget. The obsolete `SEARCH_TOOL` and token-based thinking settings are rejected.

These settings configure the managed client and can be ignored by a modified client. LiteLLM must
own actual model permissions, budgets, and rate limits. Routing and credentials are never distributed
through search config. Restart the backend after editing `config.json`; relaunch Pi to receive changes.

### CLI client configuration

`POST /api/v1/auth/verify-auth-token?refresh_expired=true` verifies startup credentials through the auth service’s `v2/verify-auth-token` endpoint and opts into silent access-token refresh. A successfully refreshed auth-service `EXPIRED` response is exposed as `VERIFIED`, with the rotated encrypted session only in `x-session-refresh-token`, never in the JSON body. The CLI must save that header before continuing. Omitted/false `refresh_expired` keeps identity probes read-only. Missing/invalid/unrefreshable sessions require login; service outages do not. Verification responses use `Cache-Control: no-store`.

`GET /api/v1/cli/config` requires `Authorization: Bearer <Axon encrypted session>` and uses the shared auth-service guard. It returns only schema-versioned telemetry, web-search, terminal permissions, Pi defaults, and partial compaction/recommender/provider preferences, never private backend config, auth data, or credentials in the JSON body. Auth errors and successful responses use `Cache-Control: no-store`; auth-service refresh tokens remain response headers. Browser-login start/poll stay on their existing `/api/v1/auth/browser-login` routes. No public bootstrap endpoint is added.

The template includes a complete `CLI_CLIENT_CONFIG.TELEMETRY` object with `ENABLED: false`, explicitly disabling CLI telemetry by default. Its object structure lets the Vault/Kubernetes configuration generator compare nested keys against enabled environment configurations without recursing into a null template value. To enable centrally managed telemetry, configure an approved collector, for example:

```json
"CLI_CLIENT_CONFIG": {
  "ALLOWED_TELEMETRY_ORIGINS": ["https://collector.example.com"],
  "TELEMETRY": {
    "ENABLED": true,
    "ENDPOINT": "/api/v1/otel",
    "PROTOCOL": "http/protobuf",
    "TRACE_SAMPLE_RATIO": 0.25,
    "METRIC_EXPORT_INTERVAL_MS": 60000,
    "BATCH_SCHEDULE_DELAY_MS": 30000,
    "MAX_EXPORT_BATCH_SIZE": 1024,
    "MAX_QUEUE_SIZE": 8192
  },
  "PROXY": {
    "ENABLED": true,
    "UPSTREAM_URL": "https://collector.example.com",
    "HEADERS": {"Authorization": "Bearer YOUR_COLLECTOR_TOKEN"},
    "CONNECT_TIMEOUT_SECONDS": 2,
    "REQUEST_TIMEOUT_SECONDS": 5,
    "MAX_BODY_BYTES": 2097152,
    "MAX_DECODED_BODY_BYTES": 4194304,
    "MAX_CONCURRENT_REQUESTS": 20,
    "RATE_LIMIT_PER_MINUTE": 120
  }
}
```

This is deployment-wide CLI policy, separate from backend `OPEN_TELEMETRY`. Managed telemetry requires an enabled `PROXY` and `AUTH_SERVICE`. Its public endpoint is always `/api/v1/otel` on the CLI’s compiled service origin, and its protocol is always `http/protobuf`; remote config cannot select an external destination for a Axon credential. Trace ratios are 0–1; metric intervals are 1,000–300,000 ms. Use `{ "ENABLED": false }` to disable CLI export, or null to restore environment fallback. `PROXY.ENABLED: false` also disables server ingestion. **Restart the backend** after changing settings.

Batching is backend-authoritative for both the embedded Pi extension and launcher product telemetry:

| `CLI_CLIENT_CONFIG.TELEMETRY` setting | Default | Allowed range |
| --- | --- | --- |
| `METRIC_EXPORT_INTERVAL_MS` | 10000 | 1000–300000 ms |
| `BATCH_SCHEDULE_DELAY_MS` | 1000 | 100–60000 ms |
| `MAX_EXPORT_BATCH_SIZE` | 256 | 1–4096 records |
| `MAX_QUEUE_SIZE` | 2048 | 64–16384 records per log/span processor |

`MAX_EXPORT_BATCH_SIZE` must not exceed `MAX_QUEUE_SIZE`. These fields project as
`metricExportIntervalMs`, `batchScheduleDelayMs`, `maxExportBatchSize`, and `maxQueueSize`.
Managed delay, batch size, and queue size override inherited `OTEL_BSP_*` and `OTEL_BLRP_*`
values; the export timeout remains locally bounded. Delay/queue settings apply to both logs and
traces; the batch-size setting also caps metric export batches. Full batches can export before the
delay, and shutdown flushes partial batches with the existing two-second wait bound. Longer delays
reduce small requests but increase the memory-only loss window on crashes; larger batches must fit
the proxy/collector payload limits. The example above uses 30-second log/trace batching and
60-second metric exports. Restart backend workers and relaunch clients to apply changes; no live
policy polling is added.

Authenticated online Pi launches (interactive or scripted) fetch config best-effort with a 700 ms deadline and no response cache, even when telemetry and web search are locally disabled. Accepted telemetry enablement is backend-authoritative for the Pi extension and launcher product events, including startup buffering and shutdown flushing: there is no supported local opt-out via `PI_ORG_OTEL_ENABLED`, samplers, or exporters. Backend false also wins. Explicit offline disables export and skips config; help/administrative fetch exemptions are unchanged. Without accepted policy, Pi retains environment fallback and launcher exports remain managed-only. This is separate from upstream Pi's `PI_TELEMETRY`. Managed policy clears inherited exporter headers/TLS identity overrides and per-signal destinations. The embedded extension reads the shared saved Axon session for each batch, sends it only to the pinned backend proxy, and persists safe refresh headers with compare-and-swap so stale exports cannot overwrite a new login. No credentials or user profile are distributed in config JSON. Config/export failures never prevent Pi launch.

Clients that disconnect during a telemetry upload are treated as cancellations, not server errors:
the incomplete batch is not forwarded, concurrency capacity is released, and an INFO line records
`reason=client_disconnected` without a traceback or payload. The handler uses the conventional
499 cancellation status; the disconnected client may not receive a response.

The proxy accepts only POSTs to `/api/v1/otel/v1/traces`, `/v1/metrics`, and `/v1/logs` (all under the same prefix). It validates the shared session/subscription guard before reading protobuf, obtains verified email/name via auth data or the auth service’s existing POST `/verify-auth-token`, and rewrites identity in resources, scopes, records, events, links, datapoints, and exemplars. Client `user.*`/`enduser.*` fields are removed; `user.id` is always the required verified auth user ID. `user.email`, optional `user.name`, `pi.identity.source=axon_auth`, and `axon.user_id` are server-authoritative; legacy client `axon.user_team_id` attributes are removed. Missing verified identity fails closed. No Git email is read by the extension in managed mode.

`PROXY.UPSTREAM_URL` is a private collector base (optional path prefix), not a signal-specific URL. Its origin must be explicitly approved in `ALLOWED_TELEMETRY_ORIGINS`. HTTP is allowed for trusted private-network collectors; public CLI-to-backend traffic requires HTTPS except local development. `PROXY.HEADERS` stays server-side. Caller authorization/cookies/query parameters are never forwarded. Redirects are refused; OTLP response bodies/statuses/Retry-After are preserved. Gzip uploads are decoded with a bounded expansion limit; collector requests are sent as uncompressed protobuf. Wire/decoded payload, response, record-count, timeout, and concurrent-request limits are enforced. The per-user-team rate limit and concurrency limit are **per backend worker**; add ingress/global controls for multiple workers and unauthenticated abuse.

#### Prompt/tool content and Langfuse agent traces

Three switches control prompt and tool content. All default to off:

| Setting | Default | Effect |
| --- | --- | --- |
| `TELEMETRY.CAPTURE_CONTENT` | `false` | Served as `telemetry.captureContent`; tells the CLI to attach content attributes to agent and tool spans. |
| `PROXY.FORWARD_CONTENT` | `false` | When false, the collector copy of every trace batch has the content attributes removed from spans and span events. |
| `PROXY.LANGFUSE.ENABLED` | `false` | Translates agent/tool spans into Langfuse observations and exports them asynchronously. Served to clients as the derived, read-only `telemetry.langfuse` flag (it cannot be set under `TELEMETRY`), which the CLI uses to link LiteLLM's Langfuse generations to these spans. |

Content attributes are `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`,
`gen_ai.tool.call.arguments`, and `gen_ai.tool.call.result`. Stripping happens after Langfuse translation,
so Langfuse can show content that the collector never stores.

Sizing with content on: each content value is capped at 32,000 characters by the CLI, and batches of
1 KiB or more arrive gzip-compressed, but a decoded batch of many large tool results can pass the
default 4 MiB `MAX_DECODED_BODY_BYTES` and be refused with 413 (the CLI does not retry that). Raise it
to 16 MiB (`16777216`) and `MAX_BODY_BYTES` to 4 MiB when you enable `CAPTURE_CONTENT`. Keep
`TRACE_SAMPLE_RATIO` at 1 while Langfuse is enabled: an unsampled trace sends no agent or tool spans,
and the CLI then falls back to LiteLLM-only nesting for it.

To turn the Langfuse agent view on: set `PROXY.LANGFUSE` (enabled, URL, keys), set
`TELEMETRY.CAPTURE_CONTENT` to `true`, and restart. CLIs pick both flags up from `/api/v1/cli/config`
on their next launch; no CLI-side Langfuse credentials exist.

```json
"PROXY": {
  "ENABLED": true,
  "UPSTREAM_URL": "https://collector.example.com",
  "FORWARD_CONTENT": false,
  "LANGFUSE": {
    "ENABLED": true,
    "BASE_URL": "https://cloud.langfuse.com",
    "PUBLIC_KEY": "pk-lf-...",
    "SECRET_KEY": "sk-lf-...",
    "ENVIRONMENT": "production",
    "MAX_QUEUE_SPANS": 10000,
    "MAX_BATCH_SPANS": 500,
    "FLUSH_INTERVAL_MS": 1000,
    "REQUEST_TIMEOUT_SECONDS": 10
  }
}
```

| `PROXY.LANGFUSE` setting | Default | Allowed values |
| --- | --- | --- |
| `ENABLED` | `false` | boolean; absent, null, or false turns Langfuse off and skips the other keys' validation |
| `BASE_URL` | required | HTTPS URL without credentials, query, or fragment (a path prefix is kept, a trailing slash is removed); plain HTTP only for `localhost`, `127.0.0.1`, or `[::1]` |
| `PUBLIC_KEY`, `SECRET_KEY` | required | non-empty printable ASCII; the secret never appears in logs or settings `repr` |
| `ENVIRONMENT` | none | optional; `^(?!langfuse)[a-z0-9_-]{1,40}$`, set as `langfuse.environment` on every observation |
| `MAX_QUEUE_SPANS` | 10000 | 100–1,000,000 spans buffered per worker; the queue also holds at most 64 MiB of encoded spans per worker, whichever is reached first |
| `MAX_BATCH_SPANS` | 500 | 1–5000 spans per export request |
| `FLUSH_INTERVAL_MS` | 1000 | 100–60000 ms |
| `REQUEST_TIMEOUT_SECONDS` | 10 | 1–60 s per export request |

Integer settings reject booleans, strings, and floats. Invalid values fail startup with the usual
`CLI_CLIENT_CONFIG contains invalid telemetry settings` error. Enabling Langfuse while
`TELEMETRY.TRACE_SAMPLE_RATIO` is below 1 is allowed but logs a startup warning, because sampled-out
traces leave gaps in Langfuse.

For each authenticated trace batch, after identity rewriting, the proxy keeps only three kinds of span and
drops every other one (runs, turns, `chat {model}` inference spans, waits, session summaries).
Each must also carry `axon.langfuse.linked = true`: CLIs set it only when they point LiteLLM's
Langfuse generations at those spans. Older CLIs never set it, so they keep exporting to the collector
exactly as before and never add a second, contentless trace beside LiteLLM's in Langfuse:

- **Agent** (`gen_ai.operation.name = invoke_agent`). The observation type is `agent`. Its name is
  `axon.agent.name`, or `axon` for a top-level prompt (no parent) and `axon-subagent` for a subagent.
  `gen_ai.input.messages`/`gen_ai.output.messages` become `[{"role", "content"}]` JSON with text parts
  joined by newlines; content that is not GenAI message JSON passes through unchanged. Only the root
  agent sets `langfuse.trace.name = axon-prompt` and `session.id`. Trace input, output, user, metadata,
  and tags are left to LiteLLM's generations, and subagents never set trace-level fields.
- **Tool** (`gen_ai.operation.name = execute_tool`). The observation type is `tool`, named after
  `gen_ai.tool.name`. Arguments become the input and the result becomes the output, both unchanged. The
  parent becomes `axon.observation.parent_id` (16 lowercase hex characters naming the agent or parent
  tool span) because the OTel parent is a turn span that Langfuse never receives. If the attribute is
  missing or invalid, the OTel parent is kept.
- **Compaction** (span name `pi.session.compaction`). The observation type is `span`, named
  `compaction`. Its OTel parent is the running prompt's agent span; LiteLLM's summary generation (named
  `compaction`) nests under it. A compaction between prompts has no parent and becomes its own trace,
  `langfuse.trace.name = axon-compaction` with `session.id`, so it appears in the session instead of
  under an earlier prompt. With content capture, the summary (`gen_ai.output.messages`) is the output.

Exported spans carry an empty resource and the scope name `langfuse-sdk`, so Langfuse maps only
`langfuse.*` attributes instead of copying raw attributes into metadata. Level is `ERROR` for span status
ERROR. It is `WARNING` for an `aborted`/`interrupted` tool outcome, for an agent whose
`pi.interaction.outcome` is present and not `settled`, or for an agent whose `pi.stop_reason` is
`aborted`, or for a compaction whose `pi.compaction.outcome` is not `ok` (skipped, aborted, superseded,
interrupted). The status message is the span status message, then `error.message`, then a short outcome
text for warnings. Metadata (`langfuse.observation.metadata.<key>`) keeps OTel value types:

| Observation | Metadata key ← source attribute |
| --- | --- |
| agent | `session_id` ← `session.id`, `repo` ← `pi.repo.slug`, `project` ← `pi.project.name`, `mode` ← `pi.mode`, `launch_host` ← `axon.launch.host`, `workflow` ← `axon.workflow.name`, `safehouse` ← `axon.safehouse`, `parent_session_id` ← `pi.session.parent_id`, `outcome` ← `pi.interaction.outcome`, `inference_calls` ← `pi.interaction.inference_calls`, `tool_calls` ← `pi.interaction.tool_calls`, `llm_errors` ← `pi.interaction.llm_errors`, `tool_errors` ← `pi.interaction.tool_errors`, `stop_reason` ← `pi.stop_reason`, `failure_kind` ← `pi.failure.kind`, `input_tokens` ← `gen_ai.usage.input_tokens`, `output_tokens` ← `gen_ai.usage.output_tokens`, `cost_usd` ← `pi.cost.usd`, `user_id` ← `axon.user_id`, `terminal` ← `terminal.type`, and from the resource, `cli_version` ← `axon.cli.version`, `pi_version` ← `pi.version` |
| compaction | `reason` ← `pi.compaction.reason`, `trigger` ← `pi.compaction.trigger`, `native_reason` ← `pi.compaction.native_reason`, `model` ← `pi.compaction.model`, `custom_summary` ← `pi.compaction.custom_summary`, `from_extension` ← `pi.compaction.from_extension`, `start_inferred` ← `pi.compaction.start_inferred`, `will_retry` ← `pi.compaction.will_retry`, `tokens_before` ← `pi.compaction.tokens_before`, `outcome` ← `pi.compaction.outcome`, `error_kind` ← `pi.compaction.error.kind`, `input_tokens` ← `gen_ai.usage.input_tokens`, `output_tokens` ← `gen_ai.usage.output_tokens`, `cost_usd` ← `pi.cost.usd` |
| tool | `tool_call_id` ← `gen_ai.tool.call.id`, `outcome` ← `pi.tool.outcome`, `error_kind` ← `pi.tool.error.kind`, `source` ← `pi.tool.source`, `exit_code` ← `pi.command.exit_code`, `mcp_server` ← `pi.tool.mcp.server`, `output_size` ← `pi.tool.output_size` |

The ingestion path never waits on Langfuse. Translation runs once per batch and puts spans on a bounded
in-memory queue per worker, before the batch is forwarded to the collector and whatever the collector
returns. If a client retries after a collector failure, Langfuse upserts the duplicate spans by span ID.
When the queue is full (by span count or by its 64 MiB byte cap), the newest spans are dropped and a count-only warning is logged at most once a
minute. One background worker posts protobuf to `{BASE_URL}/api/public/otel/v1/traces` with Basic auth
and `x-langfuse-ingestion-version: 4`. It flushes at `MAX_BATCH_SPANS` or every `FLUSH_INTERVAL_MS`,
and caps each request at about 3 MB. Network errors, timeouts, 429, 502, 503, and 504 get up to 3 attempts,
with 0.5 s and 1 s backoff or a numeric `Retry-After` capped at 10 s. Other non-2xx responses drop the
batch and log only the status code. On shutdown the queue is flushed within a 5-second deadline. The
exporter uses its own HTTP client with operator CA trust and no ambient proxies or redirects. Queued
spans are lost if the process crashes.

Environment fallback retains standard HTTP/protobuf or gRPC exporters and environment-supplied headers/API keys. It never automatically attaches a Axon session, and its Git-email/installation-UUID attribution remains unchanged. Collector access and retention must cover verified employee identity and private repository names.

#### Pi startup defaults

The template enables codemode, the LiteLLM MCP bridge, and cache notices, and leaves LiteLLM Skill Hub
and the budget footer off, independently for managed Pi launches:

```json
"CLI_CLIENT_CONFIG": {
  "PI": {
    "CODEMODE_ENABLED": true,
    "SHOW_CACHE_MISS_NOTICES": true,
    "DEFAULT_PROVIDER": "",
    "DEFAULT_MODEL": ""
  },
  "LITELLM_FEATURES": {
    "MCP_ENABLED": true,
    "SKILLS_ENABLED": false,
    "BUDGET_ENABLED": false
  }
}
```

When `PI` is configured, `CODEMODE_ENABLED` must be a JSON boolean. The config API projects it as
`"pi": { "codemodeEnabled": true, "litellmMcpEnabled": true, "showCacheMissNotices": true }`. Before launching Pi,
`axon` merges `"+codemode"` into `$AXON_HOME/pi/settings.json` (normally `~/.axon/pi/settings.json`),
preserving other tool choices, packages, and unrelated settings.

`LITELLM_FEATURES` switches `pi-provider-litellm`'s optional features: the MCP bridge, Skill Hub (enabled
skills fetched into the system prompt before each turn, plus skill-management tools), and the budget footer
(spend against LiteLLM limits, plus `/litellm-budget`). Each value is a JSON boolean; an omitted or null
switch is off. The config API projects the section as `"litellmFeatures": { "mcp": true, "skills": false,
"budget": false }`, and also projects `MCP_ENABLED` as `pi.litellmMcpEnabled`, which CLI 1.0.x requires
(newer CLIs ignore it). The deprecated `PI.LITELLM_MCP_ENABLED` is still accepted as the MCP value when
`LITELLM_FEATURES.MCP_ENABLED` is unset; configuring both with different values fails startup.

The switches reach Pi as launch environment, not settings: `axon` sets `LITELLM_ENABLE_MCP`,
`LITELLM_ENABLE_SKILLS`, and `LITELLM_ENABLE_BUDGET` to `1` or `0`, which `pi-provider-litellm` reads before
its `litellm.*` settings blocks. A non-blank value the user already exported is passed through unchanged,
so automated pipelines can turn features on or off, for example `LITELLM_ENABLE_MCP=0 axon pi -p ...`.
Without backend values (offline, a failed fetch, or neither key configured), all three are `0`.
`litellm.*.enabled` values written by earlier Axon releases stay in `settings.json` but are overridden.
Enabling the MCP bridge lets Pi discover MCP tools through the authenticated LiteLLM relay; upstream
permissions still apply.
It leaves `codemode.inlineBudget` unset, so Pi uses its default of 3000 unless the user has configured it.
Standalone `~/.pi/agent/settings.json` is never modified.

These are defaults, not enforced policy: Pi CLI flags and trusted project settings can override them.
On `/reload`, a managed online session fetches fresh backend Pi defaults through the launcher
relay before Pi reloads settings and provider extensions. This reapplies managed Pi defaults, including
updating the LiteLLM switches Axon set (never ones the user exported). It does not refresh telemetry/search or launch-only compaction/recommender/provider preferences
or poll in the background. Fetch/auth/schema failures preserve the current settings and warn safely.
Pi preserves already-active tools on reload: changing `CODEMODE_ENABLED` updates its tool-selection
default but does not forcibly deactivate an active codemode tool. The LiteLLM provider reloads with
the freshly applied MCP, skills, and budget switches.
`CODEMODE_ENABLED: false` sets a disabled codemode startup default; `LITELLM_FEATURES.MCP_ENABLED: false`
disables the LiteLLM MCP bridge without changing codemode or separately configured MCP servers.
`SHOW_CACHE_MISS_NOTICES` projects as `pi.showCacheMissNotices`; the CLI writes it to Pi's
`notices.cacheMisses`, `notices.cacheWarming`, `notices.compactionCosts`, and `notices.reasoningDrops`
settings (Pi 1.6.1 replaced its single `showCacheMissNotices` setting with these). It defaults to `true`
when omitted from a configured `PI` section; set it to `false` to hide all four notices. Explicit values must be JSON
booleans (not null, strings, or numbers). Managed launch and `/reload` reapply this value over local
agent-directory edits; trusted project settings can still override it.
`DEFAULT_PROVIDER` and `DEFAULT_MODEL` (for example `"litellm"` and `"openai/gpt-6.1-sol"`) set Pi's
`defaultProvider`/`defaultModel` and project as `pi.defaultProvider`/`pi.defaultModel`. Pi only uses a
saved default when both are present, so set both or neither; values must be trimmed text without control
characters, at most 256 characters. Empty strings or null leave the model unmanaged: nothing is sent and
the user's last `/model` choice stays. When set, the backend model is rewritten at every managed launch and
`/reload`, replacing a local `/model` choice; Pi's `--model`/`--provider` flags and resumed sessions still
take precedence. CLIs released before this field reject the whole `pi` section when the pair is set.
Omit `PI` or set it to null to stop managing all Pi defaults; this leaves the last local settings untouched. Offline, administrative,
unauthenticated, and failed config fetches do not change Pi settings. Defaults are persisted locally
and reused offline. Unsafe settings or a busy settings lock are left untouched, without blocking launch.
Restart the backend after a config edit; defaults apply on the next online authenticated CLI launch
or `/reload` in an updated managed online session. Existing sessions need one updated CLI launch
to load the managed reload hook.

#### TUI default model

`TUI_DEFAULT_MODEL` picks the model, and optionally the thinking level, that new interactive (TUI)
sessions start with while the user has no saved default model. Without a saved default, Pi starts on
the first available model, which for LiteLLM is the first in alphabetical order:

```json
"TUI_DEFAULT_MODEL": {
  "PROVIDER": "litellm",
  "MODEL": "z-ai/glm-5.3",
  "THINKING_LEVEL": "max"
}
```

`PROVIDER` and `MODEL` are trimmed text without control characters, at most 256 characters, set
together. `THINKING_LEVEL` is optional: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
Empty or null `PROVIDER` and `MODEL` (the template) turn it off. The config API projects it as
`"tuiDefaultModel": { "provider": "litellm", "model": "z-ai/glm-5.3", "thinkingLevel": "max" }`, a
top-level section because CLI 1.0.x rejects unknown fields inside `pi`; 1.0.x ignores it.

Unlike `PI.DEFAULT_PROVIDER`/`DEFAULT_MODEL`, nothing is written to settings and the user's choice
always wins:

- It applies only to the TUI, never to RPC, print, or json mode, and not when the launch passes
  `--model`, `--models`, `--provider`, or `--thinking`.
- It applies only to a new session (startup or `/new`) without messages. Resumed (`--continue`,
  `/resume`), forked, and reloaded sessions keep their own model.
- It does not apply when the user has a saved `defaultProvider`/`defaultModel` (from `/model`) or a
  model scope (`enabledModels`). Picking a model with `/model` saves it, so the backend model stops
  applying from then on.
- A model that is unavailable to the user is skipped, leaving Pi's own choice.
- The backend thinking level gives way to one the user saved, globally or for that model.
- Users can override it per launch by exporting `PI_AXON_TUI_MODEL_PROVIDER` with `PI_AXON_TUI_MODEL`,
  and `PI_AXON_TUI_THINKING_LEVEL`. An exported thinking level applies even over a saved one.

`/reload` refreshes the backend values for later `/new` sessions.

#### Launch-only compaction, recommender, and provider preferences

Add optional siblings of `PI` under `CLI_CLIENT_CONFIG` (these are examples, not defaults):

```json
"COMPACTION": {
  "ENABLED": true,
  "MODEL": "litellm/your-summary-model",
  "THINKING_LEVEL": "low",
  "THRESHOLD_TOKENS": 80000,
  "MAX_OUTPUT_TOKENS": 8192,
  "TIMEOUT_MS": 120000
},
"MODEL_RECOMMENDER": {
  "ENABLED": true,
  "TIMEOUT_MS": 15000,
  "AUTO_SELECT_MS": 10000
},
"LITELLM_CLIENT": {
  "DISCOVERY_TIMEOUT_MS": 5000,
  "DEFAULT_CONTEXT_WINDOW": 128000
}
```

The response uses `compaction` (`enabled`, `model`, `thinkingLevel`, `thresholdTokens`, `maxOutputTokens`,
`timeoutMs`),
`modelRecommender` (`enabled`, `timeoutMs`, `autoSelectMs`), and `litellmClient`
(`discoveryTimeoutMs`, `defaultContextWindow`), without bumping schema version 1. Each supplied field
wins over its inherited CLI environment value. Missing/null fields retain local environment/default
fallback; absent/null/empty/all-null sections are omitted. No operational defaults are inserted.
Removing a field restores fallback on the next launch. These objects contain no credentials, URLs,
arbitrary environment keys, or generic Pi settings. `LITELLM_CLIENT` is distinct from private `LITELLM`.

Booleans are JSON booleans. Numeric fields must be integral JSON numbers (1 and 1.0 are equivalent),
not booleans, strings, fractions, or non-finite values. Compaction numbers and context fallback are
1–2147483647; recommender timeout/countdown are 1–300000 ms; discovery timeout is 0–300000 ms.
`COMPACTION.THINKING_LEVEL` is one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; when
unset, the summary uses the session's current thinking level. The CLI sends reasoning only to
reasoning models and moves the level to one the summary model supports.
Zero disables provider discovery, including affected provider integrations. Recommender zero is not an
independent auto-select-off control. The model must be a trimmed `provider/model-id` (IDs may contain
slashes), at most 256 characters, without blank components or control characters. Registry/auth checks
remain at use time. All non-null fields are validated even if disabled; invalid operator settings fail
startup with a bounded non-secret diagnostic.

`COMPACTION.ENABLED=false` bypasses extension overrides, not native Pi compaction. Native settings
still govern automatic compaction/retention; model/auth checks, idle thresholds, overflow recovery,
and failure cancellation remain unchanged. Client recommender enablement cannot override a server
204 eligibility response. Provider context fallback only fills metadata gaps, never known context or
output limits. The managed LiteLLM provider may retain older custom fallback values in offline
caches; do not promise to rewrite all cached metadata without discovery. Publish correct model metadata.

Restart backend workers after edits; values apply on the **next authenticated online non-administrative
Pi launch**, interactive or scripted. They are launch-environment-only: no disk policy cache, background
polling, or `/reload` refresh. Pi's persisted two-toggle defaults remain separate. Unavailable config,
invalid individual sections, account changes/unverifiable credentials, offline, and administrative
launches retain documented local fallback. Explicit offline still suppresses managed discovery/search/
telemetry. Accepted `WEB_SEARCH` enablement and all five numeric values are also exact backend values;
local disables or lower limits no longer win. Authorized local `allowedModels` selection is unchanged.

The template contains structurally complete objects with every new leaf **null**, making them no-ops.
The external Vault/Kubernetes config generator is not included in this repository: before deployment,
run that actual workflow with null leaves and a partial populated section, inspect the rendered JSON,
and validate it with backend startup. Local template/parser tests are not evidence that the external
workflow ran. Roll out updated CLIs before relying on these semantics; older clients ignore new fields
but keep old search/telemetry overrides. Notify users that managed organization telemetry has no local
opt-out. This remains best-effort preference distribution, not guaranteed export or authorization.

### Model recommendations through LiteLLM

`POST /api/v1/model-recommendations` assesses a coding task with Jev and deterministically ranks
the compatible models in the backend catalog. Set the classifier model in backend `config.json`:

```json
"MODEL_RECOMMENDER": {
  "CLASSIFIER_MODEL": "typesafe/jev-1.14"
}
```

`CLASSIFIER_MODEL` is a non-empty LiteLLM model alias, not a deployment UUID. The default is
`typesafe/jev-1.14` when the section or field is omitted. Restart the backend after changing it.
This backend-only setting is separate from `CLI_CLIENT_CONFIG.MODEL_RECOMMENDER`, which controls
the CLI picker preferences; no CLI update is needed to change the classifier.

Register the configured alias in LiteLLM and ensure the deployment supports
**`POST /v1/systemone`**. This endpoint accepts our
existing `model`/`state`/`questions` payload and returns typed `answers`; `/v1/decisions` expects
a different format and is not interchangeable.

The backend reuses its app-owned buffered LiteLLM HTTP pool (isolated from proxy streams) and the private `LITELLM.UPSTREAM_URL`
and `UPSTREAM_ROOT_PATH`. Assessments always use the caller's backend-managed LiteLLM virtual
key, resolved from verified auth-service identity, even when `IDENTITY_SYNC_ENABLED` is false
for the proxy. The configured `API_KEY` is used only for management/provisioning in this flow,
never for assessment inference. There is no fallback to shared credentials. The caller's
user/team/key policy must allow `/v1/systemone` and the Jev alias. Keys never reach the CLI.
`LITELLM.DECISION_TIMEOUT_SECONDS` is a positive integer (default 120) bounding the buffered
assessment request. The recommendation API, catalog, ranking, and assessment parsing are unchanged.
Missing verified identity or failed provisioning returns a sanitized 503; disabled identities
return 403. Failed inference requests or malformed assessments return a sanitized 502; disabled
current models return 204 without inference, and Axon session authentication remains required.

There is no direct OpenRouter client or credential requirement in the backend. Remove the old
`OPENROUTER` block from private `config.json` files and restart the backend after deployment.
Provider credentials and routing now belong to LiteLLM. A Jev deployment configured as
`openrouter/typesafe/jev-1.14` still uses OpenRouter upstream; removing that dependency entirely
requires a supported alternative Jev provider configured in LiteLLM.

### Backend service logs and OpenTelemetry

Axon's backend can use the same collector and structured-log infrastructure as Vortex services,
without depending on Vortex. This is **independent of** `CLI_CLIENT_CONFIG.TELEMETRY` and its
client-ingestion proxy: enabling backend observability does not enable CLI exports or vice versa.
The existing recommender telemetry shares the backend's providers rather than creating a second pipeline.

The template defaults to JSON logs and **disabled export**. For a Vortex-style in-cluster collector,
set the following in the backend's private `config.json` (replace the collector hostname):

```json
"LOG_LEVEL": "INFO",
"LOG_FORMAT": "json",
"ACCESS_LOG": true,
"OPEN_TELEMETRY": {
  "ENABLED": true,
  "SERVICE_NAME": "axon-backend",
  "ENDPOINT": "http://YOUR_EXISTING_COLLECTOR:4317",
  "PROTOCOL": "grpc",
  "HEADERS": {},
  "METRICS_ENABLED": true,
  "METRICS_EXPORT_INTERVAL_MILLIS": 10000,
  "SAMPLING_RATE": 0.1,
  "HTTPX_ENABLED": true,
  "ASYNCPG_ENABLED": true,
  "EVENT_LOOP_MONITORING": true,
  "EVENT_LOOP_MONITOR_INTERVAL": 0.1,
  "EVENT_LOOP_MONITOR_BLOCKING_THRESHOLD": 0.05
}
```

- **Transport:** `grpc` takes an HTTP(S) origin, normally port **4317**, with no path.
  `http/protobuf` takes a collector base URL, normally port **4318**; `/v1/traces` and `/v1/metrics`
  are appended. Use the same collector receiver as your existing deployment. HTTP is plaintext
  for private networks; HTTPS uses TLS and certificate verification. Optional `HEADERS` are
  server-only collector authentication metadata, never published to clients. No network destination
  is inferred from Vortex or committed to the template.
- **Traces:** streaming-aware server spans cover API routes, mounted LiteLLM proxies, and frontend
  requests. Every request starts a new root trace: an incoming W3C `traceparent` is recorded only as
  a span link, so callers cannot choose trace IDs or force sampling. HTTPX propagates the backend's
  trace context downstream. HTTPX and asyncpg automatically create child spans for auth/LiteLLM HTTP
  calls and PostgreSQL. Outgoing HTTP spans use names such as `GET auth-service.internal` and retain
  sanitized `http.url` / `url.full` values (scheme, host, port, and path only). URL userinfo, query
  strings, and fragments are removed; resource IDs or other sensitive values in paths are retained.
  HTTP and database destination host/port attributes include both legacy `net.peer.*` and modern
  `server.*` aliases so dependency views work with either semantic-convention mode. PostgreSQL
  system/database names likewise retain both schema aliases; SQL and parameters remain excluded.
  Instrumentation remains limited to HTTPX and asyncpg. `SAMPLING_RATE` is 0–1 and applies to every
  request. This is head sampling, not Vortex's optional error promotion.
- **Metrics:** `http.server.request.duration` (seconds, including full response streaming),
  `http.server.active_requests`, HTTPX client duration, and the existing `axon.recommender.*`
  instruments. Histograms expose request counts as well as latency. Route labels are templates,
  not raw paths or IDs. `METRICS_ENABLED: false` disables metric export and the loop monitor while
  retaining traces. Metric export intervals must be 1,000–300,000 ms.
- **Event loop:** optional `asyncio.eventloop.lag`, `max_lag`, `active_tasks`, `utilization`, and
  `blocking_events` match Vortex's instrument names. Intervals/thresholds are seconds (0.01–60).
  `max_lag` is the worst lag since the previous metric collection; `active_tasks` refreshes once a second.
  Utilization is a scheduling-lag estimate, **not CPU utilization**. No stack capture or py-spy is run.
- **Exception details:** unhandled request exceptions and failed recommender operations record standard
  `exception` events with the actual class, a redacted message (up to 1,024 characters), and stack-frame
  locations (up to 20 frames / 4,096 characters). Source-code lines and locals are not recorded.
  The span carries `error.type` and a redacted status description. Dependency exception events receive
  the same filtering at export; missing/generic `error.type` values are populated from `exception.type`.
  HTTP 5xx responses without exceptions use the status code and an `HTTP <status>` description instead
  of inventing an exception. Intentional cancellations/disconnects remain non-error spans.
- **Privacy:** generic service spans/metrics do not capture request/response bodies, headers, raw
  query strings, URL userinfo/fragments, or SQL text/parameters. Incoming request spans and metric
  route labels use templates, while outgoing HTTP trace URLs retain the full encoded path, including
  resource IDs. Dependency attributes are filtered again at export, including environment-enabled
  HTTP header capture. Exception text uses best-effort
  redaction for URLs, authorization/cookies, credential fields, known token formats, emails, SQL,
  and labeled payload/prompt fields; arbitrary unlabeled sensitive text cannot be guaranteed safe.
  Do not include credentials or request content in exception messages. Recommender operations retain
  their existing controlled metadata and verified identity attribution. See
  [product telemetry](../cli/src/harnesses/pi/telemetry/docs/product-telemetry.md).

**Logs** are JSON on the app's console stream, collected by the existing log agent; they are not
sent through an OTel log exporter. Fields match Vortex: `version: "v2"`, `timestamp`, `loglevel`,
`message`, `logtype`, `service_name`, `branchname`, `current_tag`, `host`, `request_id`, `trace_id`,
`span_id`, and `traceback`. Access logs also contain method, route template, status, duration,
completion, and error type. JSON exception diagnostics contain frame locations/type only, not
exception values, source lines, or locals. Trace/span IDs are snapshotted from the **current** span
for every log record, so nested operations restore their parent correctly.

All HTTP responses that pass through response-start middleware receive `X-Request-ID`; safe
caller IDs are reused, invalid IDs become UUIDs, and LiteLLM diagnostics/upstream requests reuse
the same ID. Correlation and sanitized access logs work even with OTel disabled. Native Uvicorn
access lines are suppressed to avoid logging raw paths/queries or duplicate access records.
`ACCESS_LOG: false` disables the replacement access log. Existing app/deployment handlers are
respected, the root/HTTP client log level is not enabled, and Uvicorn's console errors use JSON
when configured. `LOG_FORMAT: "text"` selects the simpler development formatter.

Set `RELEASE_TAG`, `GIT_BRANCH`, and `ENVIRONMENT` in deployment for release/branch/environment
metadata. Traces/metrics carry `service.name`, `service.version`, and a worker-specific instance ID.
Search the existing log UI for `service_name=axon-backend`, and trace/metric UIs for
`service.name=axon-backend` (some backends normalize the label to `service_name`). The collector must
already have a route to your trace/metric backend and the log agent must ingest the console JSON.

FastAPI's separate native telemetry/automatic environment-based exporters are explicitly disabled
so they cannot create a second pipeline or capture raw exception details.
Providers and dependency wrappers start inside each worker's lifespan, before database/client
initialization, and are flushed/closed after dependencies stop, including on failed startup.
The event-loop task is cancelled on shutdown. Process-global OTel providers are not replaced;
only one live backend application per worker owns the HTTPX/asyncpg wrappers. Restart the backend
after configuration changes. Existing OTLP/HTTP configurations continue to work; set `PROTOCOL`
explicitly when switching to the Vortex gRPC receiver.

### Backend Sentry error reporting

The backend uses `sentry-sdk==2.74.0` directly, following Vortex's FastAPI/Starlette
and logging integration pattern. This is independent of OpenTelemetry and CLI telemetry.
Configure the backend's private `config.json` and restart:

```json
"SENTRY": {
  "DSN": "https://YOUR_PUBLIC_KEY@YOUR_SENTRY_HOST/PROJECT_ID",
  "ENVIRONMENT": "production",
  "SERVICE_NAME": "axon-backend",
  "CAPTURE_WARNING": false
}
```

- A missing section or empty `DSN` disables Sentry; the template is disabled.
  `SENTRY_DSN` and `SENTRY_ENVIRONMENT` environment variables do not override JSON.
  Enabled settings are validated at startup without printing the DSN.
- Unhandled API/streaming exceptions and ERROR-or-higher logs become issues.
  `CAPTURE_WARNING: true` also turns WARNING logs into issues; INFO logs remain
  redacted breadcrumbs. `app.access` and `uvicorn.access` logs are always breadcrumb-only
  so failed requests do not generate duplicate access-log issues. Normal handled 4xx
  errors are not reported.
- Events carry the configured `service_name` tag and environment (default `Local`).
  Release metadata comes from deployment `RELEASE_TAG`, falling back to `dev-local`.
  Request errors carry a `request_id` tag when available. Validated OpenTelemetry IDs
  are attached as `otel_trace_id` / `otel_span_id` tags to link issues to backend traces
  without another tracing pipeline. Original exception/log snapshots take precedence
  over the current span, including after request cleanup; untraced snapshots never
  acquire an unrelated current trace. Endpoint names are used for transaction grouping,
  not raw request paths.
- Unlike Vortex's PII-enabled web setup, Axon disables automatic user, cookie, header,
  query, body, AI-input/output, SQL-data, local-variable, and source-context capture
  using the SDK's `data_collection` settings. The send hook also drops request details
  other than the HTTP method, user/log extras, log parameters, and source lines.
  Log/exception messages use the same best-effort redaction as backend traces; do not
  put arbitrary unlabeled secrets or request content into messages.
- Exceptions with `sentry_raise = False`, cancellations, and client disconnects are
  discarded. Sentry performance tracing, outbound trace propagation, automatic
  HTTP/DB/AI integrations, and its separate logs product are disabled; OpenTelemetry
  continues to own backend tracing. Escaping startup/shutdown failures are explicitly
  captured after dependency cleanup and before the final two-second flush. Reporting
  or flush failures never mask the original application error or break successful shutdown.

These settings and the DSN stay backend-only and are never included in CLI configuration.

### Storage architecture and S3 settings

`app/clients/s3.py` owns reusable SDK transport operations and connection cleanup;
`app/clients/cloudfront.py` signs download URLs locally with a key parsed once per signer.
`app/listeners/storage.py` initializes separate release and session S3 clients/services for each
application worker and closes their pools on shutdown or failed startup. Services receive injected
clients, so tests and standalone tools do not need to patch SDK construction. Session-only bucket
safety checks and bounded payload validation live in `services/sessions/bucket_policy.py` and
`services/sessions/integrity.py`; they are not generic S3 defaults.

Session backups are enabled **only** by `"ENABLED": true` inside `SESSION_BACKUPS` in backend `config.json` (omitted/`false` disables them). `SESSION_BACKUPS.ENABLED` accepts only JSON booleans; strings, numbers, and null are rejected. Environment variables cannot override this policy. Configure private storage first and restart after changing the flag. Managed Pi clients follow the authenticated backend policy automatically; users cannot enable, disable, or pause backups through the CLI or Pi. Notify users that enabled backups include complete sensitive session transcripts.

Both `CLI_RELEASES` and `SESSION_BACKUPS` use the same nested `S3` configuration:

```json
"S3": {
  "BUCKET": "your-private-bucket",
  "REGION": "ap-south-1",
  "ENDPOINT_URL": null,
  "CREDENTIALS": {},
  "CONNECT_TIMEOUT_SECONDS": 5,
  "READ_TIMEOUT_SECONDS": 10,
  "MAX_RETRIES": 1
}
```

`CREDENTIALS: {}` or `CREDENTIALS: {"ACCESS_KEY_ID": "", "SECRET_ACCESS_KEY": ""}` uses the AWS
default credential chain, preferably short-lived role credentials. Paired empty strings are treated
as unset; partial credentials, whitespace-only values, or a session token without keys are rejected.
For a separately credentialed bucket, private JSON can supply paired `ACCESS_KEY_ID` and
`SECRET_ACCESS_KEY`, plus an optional `SESSION_TOKEN`, inside `S3.CREDENTIALS`. `ENDPOINT_URL` is
optional and must be an HTTPS origin without credentials, query, fragment or path. Timeout values
are integers from 1–300 seconds. `MAX_RETRIES` is 0–10 **additional** attempts; `null` keeps SDK/environment
retry defaults. The template preserves release defaults of 60/60 seconds and SDK retries, versus
session defaults of 5/10 seconds and one retry. `KEY_PREFIX`, URL lifetimes and safety settings stay
at feature level. Neither section inherits the other section’s credentials or bucket policy.

**Migrating an existing private config:** move release `BUCKET`/`REGION` into `CLI_RELEASES.S3`.
For sessions, move `AWS_BUCKET_NAME`/`AWS_REGION` into `SESSION_BACKUPS.S3` as `BUCKET`/`REGION`;
move credential keys into `S3.CREDENTIALS` and any former `CREDENTIALS.ENDPOINT_URL` into
`S3.ENDPOINT_URL`. The old layout is not accepted for enabled storage. Leave real credentials in
the ignored `config.json`, not the template, and restart after changes.

See [session storage and reconciliation](../../docs/session-backup-and-restore.md#6-private-object-storage-configuration)
for private/create-only bucket requirements and operator tools.

### CLI releases (macOS arm64 and x64)

Copy the `CLI_RELEASES` section from `config_template.json` into the ignored `config.json`. The checked-in example is **disabled**, with placeholder bucket, signing credentials, and hashes. Set a private `S3.BUCKET`, `S3.REGION`, an immutable `KEY_PREFIX`, a random `UPLOAD_AUTH_KEY` of at least 32 characters, CloudFront `DISTRIBUTION_URL`, trusted `KEY_PAIR_ID` and RSA `PRIVATE_KEY` (PEM with newlines represented as JSON `\\n`). Under `VERSIONS`, key each version by release target (`darwin-arm64`, `darwin-x64`), each with its `s3_key` (ending in `/axon-<target>.gz`), compressed `archive_sha256`, and decompressed `binary_sha256`; paste the entry `release:prepare-s3` generates. `darwin-arm64` is required for every version. A flat entry with `s3_key` and hashes directly under the version is still accepted as the `darwin-arm64` asset of a release from before x64 support, and serves no x64 binary. Configure `LATEST_VERSION` to reference an already published version (leave it empty while staging the very first release; public `latest` returns 503 until promotion). Set `ENABLED` to `true` only after real values are provided. The server validates enabled settings at startup. Settings are cached: **restart the backend** after staging a version or promoting `LATEST_VERSION`.

The private bucket should permit origin reads only through CloudFront Origin Access Control, and allow backend role `s3:PutObject` for the dedicated `cli/releases/` prefix (plus `s3:GetObject` only if internal direct GET signing is required). Enable bucket versioning / protect published keys against deletion. Allow the CloudFront trusted key group to verify signed URLs. Use short-lived AWS role credentials (default AWS credential chain); do **not** put AWS access keys, the upload secret, or the CloudFront private key into `install.sh`, checked-in config, frontend assets, or CLI builds. Anyone who can reach the public endpoint can obtain a short-lived download URL; the upload signer is secret-protected.

`POST /api/v1/cli/releases/uploads/presign` requires `Authorization: Bearer <UPLOAD_AUTH_KEY>` and JSON `{ "version": "0.2.0", "target": "darwin-x64" }` (`target` defaults to `darwin-arm64`). It signs **only** that preconfigured version and target's S3 key, returning `url`, `headers`, and `expires_in`. Send every returned header on PUT; the signed SHA-256 checksum makes S3 validate the bytes and `If-None-Match: *` refuses overwrites. Never log or share the URL. `GET /api/v1/cli/releases/latest/VERSION` and `GET /api/v1/cli/releases/<version>/checksums-<target>.txt` are public, and `/<version>/axon-<target>.gz` returns an uncached 302 to CloudFront; a target missing from that version returns 404. `GET /<version>/checksums.txt` keeps serving exactly the `darwin-arm64` hashes, because launchers released before x64 support read only that file. Upload and verify the new release **before** moving `LATEST_VERSION`. See [the manual publishing procedure](../cli/README.md#releasing).

Checksums obtained from the same backend detect corruption and mismatch, not compromise of that backend. Stronger independent artifact authentication would require a separately signed update manifest.

A missing asset under `/assets/` and an unknown path under `/api/` both return a plain-text 404 instead of `index.html`. FastAPI handles other HTTP exceptions with its normal status codes and response bodies; Vortex's legacy error envelope and status remapping are no longer installed. Vortex itself is not installed; Axon's backend-owned correlation, structured logging, optional Sentry, and OpenTelemetry integrations are described above.

`FRONTEND_DIR` in `config.json` points at the build (default `static/`, relative to this directory). When it is absent the service starts normally and serves the API only — which is the usual local setup, where `vite dev` serves the console on port 8010 and proxies `/api` here.

To serve the console locally from this service instead:

```bash
bun run build:frontend                 # from the repository root
cp -R ../frontend/dist ./static
```

`static/` is git-ignored; the Docker build populates it.

## Docker

The image builds the frontend and embeds it, so **the build context is the repository root**, not this directory:

```bash
docker build -t axon-backend .
```

The shared Python base stage defaults to the private bare Wolfi base `831059512818.dkr.ecr.ap-south-1.amazonaws.com/wolfi:20261023` (the same base as `deputydev-extension-backend`). Internal builds do not need to pass `BASE_IMAGE`, but the build runner must have ECR pull permissions and log in before building:

```bash
aws ecr get-login-password --region ap-south-1 | \
  docker login --username AWS --password-stdin 831059512818.dkr.ecr.ap-south-1.amazonaws.com
```

Direct Docker builds fail if the selected base cannot be pulled; the Dockerfile does not automatically fall back.

### Public builds (no private registry access)

Use the public Wolfi base explicitly; no AWS credentials are required:

```bash
docker build \
  --build-arg BASE_IMAGE=cgr.dev/chainguard/wolfi-base:latest \
  -t axon-backend .
```

The builder and runtime inherit the selected image and shared Python setup. Neither base ships Python: both install Wolfi's `python-3.14` package, intentionally unpinned so every build gets the latest patched 3.14 release, and the build fails fast if the interpreter or its core shared libraries are broken. The frontend stage remains `node:24-alpine`.

### Optional private-first fallback wrapper

`sh scripts/build-backend-image.sh -t axon-backend` (or `bun run build:backend-image`) attempts to pull the private base first and selects the public base if that pull fails. Run it after ECR login to enable private access. Pass Docker build flags without a build-context argument; the script supplies the repository root. A later build failure is not retried with another base.

The Python dependencies resolve from PyPI; no Bitbucket SSH forwarding is required.

The build assumes it can reach npm, PyPI, and GitHub over untampered TLS. On a developer machine behind a TLS-intercepting proxy it will fail with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` or `invalid peer certificate: UnknownIssuer`; build from a network without interception.

### Stage layout

The image has a frontend stage, a shared Python base, a dependency builder, and a runtime stage. Wolfi uses glibc, allowing native Python dependencies such as asyncpg, cryptography, uvloop, and httptools to use prebuilt manylinux wheels instead of requiring Alpine/musl source builds. The builder copies `uv` from its version-pinned container image and installs locked dependencies without adding a compiler toolchain; neither `uv` nor the Node toolchain is copied into runtime.

The frontend stage runs on `$BUILDPLATFORM` (natively), because its output is architecture-independent; pinning it to `linux/amd64` would run the whole Node toolchain under QEMU on an Apple Silicon machine. The Python stages stay on `linux/amd64` to match the deployment target, so they *are* emulated locally and are correspondingly slower. Node exists only in the frontend stage; the runtime image gets the built bundle and no JavaScript toolchain.

The service directory is fixed at `/home/ubuntu/1mg/axon-backend`, and the runtime user is `app-user:app-group` (UID/GID 1001). Application files are copied with that ownership, and the logs directory is created writable without recursively changing ownership. The default command is `./deployment/run_service.sh`, which loads process settings from `config.json` and execs Uvicorn. Deployment commands can override this `CMD`.

### Database migrations inside a pod

Deployment must provide the **real dbmate binary** on the migration container's `PATH`; the application Dockerfile does not install it. Inject `DATABASE_URL` securely from the same database credentials used by `config.json` (URL-encode credentials and include the required PostgreSQL TLS options). dbmate does not read `config.json`.

Run migrations once per deployment, before starting application workers:

```sh
# In the backend working directory; DATABASE_URL must already be exported:
./deployment/run_migrations.sh
# Inspect applied/pending versions:
./deployment/run_migrations.sh status
# Roll back only the latest migration, after reviewing its cleanup requirements:
./deployment/run_migrations.sh down
```

The wrapper invokes `dbmate --migrations-dir <backend>/db/migrations --no-dump-schema migrate` by default. The database must already exist; pass `up` instead if dbmate should create a fresh database and the database role has permission. The migration directory is resolved relative to the script, so callers need not rely on the current working directory. Schema dumping is disabled, so deployment neither needs `pg_dump` nor rewrites `db/schema.sql`.

Use dbmate's default **`schema_migrations`** ledger; do not override `DBMATE_MIGRATIONS_TABLE`. `META_HARNESS_` prefixes apply to application tables, indexes, and constraints, not migration tracking. Re-running migrations skips recorded versions. Each migration and its ledger update are transactional. Use a single deployment migration job; do not run separate migration mechanisms against the same tables.

The former no-op `dbmate.py` and custom Python migration runner have been removed. Replace any old `python3 dbmate.py ...` init command with `./deployment/run_migrations.sh` (or an equivalent real dbmate invocation); deployment manifests are managed outside this repository. Session ownership stores the verified auth-service `user_id` as `owner_user_id`, a scalar `BIGINT`; no local auth-service tables or foreign keys are required. See [migration safety](../../docs/session-backup-and-restore.md#5-database-and-migration-safety).

## Commands

```bash
make install       # create/update .venv from uv.lock
make lock          # update uv.lock
make lint          # run Ruff linting
make format        # apply Ruff lint and formatting fixes
make format-check  # verify Ruff formatting
make test          # run pytest once tests exist
make check         # format-check, lint, and test
make pre-commit    # run every pre-commit hook
```
