"""Translate Axon agent/tool spans into Langfuse observations and export them off the request path."""

import asyncio
import base64
import json
import logging
import time
from collections import deque
from collections.abc import Awaitable, Callable, Iterable

import httpx
from google.protobuf.internal.containers import RepeatedCompositeFieldContainer
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.common.v1.common_pb2 import AnyValue, KeyValue
from opentelemetry.proto.trace.v1.trace_pb2 import Span, Status

from app.core.cli_config import LangfuseSettings

logger = logging.getLogger(__name__)

# Prompt/tool content attributes. Stripped from the collector copy unless PROXY.FORWARD_CONTENT.
CONTENT_KEYS = frozenset(
    {
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.system_instructions",
        "gen_ai.tool.call.arguments",
        "gen_ai.tool.call.result",
    }
)

# Langfuse maps only langfuse.* attributes for this scope instead of dumping every raw attribute.
LANGFUSE_SCOPE = "langfuse-sdk"
ROOT_TRACE_NAME = "axon-prompt"
# A compaction between prompts has no prompt to belong to, so it is its own trace in the session.
COMPACTION_TRACE_NAME = "axon-compaction"
_OPERATION = "gen_ai.operation.name"
_AGENT = "invoke_agent"
_TOOL = "execute_tool"
# Compaction spans carry no GenAI operation; they are recognized by name.
_COMPACTION = "compaction"
_COMPACTION_SPAN = "pi.session.compaction"
_PARENT = "axon.observation.parent_id"
# Set by CLIs that pointed LiteLLM's Langfuse generations at these spans. Older CLIs never set it:
# forwarding their spans would add a second, contentless trace beside LiteLLM's for every prompt.
_LINKED = "axon.langfuse.linked"
_HEX = frozenset("0123456789abcdef")
_ZERO_SPAN_ID = bytes(8)

# Span attribute -> langfuse.observation.metadata.<key>. Values are copied as typed AnyValues.
AGENT_METADATA = {
    "session.id": "session_id",
    "pi.repo.slug": "repo",
    "pi.project.name": "project",
    "pi.mode": "mode",
    "axon.launch.host": "launch_host",
    "axon.workflow.name": "workflow",
    "axon.safehouse": "safehouse",
    "pi.session.parent_id": "parent_session_id",
    "pi.interaction.outcome": "outcome",
    "pi.interaction.inference_calls": "inference_calls",
    "pi.interaction.tool_calls": "tool_calls",
    "pi.interaction.llm_errors": "llm_errors",
    "pi.interaction.tool_errors": "tool_errors",
    "pi.stop_reason": "stop_reason",
    "pi.failure.kind": "failure_kind",
    "gen_ai.usage.input_tokens": "input_tokens",
    "gen_ai.usage.output_tokens": "output_tokens",
    "pi.cost.usd": "cost_usd",
    "axon.user_id": "user_id",
    "terminal.type": "terminal",
}
# Resource attribute -> metadata key, attached to agent observations only.
RESOURCE_METADATA = {"axon.cli.version": "cli_version", "pi.version": "pi_version"}
TOOL_METADATA = {
    "gen_ai.tool.call.id": "tool_call_id",
    "pi.tool.outcome": "outcome",
    "pi.tool.error.kind": "error_kind",
    "pi.tool.source": "source",
    "pi.command.exit_code": "exit_code",
    "pi.tool.mcp.server": "mcp_server",
    "pi.tool.output_size": "output_size",
}
COMPACTION_METADATA = {
    "pi.compaction.reason": "reason",
    "pi.compaction.trigger": "trigger",
    "pi.compaction.native_reason": "native_reason",
    "pi.compaction.model": "model",
    "pi.compaction.custom_summary": "custom_summary",
    "pi.compaction.from_extension": "from_extension",
    "pi.compaction.start_inferred": "start_inferred",
    "pi.compaction.will_retry": "will_retry",
    "pi.compaction.tokens_before": "tokens_before",
    "pi.compaction.outcome": "outcome",
    "pi.compaction.error.kind": "error_kind",
    "gen_ai.usage.input_tokens": "input_tokens",
    "gen_ai.usage.output_tokens": "output_tokens",
    "pi.cost.usd": "cost_usd",
}
_TOOL_WARNINGS = {"aborted", "interrupted"}


def _text(attributes: dict[str, AnyValue], key: str) -> str | None:
    value = attributes.get(key)
    return value.string_value if value is not None and value.HasField("string_value") else None


def _add(span: Span, key: str, text: str) -> None:
    span.attributes.add(key=key).value.string_value = text


def _parent_id(value: str | None) -> bytes | None:
    """The CLI-declared Langfuse parent: exactly 16 lowercase hex characters, never all zero."""
    if value is None or len(value) != 16 or not _HEX.issuperset(value):
        return None
    parent = bytes.fromhex(value)
    return None if parent == _ZERO_SPAN_ID else parent


def convert_messages(raw: str) -> str:
    """OTel GenAI messages -> Langfuse chat messages; unrecognized content passes through unchanged."""
    try:
        messages = json.loads(raw)
    except (ValueError, RecursionError):
        return raw
    if not isinstance(messages, list):
        return raw
    converted = []
    for message in messages:
        if not isinstance(message, dict):
            return raw
        parts = message.get("parts")
        texts = (
            [
                part["content"]
                for part in parts
                if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("content"), str)
            ]
            if isinstance(parts, list)
            else []
        )
        role = message.get("role")
        converted.append({"role": role if isinstance(role, str) else "unknown", "content": "\n".join(texts)})
    return json.dumps(converted, ensure_ascii=False, separators=(",", ":"))


def _level(kind: str, status: Status, attributes: dict[str, AnyValue]) -> tuple[str, str | None] | None:
    error_message = _text(attributes, "error.message")
    if status.code == Status.STATUS_CODE_ERROR:
        return "ERROR", status.message or error_message
    if kind == _COMPACTION:
        outcome = _text(attributes, "pi.compaction.outcome")
        if outcome is not None and outcome != "ok":
            return "WARNING", status.message or error_message or f"compaction {outcome}"
        return None
    if kind == _TOOL:
        outcome = _text(attributes, "pi.tool.outcome")
        if outcome in _TOOL_WARNINGS:
            return "WARNING", status.message or error_message or f"tool {outcome}"
        return None
    outcome = _text(attributes, "pi.interaction.outcome")
    if outcome is not None and outcome != "settled":
        return "WARNING", status.message or error_message or f"interaction {outcome}"
    if _text(attributes, "pi.stop_reason") == "aborted":
        return "WARNING", status.message or error_message or "aborted"
    return None


def _metadata(span: Span, attributes: dict[str, AnyValue], allowlist: dict[str, str]) -> None:
    for source, key in allowlist.items():
        if (value := attributes.get(source)) is not None:
            span.attributes.add(key=f"langfuse.observation.metadata.{key}").value.CopyFrom(value)


def _agent(span: Span, source: Span, attributes: dict[str, AnyValue], resource: dict[str, AnyValue]) -> None:
    root = not source.parent_span_id
    span.name = _text(attributes, "axon.agent.name") or ("axon" if root else "axon-subagent")
    _add(span, "langfuse.observation.type", "agent")
    if (value := _text(attributes, "gen_ai.input.messages")) is not None:
        _add(span, "langfuse.observation.input", convert_messages(value))
    if (value := _text(attributes, "gen_ai.output.messages")) is not None:
        _add(span, "langfuse.observation.output", convert_messages(value))
    _metadata(span, attributes, AGENT_METADATA)
    _metadata(span, resource, RESOURCE_METADATA)
    if root:
        # Trace input/output/user/metadata come from LiteLLM's real LLM calls; only name and session here.
        # Subagents never set trace fields: their own session id would move the parent's trace.
        _add(span, "langfuse.trace.name", ROOT_TRACE_NAME)
        if (session := attributes.get("session.id")) is not None:
            span.attributes.add(key="session.id").value.CopyFrom(session)


def _tool(span: Span, source: Span, attributes: dict[str, AnyValue]) -> None:
    # The OTel parent is a turn span Langfuse never receives; the CLI names the Langfuse parent.
    if (parent := _parent_id(_text(attributes, _PARENT))) is not None:
        span.parent_span_id = parent
    span.name = _text(attributes, "gen_ai.tool.name") or source.name
    _add(span, "langfuse.observation.type", "tool")
    if (value := _text(attributes, "gen_ai.tool.call.arguments")) is not None:
        _add(span, "langfuse.observation.input", value)
    if (value := _text(attributes, "gen_ai.tool.call.result")) is not None:
        _add(span, "langfuse.observation.output", value)
    _metadata(span, attributes, TOOL_METADATA)


def _compaction(span: Span, source: Span, attributes: dict[str, AnyValue]) -> None:
    span.name = _COMPACTION
    _add(span, "langfuse.observation.type", "span")
    if (value := _text(attributes, "gen_ai.output.messages")) is not None:
        _add(span, "langfuse.observation.output", convert_messages(value))
    _metadata(span, attributes, COMPACTION_METADATA)
    if not source.parent_span_id:
        _add(span, "langfuse.trace.name", COMPACTION_TRACE_NAME)
        if (session := attributes.get("session.id")) is not None:
            span.attributes.add(key="session.id").value.CopyFrom(session)


def _observation(
    source: Span,
    kind: str,
    attributes: dict[str, AnyValue],
    resource: dict[str, AnyValue],
    environment: str | None,
) -> Span:
    span = Span(
        trace_id=source.trace_id,
        span_id=source.span_id,
        parent_span_id=source.parent_span_id,
        kind=source.kind,
        start_time_unix_nano=source.start_time_unix_nano,
        end_time_unix_nano=source.end_time_unix_nano,
    )
    if source.HasField("status"):
        span.status.CopyFrom(source.status)
    if kind == _AGENT:
        _agent(span, source, attributes, resource)
    elif kind == _TOOL:
        _tool(span, source, attributes)
    else:
        _compaction(span, source, attributes)
    if (level := _level(kind, source.status, attributes)) is not None:
        _add(span, "langfuse.observation.level", level[0])
        if level[1]:
            _add(span, "langfuse.observation.status_message", level[1])
    if environment is not None:
        _add(span, "langfuse.environment", environment)
    return span


def _operation(span: Span) -> str | None:
    if span.name == _COMPACTION_SPAN:
        return _COMPACTION
    for item in span.attributes:
        if item.key == _OPERATION:
            operation = item.value.string_value
            return operation if operation in {_AGENT, _TOOL} else None
    return None


def _linked(attributes: dict[str, AnyValue]) -> bool:
    value = attributes.get(_LINKED)
    return value is not None and value.HasField("bool_value") and value.bool_value


def translate(message: ExportTraceServiceRequest, environment: str | None = None) -> list[Span]:
    """One pass over an identity-rewritten request; only linked agent, tool and compaction spans are kept."""
    observations = []
    for group in message.resource_spans:
        resource: dict[str, AnyValue] | None = None
        for scope in group.scope_spans:
            for span in scope.spans:
                if (kind := _operation(span)) is None:
                    continue
                if resource is None:
                    resource = {item.key: item.value for item in group.resource.attributes}
                attributes = {item.key: item.value for item in span.attributes}
                if not _linked(attributes):
                    continue
                observations.append(_observation(span, kind, attributes, resource, environment))
    return observations


def langfuse_request(spans: Iterable[Span]) -> ExportTraceServiceRequest:
    """One empty resource and one langfuse-sdk scope, so Langfuse maps only langfuse.* attributes."""
    request = ExportTraceServiceRequest()
    scope = request.resource_spans.add().scope_spans.add()
    scope.scope.name = LANGFUSE_SCOPE
    scope.spans.extend(spans)
    return request


def _strip(attributes: RepeatedCompositeFieldContainer[KeyValue]) -> None:
    if any(item.key in CONTENT_KEYS for item in attributes):
        kept = [item for item in attributes if item.key not in CONTENT_KEYS]
        del attributes[:]
        attributes.extend(kept)


def strip_content(message: ExportTraceServiceRequest) -> None:
    """Remove prompt/tool content attributes from spans and span events in place."""
    for group in message.resource_spans:
        for scope in group.scope_spans:
            for span in scope.spans:
                _strip(span.attributes)
                for event in span.events:
                    _strip(event.attributes)


_INGESTION_PATH = "/api/public/otel/v1/traces"
_RETRY_STATUSES = {429, 502, 503, 504}
_ATTEMPTS = 3
_BACKOFF_SECONDS = 0.5  # doubled per retry
_MAX_RETRY_AFTER_SECONDS = 10.0
_MAX_BATCH_BYTES = 3 * 1024 * 1024
# Captured content makes spans 64-200 KB each, so MAX_QUEUE_SPANS alone could hold a gigabyte per
# worker while Langfuse is down. Whichever limit is reached first drops new spans.
MAX_QUEUE_BYTES = 64 * 1024 * 1024
_SPAN_FRAMING_BYTES = 16
_DROP_WARNING_INTERVAL_SECONDS = 60.0
CLOSE_DEADLINE_SECONDS = 5.0


def _retry_after(response: httpx.Response) -> float | None:
    value = response.headers.get("retry-after", "").strip()
    if not (value.isascii() and value.isdigit()):
        return None
    return min(float(value), _MAX_RETRY_AFTER_SECONDS)


class LangfuseExporter:
    """Bounded in-memory span queue drained by one background worker.

    ``enqueue`` never awaits, so the ingestion path never waits on Langfuse. Duplicate spans from
    client retries are harmless: Langfuse upserts observations by span id.
    """

    def __init__(
        self,
        settings: LangfuseSettings,
        client: httpx.AsyncClient,
        *,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self.settings = settings
        self.client = client
        self.url = f"{settings.base_url}{_INGESTION_PATH}"
        credentials = base64.b64encode(f"{settings.public_key}:{settings.secret_key}".encode()).decode("ascii")
        self._headers = {
            "Authorization": f"Basic {credentials}",
            "Content-Type": "application/x-protobuf",
            "x-langfuse-ingestion-version": "4",
        }
        self._sleep = sleep
        self._queue: deque[Span] = deque()
        # Encoded size of each queued span, computed once at enqueue.
        self._sizes: deque[int] = deque()
        self.queued_bytes = 0
        self._wake = asyncio.Event()
        self._closing = False
        self._task: asyncio.Task[None] | None = None
        self.dropped = 0
        self._unreported_drops = 0
        self._last_drop_warning = float("-inf")

    def __repr__(self) -> str:
        return f"LangfuseExporter(queued={len(self._queue)}, queued_bytes={self.queued_bytes}, dropped={self.dropped})"

    @property
    def queued(self) -> int:
        return len(self._queue)

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name="langfuse-exporter")

    def enqueue(self, spans: list[Span]) -> None:
        if not spans:
            return
        kept = 0
        if not self._closing:
            # On overflow drop the newest spans: queued spans keep their place in line.
            for span in spans:
                size = span.ByteSize() + _SPAN_FRAMING_BYTES
                if len(self._queue) >= self.settings.max_queue_spans or self.queued_bytes + size > MAX_QUEUE_BYTES:
                    break
                self._queue.append(span)
                self._sizes.append(size)
                self.queued_bytes += size
                kept += 1
        if kept < len(spans):
            self._record_drops(len(spans) - kept)
        if len(self._queue) >= self.settings.max_batch_spans:
            self._wake.set()

    def _record_drops(self, count: int) -> None:
        self.dropped += count
        self._unreported_drops += count
        now = time.monotonic()
        if now - self._last_drop_warning >= _DROP_WARNING_INTERVAL_SECONDS:
            logger.warning(
                "Langfuse export queue full dropped_spans=%d total_dropped_spans=%d queued_spans=%d queued_bytes=%d",
                self._unreported_drops,
                self.dropped,
                len(self._queue),
                self.queued_bytes,
            )
            self._unreported_drops = 0
            self._last_drop_warning = now

    async def _run(self) -> None:
        interval = self.settings.flush_interval_ms / 1000
        while True:
            if not self._closing and len(self._queue) < self.settings.max_batch_spans:
                try:
                    async with asyncio.timeout(interval):
                        await self._wake.wait()
                except TimeoutError:
                    pass
            self._wake.clear()
            await self._flush()
            if self._closing and not self._queue:
                return

    def _next_batch(self) -> list[Span]:
        batch: list[Span] = []
        size = 0
        while self._queue and len(batch) < self.settings.max_batch_spans:
            span_size = self._sizes[0]
            if batch and size + span_size > _MAX_BATCH_BYTES:
                break
            batch.append(self._queue.popleft())
            self._sizes.popleft()
            self.queued_bytes -= span_size
            size += span_size
        return batch

    async def _flush(self) -> None:
        while self._queue:
            batch = self._next_batch()
            try:
                await self._send(langfuse_request(batch).SerializeToString(), len(batch))
            except Exception:  # noqa: BLE001 - a broken batch must never stop the export worker
                logger.error("Langfuse export failed unexpectedly spans=%d", len(batch))

    async def _send(self, body: bytes, count: int) -> None:
        for attempt in range(_ATTEMPTS):
            delay = _BACKOFF_SECONDS * 2**attempt
            try:
                response = await self.client.post(self.url, content=body, headers=self._headers)
            except httpx.HTTPError as exc:
                reason = type(exc).__name__
            else:
                if response.is_success:
                    return
                if response.status_code not in _RETRY_STATUSES:
                    logger.warning("Langfuse rejected span batch status=%d spans=%d", response.status_code, count)
                    return
                reason = f"status={response.status_code}"
                if (retry_after := _retry_after(response)) is not None:
                    delay = retry_after
            if attempt + 1 == _ATTEMPTS:
                logger.warning("Langfuse export gave up %s spans=%d attempts=%d", reason, count, _ATTEMPTS)
                return
            await self._sleep(delay)

    async def close(self, deadline: float = CLOSE_DEADLINE_SECONDS) -> None:
        """Flush what is queued within a bounded deadline, then stop the worker."""
        self._closing = True
        self._wake.set()
        task, self._task = self._task, None
        if task is None:
            return
        try:
            async with asyncio.timeout(deadline):
                await task
        except TimeoutError:
            logger.warning("Langfuse export flush timed out dropped_spans=%d", len(self._queue))
            self._queue.clear()
            self._sizes.clear()
            self.queued_bytes = 0
