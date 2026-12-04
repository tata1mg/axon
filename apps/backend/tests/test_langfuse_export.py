"""Agent/tool span translation, collector content stripping, and the async Langfuse exporter."""

import asyncio
import base64
import json
import logging
from dataclasses import replace

import httpx
import pytest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.common.v1.common_pb2 import AnyValue
from opentelemetry.proto.trace.v1.trace_pb2 import Span, Status

from app.core.cli_config import LangfuseSettings
from app.proxies import langfuse as lf
from app.proxies import otel
from tests.test_otel_proxy import payload, setup

TRACE = bytes.fromhex("0af7651916cd43dd8448eb211c80319c")
ROOT = bytes.fromhex("b7ad6b7169203331")
TURN = bytes.fromhex("00f067aa0ba902b7")
TOOL = bytes.fromhex("1111111111111111")
NESTED = bytes.fromhex("2222222222222222")
SUBAGENT = bytes.fromhex("3333333333333333")
INPUT = json.dumps([{"role": "user", "parts": [{"type": "text", "content": "hi"}, {"type": "text", "content": "x"}]}])
OUTPUT = json.dumps([{"role": "assistant", "parts": [{"type": "text", "content": "hello"}], "finish_reason": "stop"}])
SECRET = "sk-lf-never-log-this"


def _value(value: object) -> AnyValue:
    if isinstance(value, bool):
        return AnyValue(bool_value=value)
    if isinstance(value, int):
        return AnyValue(int_value=value)
    if isinstance(value, float):
        return AnyValue(double_value=value)
    return AnyValue(string_value=str(value))


def add_span(
    request: ExportTraceServiceRequest,
    name: str,
    span_id: bytes,
    parent: bytes = b"",
    status: Status | None = None,
    events: dict[str, object] | None = None,
    **attributes: object,
) -> Span:
    span = (
        request.resource_spans[0]
        .scope_spans[0]
        .spans.add(
            name=name,
            trace_id=TRACE,
            span_id=span_id,
            parent_span_id=parent,
            kind=Span.SPAN_KIND_INTERNAL,
            start_time_unix_nano=1_000,
            end_time_unix_nano=2_000,
        )
    )
    if status is not None:
        span.status.CopyFrom(status)
    for key, value in attributes.items():
        span.attributes.add(key=key.replace("__", "."), value=_value(value))
    if events is not None:
        event = span.events.add(name="event")
        for key, value in events.items():
            event.attributes.add(key=key, value=_value(value))
    return span


def request_with_resource() -> ExportTraceServiceRequest:
    request = ExportTraceServiceRequest()
    group = request.resource_spans.add()
    for key, value in {"axon.cli.version": "1.7.0", "pi.version": "0.70.0", "service.name": "pi"}.items():
        group.resource.attributes.add(key=key).value.string_value = value
    group.scope_spans.add().scope.name = "pi-telemetry"
    return request


def agent(request: ExportTraceServiceRequest, span_id: bytes = ROOT, parent: bytes = b"", **attributes: object) -> Span:
    return add_span(
        request,
        "invoke_agent pi",
        span_id,
        parent,
        **{"gen_ai__operation__name": "invoke_agent", "axon__langfuse__linked": True, **attributes},
    )


def tool(request: ExportTraceServiceRequest, span_id: bytes = TOOL, parent: bytes = TURN, **attributes: object) -> Span:
    return add_span(
        request,
        "execute_tool bash",
        span_id,
        parent,
        **{
            "gen_ai__operation__name": "execute_tool",
            "gen_ai__tool__name": "bash",
            "axon__langfuse__linked": True,
            **attributes,
        },
    )


def attrs(span: Span) -> dict[str, object]:
    result = {}
    for item in span.attributes:
        result[item.key] = getattr(item.value, item.value.WhichOneof("value"))
    return result


def by_id(spans: list[Span]) -> dict[bytes, Span]:
    return {span.span_id: span for span in spans}


def full_trace() -> ExportTraceServiceRequest:
    request = request_with_resource()
    add_span(request, "pi.run", bytes.fromhex("4444444444444444"))
    agent(
        request,
        **{
            "session.id": "session-1",
            "pi.repo.slug": "tata1mg/axon",
            "pi.project.name": "axon",
            "pi.mode": "interactive",
            "axon.launch.host": "paseo",
            "pi.interaction.outcome": "settled",
            "pi.interaction.inference_calls": 3,
            "pi.cost.usd": 0.25,
            "axon.safehouse": True,
            "axon.user_id": "42",
            "gen_ai.input.messages": INPUT,
            "gen_ai.output.messages": OUTPUT,
            "error.message": "never metadata",
            "pi.private.attribute": "dropped",
        },
    )
    add_span(request, "pi.turn", TURN, ROOT, **{"pi.turn.index": 1})
    add_span(request, "chat gpt-6", bytes.fromhex("5555555555555555"), TURN, gen_ai__operation__name="chat")
    tool(
        request,
        **{
            "axon.observation.parent_id": ROOT.hex(),
            "gen_ai.tool.call.id": "call-1",
            "gen_ai.tool.call.arguments": '{"command":"ls"}',
            "gen_ai.tool.call.result": "README.md",
            "pi.tool.outcome": "ok",
            "pi.command.exit_code": 0,
            "pi.tool.output_size": 9,
            "pi.tool.source": "builtin",
        },
    )
    tool(request, NESTED, bytes.fromhex("6666666666666666"), **{"axon.observation.parent_id": TOOL.hex()})
    agent(request, SUBAGENT, NESTED, **{"session.id": "child-session", "axon.agent.name": "reviewer"})
    return request


def test_translation_keeps_only_agents_and_tools() -> None:
    spans = lf.translate(full_trace())
    assert [span.span_id for span in spans] == [ROOT, TOOL, NESTED, SUBAGENT]
    for span in spans:
        assert span.trace_id == TRACE
        assert (span.start_time_unix_nano, span.end_time_unix_nano) == (1_000, 2_000)
        assert span.kind == Span.SPAN_KIND_INTERNAL
        assert all(key.startswith("langfuse.") or key == "session.id" for key in attrs(span))


@pytest.mark.parametrize("linked", [None, False, "true"])
def test_spans_not_linked_by_the_cli_are_never_forwarded(linked: object) -> None:
    # Older CLIs send agent and tool spans but never link LiteLLM to them; forwarding them would
    # add a contentless second trace beside LiteLLM's for every prompt.
    request = request_with_resource()
    marker = {} if linked is None else {"axon.langfuse.linked": linked}
    agent(request, **marker)
    tool(request, **{"axon.observation.parent_id": ROOT.hex(), **marker})
    if linked is None:
        for span in request.resource_spans[0].scope_spans[0].spans:
            kept = [item for item in span.attributes if item.key != "axon.langfuse.linked"]
            del span.attributes[:]
            span.attributes.extend(kept)
    assert lf.translate(request) == []


def test_root_agent_observation() -> None:
    root = by_id(lf.translate(full_trace()))[ROOT]
    assert root.name == "axon"
    assert root.parent_span_id == b""
    assert attrs(root) == {
        "langfuse.observation.type": "agent",
        "langfuse.observation.input": '[{"role":"user","content":"hi\\nx"}]',
        "langfuse.observation.output": '[{"role":"assistant","content":"hello"}]',
        "langfuse.observation.metadata.session_id": "session-1",
        "langfuse.observation.metadata.repo": "tata1mg/axon",
        "langfuse.observation.metadata.project": "axon",
        "langfuse.observation.metadata.mode": "interactive",
        "langfuse.observation.metadata.launch_host": "paseo",
        "langfuse.observation.metadata.safehouse": True,
        "langfuse.observation.metadata.outcome": "settled",
        "langfuse.observation.metadata.inference_calls": 3,
        "langfuse.observation.metadata.cost_usd": 0.25,
        "langfuse.observation.metadata.user_id": "42",
        "langfuse.observation.metadata.cli_version": "1.7.0",
        "langfuse.observation.metadata.pi_version": "0.70.0",
        "langfuse.trace.name": "axon-prompt",
        "session.id": "session-1",
    }


def test_metadata_values_keep_their_types() -> None:
    root = by_id(lf.translate(full_trace()))[ROOT]
    values = {item.key: item.value for item in root.attributes}
    assert values["langfuse.observation.metadata.inference_calls"].WhichOneof("value") == "int_value"
    assert values["langfuse.observation.metadata.cost_usd"].WhichOneof("value") == "double_value"
    assert values["langfuse.observation.metadata.safehouse"].WhichOneof("value") == "bool_value"
    tool_span = by_id(lf.translate(full_trace()))[TOOL]
    assert {item.key: item.value for item in tool_span.attributes}[
        "langfuse.observation.metadata.exit_code"
    ].WhichOneof("value") == "int_value"


def test_subagent_never_sets_trace_fields() -> None:
    subagent = by_id(lf.translate(full_trace()))[SUBAGENT]
    assert subagent.name == "reviewer"
    assert subagent.parent_span_id == NESTED
    values = attrs(subagent)
    assert "langfuse.trace.name" not in values and "session.id" not in values
    assert values["langfuse.observation.metadata.session_id"] == "child-session"
    request = request_with_resource()
    agent(request, SUBAGENT, NESTED)
    assert lf.translate(request)[0].name == "axon-subagent"


def test_tool_observations_reparent_to_the_declared_langfuse_parent() -> None:
    spans = by_id(lf.translate(full_trace()))
    top = spans[TOOL]
    assert top.name == "bash"
    assert top.parent_span_id == ROOT
    assert attrs(top) == {
        "langfuse.observation.type": "tool",
        "langfuse.observation.input": '{"command":"ls"}',
        "langfuse.observation.output": "README.md",
        "langfuse.observation.metadata.tool_call_id": "call-1",
        "langfuse.observation.metadata.outcome": "ok",
        "langfuse.observation.metadata.source": "builtin",
        "langfuse.observation.metadata.exit_code": 0,
        "langfuse.observation.metadata.output_size": 9,
    }
    assert spans[NESTED].parent_span_id == TOOL


@pytest.mark.parametrize(
    "parent", [None, "", "B7AD6B7169203331", "b7ad6b716920333", "b7ad6b71692033311", "0" * 16, "zz" * 8]
)
def test_invalid_declared_parent_keeps_the_otel_parent(parent: str | None) -> None:
    request = request_with_resource()
    if parent is None:
        tool(request)
    else:
        tool(request, **{"axon.observation.parent_id": parent})
    assert lf.translate(request)[0].parent_span_id == TURN
    request = request_with_resource()
    tool(request, **{"axon.observation.parent_id": 7})
    assert lf.translate(request)[0].parent_span_id == TURN


COMPACTION = bytes.fromhex("7777777777777777")


def compaction(
    request: ExportTraceServiceRequest, parent: bytes = ROOT, status: Status | None = None, **attributes: object
) -> Span:
    return add_span(
        request,
        "pi.session.compaction",
        COMPACTION,
        parent,
        status,
        **{"axon__langfuse__linked": True, "session.id": "session-1", **attributes},
    )


def test_compaction_nests_under_the_prompt_with_its_summary_and_metadata() -> None:
    request = request_with_resource()
    agent(request)
    compaction(
        request,
        **{
            "pi.compaction.reason": "overflow",
            "pi.compaction.trigger": "overflow",
            "pi.compaction.model": "litellm/summary",
            "pi.compaction.will_retry": True,
            "pi.compaction.tokens_before": 190_000,
            "pi.compaction.outcome": "ok",
            "gen_ai.usage.output_tokens": 800,
            "gen_ai.output.messages": OUTPUT,
            "pi.private.attribute": "dropped",
        },
    )
    span = by_id(lf.translate(request))[COMPACTION]
    assert span.name == "compaction"
    assert span.parent_span_id == ROOT
    assert attrs(span) == {
        "langfuse.observation.type": "span",
        "langfuse.observation.output": '[{"role":"assistant","content":"hello"}]',
        "langfuse.observation.metadata.reason": "overflow",
        "langfuse.observation.metadata.trigger": "overflow",
        "langfuse.observation.metadata.model": "litellm/summary",
        "langfuse.observation.metadata.will_retry": True,
        "langfuse.observation.metadata.tokens_before": 190_000,
        "langfuse.observation.metadata.outcome": "ok",
        "langfuse.observation.metadata.output_tokens": 800,
    }


def test_compaction_between_prompts_is_its_own_trace_in_the_session() -> None:
    request = request_with_resource()
    compaction(request, parent=b"", **{"pi.compaction.outcome": "ok"})
    values = attrs(lf.translate(request)[0])
    assert values["langfuse.trace.name"] == "axon-compaction"
    assert values["session.id"] == "session-1"


@pytest.mark.parametrize(
    ("outcome", "status", "expected"),
    [
        ("ok", None, None),
        ("skipped", None, ("WARNING", "compaction skipped")),
        ("aborted", None, ("WARNING", "compaction aborted")),
        (
            "failed",
            Status(code=Status.STATUS_CODE_ERROR, message="Configured compaction timed out"),
            (
                "ERROR",
                "Configured compaction timed out",
            ),
        ),
    ],
)
def test_compaction_levels(outcome: str, status: Status | None, expected: tuple[str, str] | None) -> None:
    request = request_with_resource()
    compaction(request, status=status, **{"pi.compaction.outcome": outcome})
    values = attrs(lf.translate(request)[0])
    if expected is None:
        assert "langfuse.observation.level" not in values
    else:
        assert (values["langfuse.observation.level"], values["langfuse.observation.status_message"]) == expected


def test_unlinked_compaction_is_never_forwarded() -> None:
    request = request_with_resource()
    compaction(request, axon__langfuse__linked=False)
    assert lf.translate(request) == []


@pytest.mark.parametrize(
    "raw,expected",
    [
        (INPUT, '[{"role":"user","content":"hi\\nx"}]'),
        ("not json", "not json"),
        ('{"role":"user"}', '{"role":"user"}'),
        ('["text"]', '["text"]'),
        ("[" * 100_000, "[" * 100_000),
        (
            '[{"role":"assistant","parts":[{"type":"tool_call","name":"bash"},{"type":"text","content":"ünï"}]}]',
            '[{"role":"assistant","content":"ünï"}]',
        ),
        ('[{"parts":"x"}]', '[{"role":"unknown","content":""}]'),
    ],
)
def test_agent_message_conversion(raw: str, expected: str) -> None:
    assert lf.convert_messages(raw) == expected


def test_malformed_agent_content_passes_through() -> None:
    request = request_with_resource()
    agent(request, **{"gen_ai.input.messages": "{broken", "gen_ai.output.messages": "plain"})
    values = attrs(lf.translate(request)[0])
    assert values["langfuse.observation.input"] == "{broken"
    assert values["langfuse.observation.output"] == "plain"


ERROR = Status(code=Status.STATUS_CODE_ERROR, message="tool failed")


@pytest.mark.parametrize(
    "builder,status,attributes,level,message",
    [
        (tool, None, {"pi.tool.outcome": "ok"}, None, None),
        (tool, ERROR, {"pi.tool.outcome": "error", "error.message": "other"}, "ERROR", "tool failed"),
        (tool, Status(code=Status.STATUS_CODE_ERROR), {"error.message": "exit 1"}, "ERROR", "exit 1"),
        (tool, Status(code=Status.STATUS_CODE_ERROR), {}, "ERROR", None),
        (tool, None, {"pi.tool.outcome": "aborted"}, "WARNING", "tool aborted"),
        (tool, None, {"pi.tool.outcome": "interrupted", "error.message": "ctrl-c"}, "WARNING", "ctrl-c"),
        (agent, None, {"pi.interaction.outcome": "settled", "pi.stop_reason": "stop"}, None, None),
        (agent, None, {}, None, None),
        (agent, None, {"pi.interaction.outcome": "superseded"}, "WARNING", "interaction superseded"),
        (agent, None, {"pi.interaction.outcome": "settled", "pi.stop_reason": "aborted"}, "WARNING", "aborted"),
        (agent, ERROR, {"pi.interaction.outcome": "settled", "pi.stop_reason": "error"}, "ERROR", "tool failed"),
    ],
)
def test_levels_and_status_messages(
    builder: object, status: Status | None, attributes: dict, level: str | None, message: str | None
) -> None:
    request = request_with_resource()
    span = builder(request, **attributes)
    if status is not None:
        span.status.CopyFrom(status)
    result = lf.translate(request)[0]
    values = attrs(result)
    assert values.get("langfuse.observation.level") == level
    assert values.get("langfuse.observation.status_message") == message
    assert result.status == span.status
    assert not any(key.endswith("error_message") for key in values)


def test_environment_is_set_on_every_observation() -> None:
    spans = lf.translate(full_trace(), "production")
    assert spans and all(attrs(span)["langfuse.environment"] == "production" for span in spans)
    assert all("langfuse.environment" not in attrs(span) for span in lf.translate(full_trace()))


def test_langfuse_request_uses_one_empty_resource_and_the_sdk_scope() -> None:
    request = lf.langfuse_request(lf.translate(full_trace()))
    assert len(request.resource_spans) == 1
    group = request.resource_spans[0]
    assert len(group.resource.attributes) == 0
    assert len(group.scope_spans) == 1
    assert group.scope_spans[0].scope.name == "langfuse-sdk"
    assert len(group.scope_spans[0].spans) == 4


def test_strip_content_from_spans_and_events_only() -> None:
    request = full_trace()
    span = add_span(
        request,
        "x",
        bytes.fromhex("7777777777777777"),
        events={"gen_ai.system_instructions": "secret prompt", "keep": "yes"},
        **{"gen_ai.input.messages": "secret prompt", "keep.me": "yes"},
    )
    before = len(request.resource_spans[0].scope_spans[0].spans)
    lf.strip_content(request)
    body = request.SerializeToString()
    for key in lf.CONTENT_KEYS:
        assert key.encode() not in body
    assert b"secret prompt" not in body and b"README.md" not in body
    assert len(request.resource_spans[0].scope_spans[0].spans) == before
    assert attrs(span) == {"keep.me": "yes"}
    assert {item.key for item in span.events[0].attributes} == {"keep"}
    assert attrs(by_id(request.resource_spans[0].scope_spans[0].spans)[TOOL])["pi.tool.outcome"] == "ok"


# Exporter


def settings(**overrides: object) -> LangfuseSettings:
    base = LangfuseSettings("https://langfuse.example.test/prefix", "pk-lf-public", SECRET, flush_interval_ms=60000)
    return replace(base, **overrides)


class Upstream:
    def __init__(self, *responses: object) -> None:
        self.responses = list(responses)
        self.requests: list[httpx.Request] = []
        self.received = asyncio.Event()

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self.received.set()
        response = self.responses.pop(0) if self.responses else 200
        if isinstance(response, Exception):
            raise response
        if isinstance(response, tuple):
            return httpx.Response(response[0], headers=response[1])
        return httpx.Response(response)

    def spans(self, index: int) -> list[Span]:
        request = ExportTraceServiceRequest()
        request.ParseFromString(self.requests[index].content)
        return list(request.resource_spans[0].scope_spans[0].spans)


def exporter(upstream: Upstream, **overrides: object) -> tuple[lf.LangfuseExporter, list[float]]:
    sleeps: list[float] = []

    async def sleep(delay: float) -> None:
        sleeps.append(delay)

    client = httpx.AsyncClient(transport=httpx.MockTransport(upstream.handler))
    return lf.LangfuseExporter(settings(**overrides), client, sleep=sleep), sleeps


def spans(count: int, size: int = 0) -> list[Span]:
    result = []
    for index in range(count):
        span = Span(trace_id=TRACE, span_id=(index + 1).to_bytes(8, "big"), name="tool")
        if size:
            span.attributes.add(key="langfuse.observation.output").value.string_value = "x" * size
        result.append(span)
    return result


async def received(upstream: Upstream, count: int) -> None:
    async with asyncio.timeout(2):
        while len(upstream.requests) < count:
            upstream.received.clear()
            await upstream.received.wait()


def test_export_request_shape_and_flush_on_close() -> None:
    async def run() -> None:
        upstream = Upstream()
        export, _ = exporter(upstream)
        export.start()
        export.enqueue(spans(3))
        await asyncio.sleep(0.05)
        assert upstream.requests == []
        await export.close()
        await export.client.aclose()
        assert len(upstream.requests) == 1
        request = upstream.requests[0]
        assert str(request.url) == "https://langfuse.example.test/prefix/api/public/otel/v1/traces"
        assert (
            request.headers["authorization"] == "Basic " + base64.b64encode(f"pk-lf-public:{SECRET}".encode()).decode()
        )
        assert request.headers["content-type"] == "application/x-protobuf"
        assert request.headers["x-langfuse-ingestion-version"] == "4"
        assert len(upstream.spans(0)) == 3
        assert export.queued == 0
        assert SECRET not in repr(export)

    asyncio.run(run())


def test_batches_flush_by_count() -> None:
    async def run() -> None:
        upstream = Upstream()
        export, _ = exporter(upstream, max_batch_spans=2)
        export.start()
        export.enqueue(spans(1))
        await asyncio.sleep(0.05)
        assert upstream.requests == []
        export.enqueue(spans(1))
        await received(upstream, 1)
        assert len(upstream.spans(0)) == 2
        export.enqueue(spans(5))
        await received(upstream, 4)
        assert [len(upstream.spans(index)) for index in range(1, 4)] == [2, 2, 1]
        await export.close()
        await export.client.aclose()

    asyncio.run(run())


def test_batches_flush_by_interval() -> None:
    async def run() -> None:
        upstream = Upstream()
        export, _ = exporter(upstream, flush_interval_ms=100)
        export.start()
        export.enqueue(spans(1))
        await received(upstream, 1)
        assert len(upstream.spans(0)) == 1
        await export.close()
        await export.client.aclose()

    asyncio.run(run())


def test_batches_are_capped_by_serialized_size() -> None:
    async def run() -> None:
        upstream = Upstream()
        export, _ = exporter(upstream)
        export.start()
        export.enqueue(spans(4, size=1_200_000))
        await export.close()
        await export.client.aclose()
        assert [len(upstream.spans(index)) for index in range(len(upstream.requests))] == [2, 2]
        assert all(len(request.content) < 3 * 1024 * 1024 for request in upstream.requests)

    asyncio.run(run())


@pytest.mark.parametrize(
    "responses,attempts,sleeps",
    [
        ([503, 200], 2, [0.5]),
        ([httpx.ConnectError("down"), httpx.ReadTimeout("slow"), 200], 3, [0.5, 1.0]),
        ([(429, {"Retry-After": "3"}), 200], 2, [3.0]),
        ([(503, {"Retry-After": "120"}), 200], 2, [10.0]),
        ([(502, {"Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT"}), 200], 2, [0.5]),
        ([504, 503, 503, 200], 3, [0.5, 1.0]),
        ([400], 1, []),
        ([401], 1, []),
        ([500], 1, []),
    ],
)
def test_retries(responses: list, attempts: int, sleeps: list[float], caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.WARNING, logger="app.proxies.langfuse")

    async def run() -> list[float]:
        upstream = Upstream(*responses)
        export, slept = exporter(upstream)
        export.start()
        export.enqueue(spans(2))
        await export.close()
        await export.client.aclose()
        assert len(upstream.requests) == attempts
        assert len({request.content for request in upstream.requests}) == 1
        return slept

    assert asyncio.run(run()) == sleeps
    for record in caplog.records:
        message = record.getMessage()
        assert SECRET not in message and "pk-lf" not in message and "langfuse.example.test" not in message
    if responses[0] in (400, 401, 500):
        assert f"status={responses[0]}" in caplog.text


def test_overflow_drops_newest_and_warns_once_per_minute(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.WARNING, logger="app.proxies.langfuse")

    async def run() -> None:
        upstream = Upstream()
        export, _ = exporter(upstream, max_queue_spans=100, max_batch_spans=5000)
        batch = spans(150)
        export.enqueue(batch)
        assert (export.queued, export.dropped) == (100, 50)
        export.enqueue(spans(10))
        assert (export.queued, export.dropped) == (100, 60)
        export.start()
        await export.close()
        await export.client.aclose()
        sent = upstream.spans(0)
        assert [span.span_id for span in sent] == [span.span_id for span in batch[:100]]

    asyncio.run(run())
    warnings = [record.getMessage() for record in caplog.records if record.name == "app.proxies.langfuse"]
    assert warnings == [
        "Langfuse export queue full dropped_spans=50 total_dropped_spans=50 queued_spans=100 queued_bytes="
        f"{sum(span.ByteSize() + 16 for span in spans(100))}"
    ]


def test_queue_is_bounded_by_bytes_before_span_count(monkeypatch: pytest.MonkeyPatch) -> None:
    # Content-heavy spans fill memory long before MAX_QUEUE_SPANS while Langfuse is down.
    monkeypatch.setattr(lf, "MAX_QUEUE_BYTES", 1_000_000)

    async def run() -> None:
        export, _ = exporter(Upstream(), max_queue_spans=10_000, max_batch_spans=5000)
        export.enqueue(spans(20, size=200_000))
        assert (export.queued, export.dropped) == (4, 16)
        assert export.queued_bytes <= 1_000_000
        export.start()
        await export.close()
        await export.client.aclose()
        assert (export.queued, export.queued_bytes) == (0, 0)

    asyncio.run(run())


def test_close_is_bounded_when_langfuse_hangs(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.WARNING, logger="app.proxies.langfuse")

    async def run() -> None:
        async def hang(request: httpx.Request) -> httpx.Response:
            await asyncio.Event().wait()
            raise AssertionError

        client = httpx.AsyncClient(transport=httpx.MockTransport(hang))
        export = lf.LangfuseExporter(settings(max_batch_spans=1), client)
        export.start()
        export.enqueue(spans(3))
        async with asyncio.timeout(2):
            await export.close(deadline=0.1)
        await client.aclose()
        assert export.queued == 0
        export.enqueue(spans(1))
        assert export.queued == 0

    asyncio.run(run())
    assert "flush timed out" in caplog.text


# Ingest integration


def trace_body() -> bytes:
    request = full_trace()
    # Client-supplied identity must already be rewritten before translation.
    request.resource_spans[0].scope_spans[0].spans[1].attributes.add(key="axon.user_id").value.string_value = "spoof"
    return request.SerializeToString()


HEADERS = {"Authorization": "Bearer session-secret", "Content-Type": "application/x-protobuf"}


def ingest_app(monkeypatch: pytest.MonkeyPatch, *, forward_content: bool = False, collector: int = 200) -> tuple:
    app, upstream, seen, response = setup(monkeypatch)
    response.status = collector
    runtime = app.state.otel_proxy
    runtime.settings = replace(runtime.settings, forward_content=forward_content, langfuse=settings())
    export_upstream = Upstream()
    runtime.langfuse = lf.LangfuseExporter(
        settings(environment="production"),
        httpx.AsyncClient(transport=httpx.MockTransport(export_upstream.handler)),
    )
    return app, upstream, seen, runtime.langfuse


@pytest.mark.parametrize("collector", [200, 503])
def test_ingest_enqueues_before_forwarding_and_strips_collector_content(
    monkeypatch: pytest.MonkeyPatch, collector: int
) -> None:
    async def run() -> None:
        app, upstream, seen, export = ingest_app(monkeypatch, collector=collector)
        async with (
            upstream,
            export.client,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://backend.test") as client,
        ):
            response = await client.post("/api/v1/otel/v1/traces", content=trace_body(), headers=HEADERS)
        assert response.status_code == collector
        assert export.queued == 4
        queued = by_id(list(export._queue))
        assert attrs(queued[ROOT])["langfuse.observation.metadata.user_id"] == "42"
        assert attrs(queued[ROOT])["langfuse.environment"] == "production"
        assert attrs(queued[TOOL])["langfuse.observation.output"] == "README.md"
        forwarded = ExportTraceServiceRequest()
        forwarded.ParseFromString(seen[0].content)
        assert len(forwarded.resource_spans[0].scope_spans[0].spans) == 7
        assert b"README.md" not in seen[0].content and b"hello" not in seen[0].content
        assert b"gen_ai.tool.call.id" in seen[0].content

    asyncio.run(run())


def test_ingest_enqueues_when_the_collector_is_unreachable(monkeypatch: pytest.MonkeyPatch) -> None:
    async def run() -> None:
        app, upstream, _, export = ingest_app(monkeypatch)

        def down(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("collector down")

        app.state.otel_proxy.client = httpx.AsyncClient(transport=httpx.MockTransport(down))
        async with (
            app.state.otel_proxy.client,
            upstream,
            export.client,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://backend.test") as client,
        ):
            response = await client.post("/api/v1/otel/v1/traces", content=trace_body(), headers=HEADERS)
        assert response.status_code == 503
        assert export.queued == 4

    asyncio.run(run())


def test_forward_content_keeps_collector_content(monkeypatch: pytest.MonkeyPatch) -> None:
    async def run() -> None:
        app, upstream, seen, export = ingest_app(monkeypatch, forward_content=True)
        async with (
            upstream,
            export.client,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://backend.test") as client,
        ):
            assert (
                await client.post("/api/v1/otel/v1/traces", content=trace_body(), headers=HEADERS)
            ).status_code == 200
        assert b"README.md" in seen[0].content and b"gen_ai.output.messages" in seen[0].content

    asyncio.run(run())


def test_content_is_stripped_without_langfuse(monkeypatch: pytest.MonkeyPatch) -> None:
    async def run() -> None:
        app, upstream, seen, _ = setup(monkeypatch)
        assert app.state.otel_proxy.langfuse is None
        async with (
            upstream,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://backend.test") as client,
        ):
            assert (
                await client.post("/api/v1/otel/v1/traces", content=trace_body(), headers=HEADERS)
            ).status_code == 200
        assert b"README.md" not in seen[0].content

    asyncio.run(run())


@pytest.mark.parametrize("signal", ["metrics", "logs"])
def test_other_signals_are_not_translated(monkeypatch: pytest.MonkeyPatch, signal: str) -> None:
    async def run() -> None:
        app, upstream, seen, export = ingest_app(monkeypatch)
        async with (
            upstream,
            export.client,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://backend.test") as client,
        ):
            response = await client.post(
                f"/api/v1/otel/v1/{signal}", content=payload(signal).SerializeToString(), headers=HEADERS
            )
        assert response.status_code == 200
        assert export.queued == 0
        assert len(seen) == 1

    asyncio.run(run())


def test_request_path_never_waits_on_langfuse(monkeypatch: pytest.MonkeyPatch) -> None:
    async def run() -> None:
        app, upstream, seen, _ = setup(monkeypatch)
        started = asyncio.Event()

        async def hang(request: httpx.Request) -> httpx.Response:
            started.set()
            await asyncio.Event().wait()
            raise AssertionError

        export = lf.LangfuseExporter(
            settings(max_batch_spans=1), httpx.AsyncClient(transport=httpx.MockTransport(hang))
        )
        app.state.otel_proxy.langfuse = export
        export.start()
        async with (
            upstream,
            export.client,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://backend.test") as client,
        ):
            async with asyncio.timeout(2):
                for _ in range(3):
                    response = await client.post("/api/v1/otel/v1/traces", content=trace_body(), headers=HEADERS)
                    assert response.status_code == 200
                await started.wait()
            assert len(seen) == 3
            await export.close(deadline=0.1)

    asyncio.run(run())


def test_runtime_close_flushes_and_closes_clients(monkeypatch: pytest.MonkeyPatch) -> None:
    async def run() -> None:
        app, upstream, _, export = ingest_app(monkeypatch)
        export.start()
        export.enqueue(spans(2))
        collector = app.state.otel_proxy.client
        await otel.close_otel_proxy(app)
        assert app.state.otel_proxy is None
        assert export.client.is_closed and collector.is_closed
        assert export.queued == 0
        assert upstream is collector

    asyncio.run(run())


def test_translation_failure_never_blocks_the_collector(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.ERROR, logger="app.proxies.otel")

    def broken(message: ExportTraceServiceRequest, environment: str | None) -> list[Span]:
        raise RuntimeError("README.md secret content")

    monkeypatch.setattr(otel, "translate", broken)

    async def run() -> None:
        app, upstream, seen, export = ingest_app(monkeypatch)
        async with (
            upstream,
            export.client,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://backend.test") as client,
        ):
            response = await client.post("/api/v1/otel/v1/traces", content=trace_body(), headers=HEADERS)
        assert response.status_code == 200
        assert export.queued == 0
        assert b"README.md" not in seen[0].content

    asyncio.run(run())
    assert "Langfuse translation failed error=RuntimeError" in caplog.text
    assert "secret content" not in caplog.text
