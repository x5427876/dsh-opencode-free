import type { FetchFunction } from "@earendil-works/pi-ai";
import { UNRESOLVED_429_PATTERN } from "./zen-failures.js";

/**
 * Zen routes `x-opencode-session` to a sticky backend so
 * `reasoning.encrypted_content` replays normally. After idle expiry or long
 * tasks Zen can move the session to a different instance that no longer holds
 * the encryption key, and the upstream rejects the replay with 400.
 */
export function isEncryptedContentError(status: number, bodyText: string): boolean {
  if (status !== 400) return false;
  return /encrypted[_ ]content/i.test(bodyText);
}

/**
 * Drop stale Responses `reasoning` items so a retried request looks like a
 * fresh session (which Zen always accepts). Function-call item ids are also
 * dropped while `call_id` is kept. Returns null when there is nothing to strip.
 */
export function stripStaleReasoning(payload: unknown): unknown | null {
  if (!payload || typeof payload !== "object") return null;
  const input = (payload as { input?: unknown }).input;
  if (!Array.isArray(input)) return null;
  if (!input.some((item) => (item as { type?: unknown })?.type === "reasoning")) return null;
  const nextInput = input
    .filter((item) => (item as { type?: unknown })?.type !== "reasoning")
    .map((item) => {
      const typed = item as { type?: unknown; id?: unknown } | null;
      if (
        (typed?.type === "function_call" || typed?.type === "custom_tool_call") &&
        typeof typed.id === "string"
      ) {
        const { id: _dropped, ...rest } = typed as Record<string, unknown>;
        return rest;
      }
      return item;
    });
  return { ...(payload as Record<string, unknown>), input: nextInput };
}

/** Wrap fetch with a single retry that drops stale reasoning on Zen rotation. */
export function withEncryptedContentFallback(
  inner?: FetchFunction,
  recorder?: TransportRecorder,
): FetchFunction {
  // The recorder wraps whatever fetch is really used, so it observes the same
  // rejection the transport sees. With one, it is the base and `inner` is
  // already folded into it — wrapping twice would only cost a hop.
  const base: FetchFunction = recorder === undefined ? (inner ?? globalThis.fetch) : recorder.fetch;
  return (async (url: unknown, init?: unknown) => {
    const first = await (base as (u: never, i: never) => Promise<Response>)(url as never, init as never);
    if (first.status !== 400) return first;
    let text = "";
    try {
      text = await first.clone().text();
    } catch {
      return first;
    }
    if (!isEncryptedContentError(first.status, text)) return first;
    let parsed: unknown;
    try {
      const raw = (init as { body?: unknown } | undefined)?.body;
      if (typeof raw !== "string") return first;
      parsed = JSON.parse(raw);
    } catch {
      return first;
    }
    const stripped = stripStaleReasoning(parsed);
    if (!stripped) return first;
    const nextInit = { ...((init as Record<string, unknown>) ?? {}), body: JSON.stringify(stripped) };
    return (base as (u: never, i: never) => Promise<Response>)(url as never, nextInit as never);
  }) as FetchFunction;
}

/**
 * Marks an unresolved 429 as not worth retrying. A FreeUsageLimitError is
 * either an exhausted anonymous bucket or an admission refusal; a retry cannot
 * fix either and spends the bucket every caller behind the IP shares. The SDK
 * honours `x-should-retry` before its own status-based retry policy.
 */
export function withoutUnresolved429Retry(inner: FetchFunction): FetchFunction {
  return (async (url: unknown, init?: unknown) => {
    const response = await (inner as (u: never, i: never) => Promise<Response>)(url as never, init as never);
    if (response.status !== 429) return response;
    let text: string;
    try {
      text = await response.clone().text();
    } catch {
      return response;
    }
    if (!UNRESOLVED_429_PATTERN.test(text)) return response;
    const headers = new Headers(response.headers);
    headers.set("x-should-retry", "false");
    return new Response(text, { status: response.status, statusText: response.statusText, headers });
  }) as FetchFunction;
}

// ── transport-failure diagnosis ─────────────────────────────────────────────
//
// A socket-level failure reaches the user as a bare `Connection error.` — that
// is the OpenAI SDK's `APIConnectionError` default message, and the SDK keeps
// the real reason in `cause`. pi-ai then reads only `error.message`, so the
// cause is gone by the time DSH classifies the failure. Observed live
// 2026-09-29: a 45-minute outage rendered as nothing but "Connection error.",
// with no way to tell a reset socket from DNS, TLS, or a proxy.
//
// This plugin's fetch wrapper is the last place on the request path that can
// still see the cause, so it records it there and re-attaches it to the
// terminal error. Nothing else about the failure is changed: the class the host
// derives must stay exactly as it was.

/**
 * DSH classifies a failure by scanning its message for 4xx/5xx literals
 * (`/\b5\d\d\b/`, `/\b400\b/`, `/\b429\b/`, …) BEFORE it reaches the transport
 * rule. This detail is appended to a message whose class is already decided, so
 * a cause carrying digits of its own — a port, a byte count — must not be able
 * to re-file a socket kill as an upstream status error. Masking every bare
 * three-digit run keeps the original wording authoritative.
 *
 * A cause that says "timeout" is the one deliberate exception: naming a
 * connect timeout is the whole point, and DSH classes it TIMEOUT rather than
 * TRANSPORT — the truer of the two, and retried identically (both codes sit in
 * the same default retryable set).
 */
function maskStatusLikeNumbers(text: string): string {
  return text.replace(/\b\d{3}\b/g, "###");
}

/**
 * Flatten an error's `cause` chain into one short line: name, `code`, message.
 * Sizes and shapes only — a transport failure carries no request body, and the
 * Authorization value is never read from an error.
 */
export function describeTransportCause(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current !== undefined && current !== null; depth++) {
    const value = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
    const name = typeof value.name === "string" && value.name !== "" ? value.name : undefined;
    const code = typeof value.code === "string" && value.code !== "" ? value.code : undefined;
    const message = typeof value.message === "string" ? value.message : "";
    // A bare `TypeError: fetch failed` names no cause at all; the next link
    // (SocketError, ECONNRESET, ENOTFOUND, …) is the actionable half.
    const head =
      [name, code].filter((part) => part !== undefined).join("/") ||
      (current instanceof Error ? "Error" : typeof current);
    const text = message === "" || message === head ? head : `${head}: ${message}`;
    if (!parts.includes(text)) parts.push(text);
    current = value.cause;
  }
  if (parts.length === 0) return "";
  return maskStatusLikeNumbers(parts.join(" <- "));
}

/** A fetch that remembers why it failed, for the terminal error to report. */
export interface TransportRecorder {
  /** The fetch to hand pi-ai: the original one, plus cause capture. */
  readonly fetch: FetchFunction;
  /** The recorded cause chain; undefined when no transport failure happened. */
  detail(): string | undefined;
  /** Remember the output ceiling that actually went on the wire. */
  notePayload(payload: unknown): void;
  /** The output ceiling the caller asked for and the one that was sent. */
  maxTokens(): RequestMaxTokens;
}

export interface RequestMaxTokens {
  readonly requested?: number | undefined;
  readonly emitted?: number | undefined;
}

/** The three field names the wire formats Zen routes to use for the output ceiling. */
const MAX_TOKENS_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;

function emittedMaxTokens(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  for (const field of MAX_TOKENS_FIELDS) {
    const value = (payload as Record<string, unknown>)[field];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function createTransportRecorder(
  inner?: FetchFunction,
  requestedMaxTokens?: number,
): TransportRecorder {
  const base: FetchFunction = inner ?? globalThis.fetch;
  let detail: string | undefined;
  let emitted: number | undefined;
  return {
    fetch: (async (url: unknown, init?: unknown) => {
      try {
        return await (base as (u: never, i: never) => Promise<Response>)(url as never, init as never);
      } catch (error) {
        // First cause wins: a retry that fails the same way must not replace the
        // original diagnosis with a downstream symptom of it.
        if (detail === undefined) {
          const described = describeTransportCause(error);
          if (described !== "") detail = described;
        }
        throw error;
      }
    }) as FetchFunction,
    detail: () => detail,
    notePayload(payload) {
      emitted = emittedMaxTokens(payload);
    },
    maxTokens: () => ({ requested: requestedMaxTokens, emitted }),
  };
}
