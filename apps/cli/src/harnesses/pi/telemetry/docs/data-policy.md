# Data policy

## Managed policy and user notice

On authenticated online non-administrative Axon/Pi launches, including scripted modes, accepted backend
organization telemetry policy controls enablement, sampling, interval, and log/trace batching. A backend enable policy
has **no supported local opt-out** via `PI_ORG_OTEL_ENABLED`, samplers, exporters, CLI flags, or Pi
settings. The decision applies to both Pi and launcher product observations, including buffered startup
events and shutdown flushing. It is separate from upstream Pi's `PI_TELEMETRY`. Backend disablement
also wins. Explicit offline disables export and skips config; help/administrative exemptions remain.

Without accepted policy, Pi can use environment exporters and local disablement; launcher product
telemetry remains managed-only. Policy is best-effort and invocation-local, never persisted or refreshed
on `/reload`. Missing/invalid/unavailable policy does not guarantee export. Deploy updated clients and
notify users before relying on the new precedence; older clients retain local managed overrides.

## Attribution

Every record carries `user.id` and `pi.identity.source`. In **environment fallback**, raw effective Git email is used for both `user.id` and `user.email` when available; otherwise `user.id` is a random installation UUID and `user.email` is absent. No name is automatically read from Git.

In **managed proxy mode**, the extension does not read Git email. It sends a placeholder identity (`user.id=managed`, `pi.identity.source=axon_auth`), and the backend overwrites resource and record/datapoint identity with verified auth-service data before forwarding. `user.id` is the required authenticated user ID; `user.email`, optional `user.name`, and `axon.user_id` come from that same authenticated session. Client-supplied `user.*` and `enduser.*` attributes are removed, including identity fields on span events/links and metric exemplars. Missing verified identity fails closed.

The saved session is used only as the backend request Authorization header, never as an OTEL attribute. Exporter response rotation is compare-and-swap persisted without overwriting newer logins. Verified email/name are personal data: restrict collector access and retention. Authentication establishes attribution, not the truth of caller-supplied usage/cost measurements.

Identity is duplicated as a metric datapoint attribute because some metrics backends do not expose resource attributes as queryable labels. This intentionally creates one metric series per user and must be covered by organization retention and access policy.

## Repository identity

`pi.repo.slug` is derived from the `origin` remote and normalized to `host/org/repo` (lowercase host; scheme, port, embedded credentials, and `.git` removed; GitLab subgroups kept). Local paths, `file:` remotes, and repositories without an `origin` produce no slug. The raw remote URL is never exported.

The slug names private repositories and self-hosted Git hosts. It is present on spans, logs, and activity metrics (sessions, interactions, runs, turns, waits, inputs, interventions) but deliberately not on token, cost, LLM, or tool metrics, which already carry provider, model, or tool dimensions.

`pi.session.parent_id` is recorded when pi was started from another pi session's tool shell (pi injects `PI_SESSION_ID` into tool environments), so subagent activity can be joined to its parent.

## Never collected

Everything in this list holds unless the backend turns on the managed content policy described
under [Content capture](#content-capture-managed-opt-in). Without that policy none of it is read
for export.

- prompt, completion, or system-prompt text;
- image data;
- file contents, tool argument values/payloads, or successful tool results (failed results contribute only the bounded, redacted excerpt described under Errors);
- shell executable names or command summaries;
- provider request payload contents or raw provider stream data;
- request or environment headers;
- credentials and environment values;
- full session file paths;
- raw Git remote URLs;
- extension or tool file paths (only `builtin`/`sdk`/`extension` and the scope are exported);
- stack traces.

The extension measures prompt length, image count, context-window token counts, tool-input size, and tool-output text length and image count without retaining those payloads. Image bytes are never read. To flag a compacted request context, the `context` hook reads only each message's role (looking for a compaction summary); message content is never read or kept. To time the first streamed chunk, `message_update` checks only a delta's event type and whether it is empty.

## Content capture (managed opt-in)

`CLI_CLIENT_CONFIG.TELEMETRY.CAPTURE_CONTENT` on the backend turns this on; there is no local
switch, and environment-fallback (unmanaged) telemetry never captures content. With it on, the
extension adds:

| Span | Attribute | Content |
|---|---|---|
| `invoke_agent pi` | `gen_ai.input.messages` | The prompt (or the message an extension sent), as OTel GenAI message JSON |
| `invoke_agent pi` | `gen_ai.output.messages` | The last assistant text of the interaction |
| `execute_tool {name}` | `gen_ai.tool.call.arguments` | The tool's arguments as JSON |
| `execute_tool {name}` | `gen_ai.tool.call.result` | The text of the tool's result (images become `[image]`) |
| `pi.session.compaction` | `gen_ai.output.messages` | The summary that replaced the compacted history |

Each value is cut to 32,000 characters before any pattern runs over it, then passes credential
redaction: private keys, credentials in URLs, bearer tokens, `key=value`/`"key": value` secrets,
and opaque tokens (`sk-…`, Langfuse public keys, GitHub/Slack tokens, AWS access keys, JWTs). Paths
and whitespace are kept, unlike error excerpts. Redaction is best-effort pattern matching.
Message text (prompt, answer, compaction summary) also drops control characters such as terminal
escapes, so its JSON always fits the span attribute limit instead of being cut mid-document. Trace
batches are sent as requests of at most 1 MiB uncompressed, so large content never gets a whole
batch rejected.

The backend proxy forwards these spans to Langfuse and, unless `PROXY.FORWARD_CONTENT` is set,
removes the content attributes from the copy it sends to the collector. Batches of 1 KiB or more
travel gzip-compressed.

`axon.observation.parent_id` (on tool spans) and `AXON_TRACEPARENT` (a W3C traceparent in the
environment of a running tool, so a subagent continues the trace) carry span ids only.

## Paths

Paths inside `ctx.cwd` are converted to slash-separated project-relative paths. Paths outside the project become `<external>/<basename>`. Home and project prefixes inside free-form summaries become `<home>` and `<project>` (home is resolved through `os.homedir()`, so Windows profiles are covered).

## Shell commands

Agent `bash`/`powershell` arguments and user `!` commands export only the original character count, never executable names or summaries. This is not process execution instrumentation. For a confirmed native shell result only (Pi's built-in `bash`/`powershell`, or Axon's `terminal-permissions` wrapper that delegates to them, identified by its extension file), typed `structuredContent.exit_code` and `wall_time_seconds` are retained; similarly named custom-tool fields are not trusted as process metadata.

## Tools

| Tool | Exported input summary |
|---|---|
| `read`, `write`, `edit`, `ls` | Serialized input character count and sanitized path |
| `find`, `grep` | Serialized input character count, sanitized path, pattern length |
| `bash`, `powershell` | Serialized input character count and command length |
| Unknown/custom | Serialized input character count and up to 20 sorted top-level key names; no values |

Every tool span carries result text length and image count plus bounded provenance class/scope. Finalized top-level transcript result usage becomes `pi.usage.source=tool` metrics once, including Pi's nested usage aggregate; execution events do not duplicate it. Successful tool results are never inspected or exported. Genuine failures receive `error.type=tool_execution_error`, a bounded `pi.tool.error.kind`, and a redacted excerpt of the failing result's text (see Errors). Cancellation established by `ctx.signal` is an aborted outcome without an invented execution exception.

## Errors

Failure text is exported only for failures, only as a redacted excerpt, on the failing span (`error.message`, status message, and an `exception` event) and its exception log (`exception.message` on `gen_ai.client.inference.exception` and `gen_ai.execute_tool.exception`):

- provider failures: up to 256 characters of Pi's provider error text, also copied onto the failed turn, run, and interaction;
- tool failures: up to 200 characters of the failing result's text, the tail for shell tools (where the exit/timeout status is) and the head otherwise. This can include fragments of command output, file names, or error messages from MCP servers;
- native compaction failures: up to 200 characters of Pi's compaction error text.

At most a 4,000-character window is read from the relevant end of the text; it is stripped of terminal escapes and passed through the redaction below plus removal of well-known opaque tokens (`sk-…`, GitHub/Slack tokens, AWS access keys, JWTs) and any unbroken 40+ character key-like run, before truncation. Cancellation and instrumentation closure do not invent client exceptions. Stack traces are excluded. Redaction handles bearer tokens, credential URLs, common assignments/flags including quoted JSON keys and escaped quoted values, private keys, and home/project/absolute path prefixes. This remains best-effort pattern matching, not a proof that arbitrary errors are free of sensitive text. Treat error excerpts as potentially sensitive operational data covered by collector access and retention policy. Export-failure diagnostics written to stderr (never in TUI mode) include a sanitized, 200-character error cause.

## Product operations

Axon extensions and the launcher emit allowlisted recommender stages/outcomes, numeric task
assessment and confidence scores, selected model/rank, controlled policy/CLI versions, backup
and restore stage outcomes/durations/byte counts, startup timings, auth/config health and update
results. No feedback is collected. Recommendation explanation text, task prompts, session names,
archive paths, signed URLs, login URLs, credentials and raw exception text are excluded. Numeric
observations and recommendation/session IDs are not metric labels. See [Product telemetry](product-telemetry.md).

## Terminal

`terminal.type` is derived from well-known terminal variables (`TERM_PROGRAM`, `TERMINAL_EMULATOR`, `WT_SESSION`, `TMUX`, `SSH_CONNECTION`, and similar) and mapped to a fixed allowlist. Environment values themselves, window/session identifiers, and unrecognized program names are never exported; unknown terminals become `other`.

`axon.launch.host` reports which app started Axon (`t3code`, `paseo`, `orca`, `herdr`, `ghostex`, `rex`, or `direct`). It checks only whether `T3CODE_THREAD_ID`, `T3_PI_MCP_EXTENSION_PATH`, `PASEO_AGENT_ID`, `ORCA_WORKTREE_PATH`, `ORCA_ROOT_PATH`, `HERDR_ENV`, `HERDR_PANE_ID`, `GHOSTEX_SESSION_ID`, `REX_BLOCK`, or `REX_SERVER` is set; their values, and host credentials such as `T3_MCP_BEARER_TOKEN`, `GHOSTEX_SESSION_TOKEN`, and `ORCA_BITBUCKET_*`, are never read or exported.

## Operational identifiers

Session IDs, parent session IDs, recommendation IDs, tool call IDs, trace IDs, provider request IDs, and provider response IDs appear only on traces/logs, not metric dimensions. Model, provider, tool name, tool source, usage source, thinking level, terminal type, launch host, outcome, mode, repository slug (activity and session-summary metrics only), and user ID are metric dimensions.
