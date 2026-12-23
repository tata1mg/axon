# Telemetry schema

Schema version: 5 (GenAI development conventions from `open-telemetry/semantic-conventions-genai` v0.1.0, pinned Pi 1.11.0 lifecycle attribution).

This schema adopts the supplied development conventions; their names are not a promise of stable upstream semantics.

## Resource attributes

| Attribute | Description |
|---|---|
| `service.name` | Managed service name, default `pi-coding-agent` |
| `service.version` | Extension version embedded when Axon builds the standalone bundle |
| `service.instance.id` | Per-process random instance ID |
| `user.id` | Managed: auth user ID or verified email; env fallback: Git email or installation UUID |
| `user.email` | Managed: verified auth email; env fallback: raw effective Git email when available |
| `user.name` | Optional verified auth-service name, managed mode only |
| `axon.user_id` | Authenticated user ID, managed mode only |
| `pi.identity.source` | `axon_auth`, `git_email`, or `installation_id` |
| `pi.extension.name` | `pi-org-telemetry` |
| `pi.extension.version` | Extension version |
| `axon.cli.version` | CLI build version supplied by the managed launcher |
| `pi.version` | pi version, when pi can be imported at runtime |
| `os.type` | `darwin`, `linux`, `windows`, ... |
| `host.arch` | `amd64`, `arm64`, ... |
| `process.runtime.name` | `node` or `bun` |
| `process.runtime.version` | Runtime version |
| `terminal.type` | Bounded host classification: `vscode`, `cursor`, `windsurf`, `zed`, `jetbrains`, `iterm`, `apple_terminal`, `ghostty`, `warp`, `wezterm`, `kitty`, `alacritty`, `hyper`, `windows_terminal`, `tmux`, `screen`, `ssh`, `other`, or `none` (non-TTY) |
| `axon.launch.host` | App that started Axon: `t3code`, `paseo`, `orca`, `herdr`, `ghostex`, `rex`, or `direct` (a plain terminal, script, or CI). Detected from the presence of each host's launch variables; when hosts nest, the innermost wins (agent hosts, then herdr, then the Ghostex or Rex terminal). Subagents inherit the parent's value |
| `axon.workflow.name` | Workflow tag from `AXON_WORKFLOW`, trimmed and lowercased; kept only when it matches `^[a-z0-9][a-z0-9._-]{0,63}$`. Absent for ordinary launches |
| `axon.safehouse` | `enabled` when the Axon-launched Pi process runs inside Axon Safehouse, `disabled` when Axon launched it without Safehouse (opt-out or backend policy). Absent outside Axon. Launcher product events carry the same value once the Safehouse decision is known |

## Common span and log attributes

| Attribute | Description |
|---|---|
| `user.id`, `user.email`, `pi.identity.source` | Duplicated from the resource for backends that do not index resource attributes |
| `terminal.type` | Duplicated from the resource on every span, log, and metric point; constant per process, so it adds no per-process series |
| `axon.launch.host` | Duplicated from the resource on every span, log, and metric point; constant per process, so it splits every Pi metric by launching app without adding per-process series |
| `axon.workflow.name` | Duplicated from the resource on every span, log, and metric point (Pi and launcher product events) when set; constant per process. Use stable workflow names, never run IDs or branch names, or every run becomes a new series |
| `axon.safehouse` | Duplicated from the resource on every span, log, and metric point when set; constant per process, so it splits every Pi metric by sandbox on/off without adding per-process series |
| `session.id` | Current pi session ID |
| `gen_ai.conversation.id` | Current pi session ID |
| `pi.session.parent_id` | Parent pi session ID when this process was spawned from another pi session's tool (subagents) |
| `pi.project.name` | Working-directory basename |
| `pi.repo.slug` | `host/org/repo` from the `origin` remote, credentials and ports removed; absent without a remote |
| `pi.mode` | `tui`, `rpc`, `json`, or `print` |

## Spans

| Span | Kind | Parent | Purpose |
|---|---|---|---|
| `invoke_agent pi` | INTERNAL | Root; for a subagent, the parent process's `execute_tool` span (`AXON_TRACEPARENT`) | One submitted interaction through `agent_settled`; `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name=pi`. When usage was recorded, carries interaction totals over every usage source: `gen_ai.usage.input_tokens` (inclusive), `gen_ai.usage.output_tokens`, and `pi.cost.usd` |
| `pi.agent.run` | INTERNAL | `invoke_agent pi` | One low-level run; repeats may be retries or automatic continuations |
| `pi.turn` | INTERNAL | `pi.agent.run` | One assistant response and its tool calls; no usage attributes (they are on the child inference span) |
| `chat {model}` / `generate_content {model}` | CLIENT | Active turn/run/interaction | Correlated foreground provider request through finalized assistant message |
| `pi.assistant.lifecycle` | INTERNAL | Active turn/run/interaction | Transcript lifecycle when provider request attribution is missing or ambiguous; no invented operation |
| `execute_tool {name}` | INTERNAL | Active turn or parent tool | One execution, parallel-safe by call ID; `gen_ai.operation.name=execute_tool` |
| `pi.user.wait` | INTERNAL | Active turn/run/interaction | Time blocked on extension UI |
| `pi.session.compaction` | INTERNAL | Active interaction or root | Manual, threshold, or overflow compaction; failures carry `pi.compaction.error.kind` (inference class for native failures, bounded product reason for Axon's configured compaction) and a redacted `error.message` |
| `pi.session` | INTERNAL | Root | Session summary created at session end with the session's start time; carries the totals below. Subject to trace sampling |

User-prompt and extension-triggered custom-message runs both start interactions.
`pi.prompt.length` and `pi.prompt.image_count` are recorded only for user-prompt runs;
custom-message content is never inspected or exported.

Only transcript-owned assistant messages open inference slots. Provider-only warming does not create inference spans or count usage. Known Google APIs use `generate_content`; the known chat APIs use `chat`. Unknown APIs or overlapping request hooks retain custom lifecycle attribution.

### Interaction failure attributes

`invoke_agent pi` always carries `pi.interaction.inference_calls`, `pi.interaction.tool_calls` (top-level), `pi.interaction.llm_errors`, and `pi.interaction.tool_errors` (top-level). When the interaction, run, or turn fails (`pi.stop_reason=error`), it keeps `error.type=agent_error` and adds:

| Attribute | Description |
|---|---|
| `pi.failure.source` | `llm` when an inference failure ended it, else `agent` (Pi reported a run failure without an inference slot) |
| `pi.failure.kind` | The inference `error.type` above, or `agent_error` when unknown |
| `error.message` | The same redacted excerpt as the failing inference span; also the status message |

### Inference / assistant lifecycle attributes

| Attribute | Description |
|---|---|
| `gen_ai.provider.name`, `gen_ai.request.model` | Provider and requested model. Pi provider ids with a well-known GenAI value are mapped: `amazon-bedrock` → `aws.bedrock`, `azure` → `azure.ai.openai`, `google` → `gcp.gemini`, `google-vertex` → `gcp.vertex_ai`, `moonshotai`/`moonshotai-cn` → `moonshot_ai`, `xai` → `x_ai`. Other ids (for example `litellm`, `openai-codex`, `github-copilot`) pass through as custom values. The same mapping applies to every metric and log that carries the provider |
| `gen_ai.request.reasoning.level` | Pi's provider-native effort level sent to the provider (same value as `pi.thinking.provider_level`) |
| `gen_ai.response.time_to_first_chunk` | Seconds from the request start to the first non-empty text, reasoning, or tool-call delta; absent when nothing streamed |
| `gen_ai.conversation.compacted` | `true` when the request context contained a compaction summary; never set to `false` |
| `gen_ai.response.model` | Only Pi's provider-reported `responseModel`; absent when unknown, never a request-model fallback |
| `gen_ai.response.id` | Only Pi's provider completion/message `responseId`; absent when unknown, never a header fallback |
| `pi.provider.request_id` | Request ID from response headers (gateway correlation) |
| `http.response.status_code` | Provider HTTP status when the transport exposes it |
| `gen_ai.request.stream` | `true` on observed inference spans; Pi always streams assistant responses |
| `gen_ai.response.finish_reasons` | `stop`, `length`, or `tool_calls`; a caller-closed stream (Pi `aborted`, instrumentation `interrupted`) is `interrupted`; a failure or a stream that ended without a known finish reason is `error`. Neither invents an exception |
| `gen_ai.usage.input_tokens` | Inclusive Pi `input + cacheRead + cacheWrite` |
| `gen_ai.usage.output_tokens` | Pi output, already including reasoning; never add reasoning again |
| `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens` | Cache subsets of standard inclusive input |
| `gen_ai.usage.reasoning.output_tokens` | Optional reasoning subset of output |
| `pi.cost.usd`, `pi.cost.input_usd`, `pi.cost.output_usd`, `pi.cost.cache_read_usd`, `pi.cost.cache_write_usd` | Cost as computed by pi |
| `pi.context.tokens`, `pi.context.window`, `pi.context.percent` | Context-window state when the request started (absent right after compaction) |
| `pi.thinking.level`, `pi.thinking.provider_level` | Requested pi thinking level and the provider-native level actually used |
| `pi.llm.truncated` | `true` when the response stopped for `length` |
| `pi.llm.synthesized` | `true` when the span was inferred from message events instead of provider hooks |
| `error.type` | Bounded inference failure class: `rate_limit`, `overloaded`, `context_length_exceeded`, `auth_error`, `timeout`, `network_error`, `content_filter`, `server_error`, `stream_error` (2xx response whose stream failed), `http_error` (other 4xx), `provider_error` (unclassified); aggregate failures use `agent_error` |
| `error.message` | Redacted, at most 256-character excerpt of Pi's provider error text; also the span status message and the `exception` event's `exception.message` |

Actual failed operations receive ERROR status with a status message and an OTel `exception` span event (`exception.type` = the bounded class, `exception.message` = the redacted excerpt), so trace backends show the failure reason without the log pipeline. User cancellation and instrumentation closure remain UNSET and do not emit client exception logs. Gateway IDs stay separate from completion IDs; no trace context is injected into provider requests (Axon's request-context extension separately names these spans as LiteLLM's Langfuse parents when the backend forwards them to Langfuse).

### `pi.session` summary attributes

Also present on the `pi.session.ended` log, which is not sampled.

| Attribute | Description |
|---|---|
| `pi.session.cost.usd` | Sum of Pi's cost estimate over every usage source in the session |
| `pi.session.tokens.input` | Inclusive input (`input + cacheRead + cacheWrite`) |
| `pi.session.tokens.output`, `pi.session.tokens.reasoning` | Output (including reasoning) and its reasoning subset |
| `pi.session.tokens.cache_read`, `pi.session.tokens.cache_write` | Cache subsets of input |
| `pi.session.interactions`, `pi.session.llm_requests`, `pi.session.tool_calls` | Submitted interactions, observed inference calls, top-level tool calls |
| `pi.session.duration_s` | Session wall-clock duration |

Totals cover usage recorded through metrics, so the same limits apply: unreported usage and cache warming are absent. A crashed process emits no summary.

### `execute_tool {name}` attributes

| Attribute | Description |
|---|---|
| `gen_ai.tool.name`, `gen_ai.tool.call.id` | Tool and call identifiers |
| `pi.tool.source` | `builtin`, `sdk`, `extension`, or `unknown` |
| `pi.tool.scope` | `user`, `project`, `temporary`, or `unknown` |
| `pi.tool.input_size`, `pi.path`, `pi.command.*`, `pi.pattern.length`, `pi.tool.input_keys` | Bounded input summaries (see data policy) |
| `pi.tool.output_size`, `pi.tool.output_images` | Text character count and image count of the result; content is never exported |
| `pi.tool.truncated_call` | `true` when the tool call belongs to a response that stopped for `length` (pi fails those calls) |
| `pi.tool.is_error`, `error.type` | Genuine failures use stable `error.type=tool_execution_error` |
| `pi.tool.error.kind` | Bounded failure class: `non_zero_exit`, `timeout`, `blocked` (terminal policy or hook), `cancelled`, `truncated_call`, `invalid_arguments`, `tool_not_found`, `edit_mismatch`, `not_found`, `permission_denied`, `auth_error`, `rate_limit`, `network_error`, `server_error`, `other` |
| `error.message` | Redacted, at most 200-character excerpt of the failing result's text (the tail for `bash`/`powershell`, where Pi appends the exit or timeout status; the head otherwise). Also the status message and `exception` event |
| `pi.tool.mcp.server` | MCP server name parsed from `mcp__<server>__<tool>` |
| `pi.command.exit_code`, `pi.command.wall_time_seconds` | Native shell result metadata, for Pi's built-in shell tools and Axon's terminal-permissions wrapper (which delegates to them) |
| `pi.tool.parent_call_id` | Nested call's parent ID; nested spans attach to the parent tool when open |
| `pi.tool.outcome` | `ok`, `error`, `aborted` (operation signal cancelled), or `interrupted` (instrumentation closure) |
| `pi.telemetry.closure_reason` | Incomplete slot cleanup reason; not an invented execution exception |

### Agent and tool linking attributes

| Attribute | Span | Description |
|---|---|---|
| `axon.observation.parent_id` | `execute_tool {name}` | The interaction span id for a top-level tool, the calling tool's span id for a nested one. The backend uses it as the Langfuse parent, since Langfuse never receives turn spans |
| `axon.langfuse.linked` | agent / tool / `pi.session.compaction` | `true` when the backend forwards to Langfuse (`PI_AXON_LANGFUSE_LINK`) and LiteLLM's generations point at these spans; the backend forwards only marked spans |
| `axon.agent.name` | `invoke_agent pi` | Langfuse observation name from `PI_AXON_AGENT_NAME` (top level) or `PI_AXON_SUBAGENT_NAME` (subagent); absent means the backend default (`axon` / `axon-subagent`) |
| `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` | agent / tool / compaction (output only) | Only with the managed content policy; see the data policy's content capture section |

While a tool runs, `AXON_TRACEPARENT` holds that tool's span (or, with several independent tools running, the interaction's) so a Pi subagent the tool starts continues the trace beneath it. While linked, request context also sets `AXON_LANGFUSE_TRACE_ID`/`AXON_LANGFUSE_PARENT_OBSERVATION_ID` to the same trace and tool (or agent) span, the fallback for a subagent that cannot link itself. A prompt whose trace is not exported is never linked to the previous prompt's agent; its requests keep LiteLLM-only nesting. Ids reserved for a prompt before its interaction starts (session naming runs on `input`) are used by that interaction span, and are only handed out when the trace is certain to be sampled.

`pi.session.compaction` sits under the running interaction, or, between prompts, starts its own trace (a subagent's stays under its remote parent tool). While it is open its span is handed to request context, so the summary request (`langfuse_generation_name: compaction`) nests under it on both paths: Pi's own compaction and Axon's configured compaction, which bypasses Pi's header hook. Pi runs compaction hooks in extension load order, so Axon's hook can run first: its `summarize` product event then opens the span, and the native `session_before_compact` adopts it, adding `pi.compaction.will_retry` and `pi.compaction.tokens_before`. A skip or failure reported by Axon's hook ends the span with that outcome, not a later inferred abort.

## Metrics

All metric points carry `user.id`, `pi.identity.source`, optional `user.email`, `terminal.type`, `axon.launch.host`, optional `axon.workflow.name`, optional `axon.safehouse`, and relevant dimensions. Activity/operation metrics also carry `pi.mode`; token/cost points use usage-source and available provider/model dimensions.
Activity metrics also carry `pi.repo.slug`. Token, cost, LLM, and tool metrics do not, to keep series counts bounded; query cost per repository from spans or logs.

| Metric | Instrument | Unit | Dimensions |
|---|---|---|---|
| `pi.session.started` | Counter | `{session}` | activity, reason, ephemeral |
| `pi.session.ended` | Counter | `{session}` | activity, reason |
| `pi.session.duration` | Histogram | `s` | activity, reason |
| `pi.session.cost` | Histogram | `USD` | mode, repository; one point per finished session |
| `pi.session.tokens` | Histogram | `{token}` | mode, repository; inclusive input plus output per finished session |
| `pi.session.interactions` | Histogram | `{interaction}` | mode, repository; interactions per finished session |
| `pi.user.input.count` | Counter | `{input}` | activity, source, streaming behavior |
| `pi.user.intervention.count` | Counter | `{intervention}` | activity, kind |
| `pi.user.wait.duration` | Histogram | `s` | activity, outcome |
| `pi.interaction.count` | Counter | `{interaction}` | activity |
| `pi.interaction.duration` | Histogram | `s` | activity, outcome |
| `pi.agent.run.count` | Counter | `{run}` | activity |
| `pi.agent.run.duration` | Histogram | `s` | activity, stop reason |
| `pi.agent.run.repeated` | Counter | `{run}` | activity |
| `pi.turn.count` | Counter | `{turn}` | activity |
| `pi.turn.duration` | Histogram | `s` | activity, outcome |
| `pi.llm.requests` | Counter | `{request}` | provider, request model, thinking level |
| `pi.llm.errors` | Counter | `{error}` | provider, error type (bounded inference class) |
| `pi.llm.truncated` | Counter | `{response}` | provider, response model |
| `pi.llm.duration` | Histogram | `s` | provider, request/response model, synthesized |
| `pi.context.utilization` | Histogram | `%` | provider, request model |
| `pi.tokens.input` | Counter | `{token}` | `pi.usage.source`, provider, request model, known response model, thinking level (assistant source only) |
| `pi.tokens.output` | Counter | `{token}` | same |
| `pi.tokens.cache_read` | Counter | `{token}` | same |
| `pi.tokens.cache_write` | Counter | `{token}` | same |
| `pi.tokens.reasoning` | Counter | `{token}` | same |
| `pi.cost` | Counter | `USD` | same |
| `pi.tool.calls` | Counter | `{call}` | tool name, tool source |
| `pi.tool.errors` | Counter | `{error}` | tool name, error type, `pi.tool.error.kind` |
| `pi.tool.duration` | Histogram | `s` | tool name, outcome |
| `pi.compaction.count` | Counter | `{compaction}` | reason |
| `pi.compaction.duration` | Histogram | `s` | outcome |
| `pi.telemetry.export_errors` | Counter | `{error}` | signal |
| `pi.telemetry.dropped` | Counter | `{record}` | signal, reason (`handler` + event name when an extension handler threw) |

`pi.tokens.input`, `pi.tokens.cache_read`, and `pi.tokens.cache_write` retain Pi's disjoint categories; their sum is inclusive input. Output already includes reasoning, so do not add `pi.tokens.reasoning` to output or total tokens. Cost is Pi's estimate, not measured billing.

`pi.thinking.level` on metrics is the Pi thinking level requested for the inference call, limited to `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `other`. Session histograms are recorded once at session end, so their `_sum` (for example cost by repository) lags until sessions close; per-session cost/token boundaries are listed in `src/otel/instruments.ts`.

`pi.usage.source` is `assistant`, `tool`, `compaction`, or `branch_summary`. Tool metrics count only finalized top-level transcript result usage: pinned Pi adds descendants' own usage before `message_start`, then emits `message_end` on that aggregate. Execution events (including nested calls) are not additional usage points. Missing or unreported usage and cache-warming usage are not invented; totals need not equal all billed/session work.

### Standard GenAI inference token counters

| Metric | Unit | Dimensions beyond identity/mode |
|---|---|---|
| `gen_ai.client.inference.usage.input_tokens` | `{token}` | operation, provider, request model, known response model, actual error type, `gen_ai.token.modality` |
| `gen_ai.client.inference.usage.output_tokens` | `{token}` | same |
| `gen_ai.client.inference.usage.cache_read.input_tokens` | `{token}` | same |
| `gen_ai.client.inference.usage.cache_write.input_tokens` | `{token}` | same |
| `gen_ai.client.inference.usage.reasoning.output_tokens` | `{token}` | same, without modality |

These counters follow the GenAI conventions, not Pi's categories: input is inclusive of cache read and write, and the cache and reasoning counters are subsets of input and output. Pi does not split usage by modality, so `gen_ai.token.modality` is always `unknown`. Only strictly positive contributions are recorded. They cover observed foreground inference (`pi.usage.source=assistant`) and compaction summaries with a known provider (`gen_ai.operation.name=chat`). Tool-reported aggregate usage and branch summaries are not single observed inference operations, so they appear only in `pi.tokens.*`.

### Standard GenAI histograms

| Metric | Unit | Dimensions beyond identity/mode |
|---|---|---|
| `gen_ai.client.inference.duration` | `s` | operation, provider, request model, known response model, actual error type |
| `gen_ai.client.inference.operation.input_tokens` | `{token}` | same; one point per observed inference (0 when no usage was reported) |
| `gen_ai.client.inference.operation.output_tokens` | `{token}` | same |
| `gen_ai.execute_tool.duration` | `s` | operation, tool name, actual error type |
| `gen_ai.invoke_agent.duration` | `s` | operation, agent name, aggregate error type |
| `gen_ai.invoke_agent.inference_calls` | `{inference_call}` | same invocation dimensions |
| `gen_ai.invoke_agent.tool_calls` | `{tool_call}` | same invocation dimensions |

Client/tool duration boundaries: `[0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]` seconds.
Invocation duration boundaries: `[0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21600, 43200, 86400]` seconds.
Call-count boundaries: `[1, 2, 4, 8, 16, 32, 64, 128]`.
Per-operation token boundaries: `[1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]`.

One count-distribution point per invocation, including zero calls and incomplete invocation closure. Inference counts include only observed direct foreground CLIENT calls. Tool counts exclude nested calls; nested spans still have their own tool duration. Child/subagent work reported as tool usage does not become parent inference counts. Standard histogram dimensions are allowlisted; session, request, call IDs, paths, and repository are excluded. The SDK cardinality limit is 2,000 per stream with overflow aggregation.
`gen_ai.client.inference.time_to_first_chunk` (`s`, client duration boundaries and dimensions) is recorded once per observed inference that streamed output. No per-chunk, process, skill, workflow, or plan instruments are emitted.

## Logs

| Event name | Severity | Purpose |
|---|---|---|
| `pi.session.started` | INFO | Session runtime started |
| `pi.session.ended` | INFO | Session runtime shut down, with the `pi.session` summary totals |
| `pi.user.input` | INFO | User/RPC/extension input metadata received (includes text length and image count) |
| `pi.user.intervention` | INFO | Model, thinking, session, shell, steer, follow-up, or UI action |
| `pi.interaction.settled` | INFO/WARN | Interaction completed or failed/interrupted |
| `gen_ai.client.inference.exception` | WARN | Observed provider operation failure only; bounded error type and sanitized `exception.type` / `exception.message` |
| `gen_ai.execute_tool.exception` | WARN | Genuine tool execution failure; tool name and call ID, `error.type=tool_execution_error`, `pi.tool.error.kind`, `exception.type` (the same kind), and a redacted `exception.message` |
| `pi.compaction.failed` | ERROR | Actual compaction failure only, not abort/cleanup |
| `pi.provider.correlation_ambiguous` | INFO | Overlapping provider hooks prevented reliable correlation |

Log bodies are fixed strings. Variable data is stored in attributes.

## Product observations (additive)

See [Product telemetry](product-telemetry.md) for the `axon.*` event counters, duration/byte/
assessment histograms, structured operation logs and spans. Dimensions include component, stage,
outcome, bounded reason, model, selected rank, policy version and CLI version. Numeric scores and
correlation IDs are never dimensions; product metrics do not include repository/session IDs.
Backend and CLI observations must be distinguished using `component`. No feedback is collected.

## Migration from schema version 4

- `gen_ai.client.operation.duration` → `gen_ai.client.inference.duration` for inference. The old metric is no longer emitted. The bundled dashboards match both names (`{__name__=~"gen_ai_client_(inference|operation)_duration_seconds_count"}`) so older CLIs still count; drop the old name once they age out.
- `gen_ai.client.operation.exception` → `gen_ai.client.inference.exception`.
- Added `gen_ai.client.inference.usage.*` counters and `gen_ai.client.inference.operation.{input,output}_tokens` histograms. `pi.tokens.*` and `pi.cost` are unchanged.
- Duration histogram boundaries now use the recommended values. During rollout, percentile panels mix old and new `le` buckets, so latency percentiles are approximate until older CLIs stop exporting.
- Added `gen_ai.request.stream=true` on observed inference spans. User-aborted finishes report `interrupted` instead of `error`.
- `pi.tool.error` (ERROR) → `gen_ai.execute_tool.exception` (WARN); its `error.message` is now `exception.message`, and `exception.type` carries the tool error kind.
- `pi.turn` no longer carries `gen_ai.usage.*` or `pi.cost.*`; read them from the child inference span. `invoke_agent pi` and the `pi.interaction.settled` log now carry interaction token and cost totals. To total a trace's tokens, sum `gen_ai.usage.*` over inference spans (`gen_ai.operation.name` in `chat`, `generate_content`) only.
- `gen_ai.provider.name` uses the well-known GenAI value where one exists (for example `aws.bedrock`, `gcp.gemini`), on spans, metrics, and logs. Queries that filter on the raw Pi id need the new value.
- Added `gen_ai.request.reasoning.level`, `gen_ai.response.time_to_first_chunk`, `gen_ai.conversation.compacted`, and the `gen_ai.client.inference.time_to_first_chunk` histogram.

## Migration from schema version 3

- Change span filters: `pi.interaction` → `invoke_agent pi`; `gen_ai.chat` → `chat {model}` / `generate_content {model}`; `gen_ai.execute_tool` → `execute_tool {name}`. Prefer operation attributes over dynamic span names.
- Custom/ambiguous requests now use INTERNAL `pi.assistant.lifecycle`, not fabricated CLIENT spans.
- Rename cache attributes from `cache_read_input_tokens` / `cache_write_input_tokens` to `cache_read.input_tokens` / `cache_write.input_tokens`. Standard input is now inclusive: do not add cache subsets again. Custom Pi input/cache counters remain disjoint.
- Response model and ID no longer fall back to requested model or header ID. Use `gen_ai.request.model` for request-grouped metrics and `pi.provider.request_id` for gateway correlation.
- `pi.agent.retry.inferred` → `pi.agent.run.repeated`; repeated runs are not proof of retries. Update the Grafana query accordingly.
- `pi.llm.error` → WARN `gen_ai.client.operation.exception` for actual observed failures only; cancellation/closure are not client exceptions.
- Add invocation-owned standard duration/count histograms. Do not sum parent aggregate usage with nested execution usage or treat child work as direct parent calls.

## Historical changes since schema version 1 (package 0.1.0)

Removed:

- `pi.llm.payload_size` on `gen_ai.chat` (replaced by `pi.context.*`; computing it serialized the whole provider payload on every request).
- `pi.input.text_length` and `pi.input.image_count` as dimensions of `pi.user.input.count` (unbounded cardinality). They remain on the `pi.user.input` log and interaction event.

Semantics changed:

- `gen_ai.response.model` is now the provider-reported model when pi exposes it; previously it echoed the requested model.
- `gen_ai.response.id` is the provider completion/message ID when available; the request ID header moved to `pi.provider.request_id` (schema 4 removes the fallback).
- Tool `error.type` is the stable value `tool_execution_error` instead of `Error`.
- Counters now declare units.

Added: everything marked above that did not exist in version 1 (`pi.repo.slug`, `pi.session.parent_id`, `pi.version`, `os.type`, `host.arch`, `process.runtime.*`, context attributes and `pi.context.utilization`, reasoning tokens, cost breakdown, `pi.usage.source`, `pi.llm.truncated`, tool source/scope/output attributes, `pi.tool.truncated_call`).
