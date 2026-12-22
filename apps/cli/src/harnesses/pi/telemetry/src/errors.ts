import { sanitizeText } from "./sanitization.ts";

/** Longest exported error snippet, after redaction. */
export const MAX_ERROR_SNIPPET_LENGTH = 200;
/** Characters inspected around the exported end; the cut lies far from the exported text. */
const ERROR_WINDOW_LENGTH = 4_000;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are the target.
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are the target.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// Opaque credentials that need no key name: provider keys, GitHub/Slack/AWS tokens, JWTs.
const KNOWN_TOKEN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
// Any long unbroken run of key-like characters (hashes, keys, base64 blobs, cut private keys).
const LONG_OPAQUE_RUN = /[A-Za-z0-9+/=_-]{40,}/g;

/**
 * Bounded, redacted excerpt of failure text. `fromEnd` keeps the tail, where shell tools append
 * their status line. Best effort: pattern redaction cannot prove arbitrary text is free of secrets.
 */
export function errorSnippet(
  text: string,
  cwd: string,
  options: { readonly fromEnd?: boolean; readonly maximum?: number } = {},
): string | undefined {
  const maximum = options.maximum ?? MAX_ERROR_SNIPPET_LENGTH;
  const window =
    text.length > ERROR_WINDOW_LENGTH
      ? options.fromEnd
        ? text.slice(-ERROR_WINDOW_LENGTH)
        : text.slice(0, ERROR_WINDOW_LENGTH)
      : text;
  const plain = window.replace(ANSI_ESCAPE, "").replace(CONTROL_CHARACTERS, " ");
  // Redaction may lengthen the window, so only the final cut below may truncate: a head-keeping cap
  // here would drop the tail that `fromEnd` exists to keep.
  const redacted = sanitizeText(plain, cwd, Number.POSITIVE_INFINITY)
    .replace(KNOWN_TOKEN, "<redacted>")
    .replace(LONG_OPAQUE_RUN, "<redacted>")
    .trim();
  if (!redacted) return undefined;
  if (redacted.length <= maximum) return redacted;
  return options.fromEnd
    ? `…${redacted.slice(-(maximum - 1)).trimStart()}`
    : `${redacted.slice(0, maximum - 1).trimEnd()}…`;
}

/**
 * Text parts of a tool result; images and structured payloads are ignored. `fromEnd` collects from
 * the last part backwards, so a tail snippet still sees the status line a shell tool appends.
 */
export function toolResultText(
  result: unknown,
  options: { readonly fromEnd?: boolean } = {},
): string {
  if (result === null || typeof result !== "object") return "";
  const content = (result as Record<string, unknown>)["content"];
  if (!Array.isArray(content)) return "";
  const ordered = options.fromEnd ? [...content].reverse() : content;
  const parts: string[] = [];
  let length = 0;
  for (const part of ordered) {
    if (part === null || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    if (record["type"] !== "text" || typeof record["text"] !== "string") continue;
    parts.push(record["text"]);
    length += record["text"].length;
    // The snippet reads at most a window from either end; keep memory bounded for huge outputs.
    if (length > 4 * ERROR_WINDOW_LENGTH) break;
  }
  if (options.fromEnd) parts.reverse();
  return parts.join("\n");
}

/**
 * Whether the text states one of `codes` as an HTTP status ("status 503", "HTTP/1.1 429",
 * "error code: 529"), not as a line number, offset, or token count. `leading` also accepts a
 * status that opens the message ("400 messages.0.content: …"), the provider SDKs' format.
 */
function statesStatus(text: string, codes: string, leading = false): boolean {
  const named = `\\b(?:status|http(?:/[\\d.]+)?|error)\\W{0,3}(?:code\\W{0,3})?(?:${codes})\\b`;
  return new RegExp(leading ? `^\\s*(?:${codes})\\b|${named}` : named, "i").test(text);
}

/** Bounded tool failure kinds, exported as `pi.tool.error.kind`. */
export const TOOL_ERROR_KINDS = [
  "non_zero_exit",
  "timeout",
  "blocked",
  "cancelled",
  "truncated_call",
  "invalid_arguments",
  "tool_not_found",
  "edit_mismatch",
  "not_found",
  "permission_denied",
  "auth_error",
  "rate_limit",
  "network_error",
  "server_error",
  "other",
] as const;
export type ToolErrorKind = (typeof TOOL_ERROR_KINDS)[number];

const TERMINAL_BLOCK_MESSAGES =
  /terminal block list|cannot verify the block list|explicit approval is unavailable|terminal approval queue is full|terminal execution blocked|must include a boolean requires_approval|invalid terminal command|tool execution was blocked/i;

export function classifyToolError(
  toolName: string,
  text: string,
  exitCode: number | undefined,
): ToolErrorKind {
  if (exitCode !== undefined && exitCode !== 0) return "non_zero_exit";
  if (/response hit the output token limit/i.test(text)) return "truncated_call";
  if (TERMINAL_BLOCK_MESSAGES.test(text)) return "blocked";
  // Codemode answers a direct call of a tool only its scripts reach with its own text (Pi 1.11).
  if (/^Tool \S+ (?:not found$|is not available as a direct tool call\b)/m.test(text))
    return "tool_not_found";
  if (/Command timed out after|\btimed? ?out\b|\bETIMEDOUT\b|deadline exceeded/i.test(text))
    return "timeout";
  if (/^(?:Operation aborted|Command aborted|Terminal execution cancelled)$/im.test(text))
    return "cancelled";
  if (
    /Validation failed for tool|Invalid (?:arguments?|parameters?|input)|must have required propert|is not valid JSON|Unexpected token .* in JSON/i.test(
      text,
    )
  )
    return "invalid_arguments";
  if (
    toolName === "edit" &&
    /could not find|not found in|must (?:be unique|match)|occurrences|no changes/i.test(text)
  )
    return "edit_mismatch";
  if (
    statesStatus(text, "401|403") ||
    /unauthori[sz]ed|forbidden|token scope|invalid (?:api )?key/i.test(text)
  )
    return "auth_error";
  if (statesStatus(text, "429") || /rate.?limit|too many requests/i.test(text)) return "rate_limit";
  if (
    /\bE(?:CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|PIPE)\b|socket hang up|fetch failed|network error/i.test(
      text,
    )
  )
    return "network_error";
  if (
    statesStatus(text, "5\\d\\d") ||
    /internal ?server ?error|bad ?gateway|service ?unavailable/i.test(text)
  )
    return "server_error";
  if (/\bEACCES\b|\bEPERM\b|permission denied|operation not permitted/i.test(text))
    return "permission_denied";
  if (/\bENOENT\b|no such file|does not exist|not found/i.test(text)) return "not_found";
  return "other";
}

/** A failed tool execution: bounded kind plus a redacted excerpt of the failure text. */
export class ToolExecutionError extends Error {
  readonly kind: ToolErrorKind;

  constructor(kind: ToolErrorKind = "other", snippet?: string) {
    super(snippet ?? "Tool execution failed");
    this.name = "tool_execution_error";
    this.kind = kind;
  }
}

/** `mcp__<server>__<tool>` names the MCP server; other tools have none. */
export function mcpServerName(toolName: string): string | undefined {
  const match = /^mcp__(.+?)__./.exec(toolName);
  return match?.[1];
}

/** Bounded inference failure kinds, exported as `error.type` on LLM spans and metrics. */
export const LLM_ERROR_TYPES = [
  "rate_limit",
  "overloaded",
  "context_length_exceeded",
  "auth_error",
  "timeout",
  "network_error",
  "content_filter",
  "server_error",
  "stream_error",
  "http_error",
  "provider_error",
] as const;
export type LlmErrorType = (typeof LLM_ERROR_TYPES)[number];

const CONTEXT_LENGTH =
  /context.?(?:length|window)|prompt is too long|maximum context|too many (?:input )?tokens|input (?:is )?too long|exceeds? the (?:maximum|max)/i;
const CONTENT_FILTER = /content.?(?:filter|policy)|safety|guardrail|policy violation/i;

export function classifyLlmError(
  message: string | undefined,
  status: number | undefined,
): LlmErrorType {
  const text = message ?? "";
  // A failure status the provider returned outranks anything the message happens to contain.
  if (status === 429) return "rate_limit";
  if (status === 529) return "overloaded";
  if (status === 401 || status === 403) return "auth_error";
  if (status !== undefined && status >= 400) {
    // The body can still name the precise cause.
    if (/rate.?limit|too many requests|quota exceeded/i.test(text)) return "rate_limit";
    if (CONTEXT_LENGTH.test(text)) return "context_length_exceeded";
    if (CONTENT_FILTER.test(text)) return "content_filter";
    if (status === 408) return "timeout";
    return status >= 500 ? "server_error" : "http_error";
  }
  // No failure status (none recorded, or a 2xx whose stream failed): the message is all there is.
  if (statesStatus(text, "429", true) || /rate.?limit|too many requests|quota exceeded/i.test(text))
    return "rate_limit";
  if (statesStatus(text, "529", true) || /overloaded/i.test(text)) return "overloaded";
  if (CONTEXT_LENGTH.test(text)) return "context_length_exceeded";
  if (
    statesStatus(text, "401|403", true) ||
    /unauthori[sz]ed|forbidden|authentication|invalid (?:api )?key/i.test(text)
  )
    return "auth_error";
  if (/\btimed? ?out\b|timeout|\bETIMEDOUT\b|deadline exceeded/i.test(text)) return "timeout";
  if (
    /\bE(?:CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|PIPE)\b|socket hang up|fetch failed|network|other side closed|\bUND_ERR|terminated/i.test(
      text,
    )
  )
    return "network_error";
  if (CONTENT_FILTER.test(text)) return "content_filter";
  if (
    statesStatus(text, "5\\d\\d", true) ||
    /internal ?server ?error|bad ?gateway|service ?unavailable|server ?error/i.test(text)
  )
    return "server_error";
  // The provider accepted the request (2xx) but the stream ended with an error.
  if (status !== undefined && status < 300) return "stream_error";
  return "provider_error";
}
