/**
 * Conversation and tool content for the managed `captureContent` policy.
 *
 * Off by default: without the policy nothing here runs and the data policy's "never collected"
 * list holds. With it, the prompt, the final answer, and each tool's arguments and result are
 * attached to their spans so the backend can build the Langfuse agent view. Every value is
 * bounded before any pattern runs over it and passed through credential redaction; content keeps
 * paths and whitespace, which the error-excerpt sanitizer would remove.
 */

/** Characters kept per content value; LiteLLM's generations carry the complete exchange. */
export const MAX_CONTENT_CHARACTERS = 32_000;
/** Headroom so a credential cut at the limit is still matched whole before the final cut. */
const REDACTION_MARGIN = 512;

const PRIVATE_KEY = /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g;
const CREDENTIAL_URL = /(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_ASSIGNMENT =
  /(["']?\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key|secret)["']?\s*[=:]\s*)("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;}]+)/gi;
// Opaque credentials that need no key name: provider keys, GitHub/Slack/AWS tokens, JWTs.
const OPAQUE_TOKEN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|pk-lf-[A-Za-z0-9-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;

/** Removes credentials; best-effort pattern matching like every other redaction here. */
export function redactContent(text: string): string {
  return text
    .replace(PRIVATE_KEY, "<private-key>")
    .replace(CREDENTIAL_URL, "$1<credentials>@")
    .replace(BEARER, "Bearer <redacted>")
    .replace(SECRET_ASSIGNMENT, "$1<redacted>")
    .replace(OPAQUE_TOKEN, "<redacted>");
}

/** Bounded, redacted content; the marker says how much was cut. */
export function boundedContent(text: string): string {
  if (text.length <= MAX_CONTENT_CHARACTERS) return redactContent(text);
  const kept = redactContent(text.slice(0, MAX_CONTENT_CHARACTERS + REDACTION_MARGIN)).slice(
    0,
    MAX_CONTENT_CHARACTERS,
  );
  return `${kept}\n[truncated ${text.length - MAX_CONTENT_CHARACTERS} characters]`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text of a Pi message or tool result: strings and text parts, images as placeholders. */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let length = 0;
  for (const part of content) {
    if (!isRecord(part)) continue;
    const text =
      part["type"] === "text" && typeof part["text"] === "string"
        ? part["text"]
        : part["type"] === "image"
          ? "[image]"
          : undefined;
    if (!text) continue;
    parts.push(text);
    length += text.length;
    // Only the bounded prefix is ever kept; stop copying a huge result early.
    if (length > MAX_CONTENT_CHARACTERS + REDACTION_MARGIN) break;
  }
  return parts.join("\n");
}

// Control characters other than tab/newline/CR, which JSON escapes to six characters each.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const JSON_EXPANDING = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * OpenTelemetry GenAI message JSON for one text message. The text loses control characters
 * (terminal escapes) and lone surrogates, so escaping at most doubles it and the JSON stays well
 * under the span attribute limit, which would otherwise cut it mid-document.
 */
export function textMessages(
  role: "user" | "assistant",
  text: string,
  finishReason?: string,
): string {
  const content = boundedContent(text).replace(JSON_EXPANDING, "").toWellFormed();
  return JSON.stringify([
    {
      role,
      parts: [{ type: "text", content }],
      ...(finishReason ? { finish_reason: finishReason } : {}),
    },
  ]);
}

/** A tool's arguments as JSON text; a value JSON cannot encode still shows what was passed. */
export function toolArgumentsContent(args: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(args ?? {}) ?? "";
  } catch {
    text = String(args);
  }
  return boundedContent(text);
}

/** A tool result's text (`{ content: [...] }` from Pi, or a bare value from custom tools). */
export function toolResultContent(result: unknown): string {
  const content = isRecord(result) ? result["content"] : result;
  return boundedContent(messageText(content));
}
