/** The availability probe: does one model still answer? */
import type { Api, Model } from "@earendil-works/pi-ai";
import { enforceAnonymousTools } from "./zen-admission.js";
import { debugLog, probeRefusalSummary } from "./zen-debug.js";
import {
  type AnonGateMarker,
  type ZenFailureKind,
  anonGateMarker,
  classifyZenFailure,
  isModelUnavailableFailure,
} from "./zen-failures.js";
import { describeTransportCause } from "./zen-fetch.js";
import { ANONYMOUS_KEY } from "./zen-identity.js";

// The probe asks each model the one question no static field answers: does it still reply? It
// runs through the provider, never a hand-built request, because the anonymous gate refuses a
// request without the CLI identity and its tools on every model.

/**
 * A bare greeting: asking for a specific reply spends reasoning budget on a format nobody
 * reads.
 */
const PROBE_PROMPT = "hi";

/**
 * The probe's output ceiling. Lower is not cheaper: at 16 tokens the most expensive models
 * stopped answering altogether (live comparison of 33 models).
 */
export const PROBE_MAX_TOKENS = 1024;

/** A round is sequential, so its worst case is this times the number of models. */
const PROBE_TIMEOUT_MS = 15_000;

/** Why a probe did not get an answer the round could trust. */
export type ProbeFailureCode = "dead" | "timeout" | "transport" | ZenFailureKind | "error";

/**
 * What one probe learned about a model.
 *
 * `inconclusive` is the absence of a conclusion, and the caller leaves visibility untouched for
 * it. `code` and `http` (0 when no status arrived) let the panel word the outcome itself.
 */
export type ProbeOutcome =
  | {
      kind: "ok";
      /** The channel that ANSWERED, when one did. */
      api?: Api;
    }
  | { kind: "dead"; reason: string; code: "dead"; http: number }
  | {
      kind: "inconclusive";
      reason: string;
      code: ProbeFailureCode;
      http: number;
      /** Which anonymous-gate marker the body carried, when it carried one. */
      marker?: AnonGateMarker;
    };

/**
 * The provider method a probe needs. `streamSimple`, because `stream` ignores `model.api` and
 * the probe must ask the channel it was given.
 */
export interface ProbeStreamer {
  streamSimple(
    model: Model<Api>,
    context: unknown,
    options: Record<string, unknown>,
  ): { result(): Promise<Record<string, unknown>> };
}

export interface ProbeDeps {
  /** The provider to probe through (zenProvider()'s return value). */
  readonly provider: ProbeStreamer;
  /** Effective credential; "public" (the default) exercises the anonymous gate. */
  readonly apiKey?: string | undefined;
  /** Base fetch; defaults to the live global (already identity-guarded). */
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Wrap a fetch so the probe can read what the transport saw: the provider flattens status, body
 * and socket cause into a generic `stopReason: "error"`.
 */
function createRecordingFetch(base: typeof fetch): {
  fetch: typeof fetch;
  read: () => { status: number; body: string; cause: string | undefined };
} {
  let status = 0;
  let body = "";
  let cause: string | undefined;
  const wrapped = (async (input: never, init?: never) => {
    try {
      const response = await (base as (u: never, i?: never) => Promise<Response>)(input, init);
      try {
        status = response.status;
        if (!response.ok) body = await response.clone().text();
      } catch {
        // The status still stands without its body.
      }
      return response;
    } catch (error) {
      if (cause === undefined) cause = describeTransportCause(error) || undefined;
      throw error;
    }
  }) as typeof fetch;
  return { fetch: wrapped, read: () => ({ status, body, cause }) };
}

/**
 * Whether a settled result proves the model answered. A `thinking` part counts: a reasoning
 * model can spend the whole budget before its first text and still be working.
 */
function hasAnswer(result: Record<string, unknown> | undefined): boolean {
  if (!result || result.stopReason === "error") return false;
  const content = result.content;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (part === null || typeof part !== "object") return false;
    const typed = part as { type?: unknown; text?: unknown; thinking?: unknown };
    if (typed.type === "text") return typeof typed.text === "string" && typed.text.trim() !== "";
    if (typed.type === "thinking") return typeof typed.thinking === "string" && typed.thinking.trim() !== "";
    return false;
  });
}

/**
 * The two channels the provider implements. A model answers on only one of them, and the wrong
 * one refuses it with the same "not supported" as a dead model, so both are asked before
 * concluding.
 */
const ZEN_CHANNELS: readonly Api[] = ["openai-completions", "openai-responses"];

/** The inferred channel first, then the rest. */
function probeChannels(model: Model<Api>): Api[] {
  return [model.api, ...ZEN_CHANNELS.filter((api) => api !== model.api)];
}

/**
 * Whether a conclusion is about the caller, not the model: a gate, an exhausted quota or a
 * rejected key is the same on every channel, and asking again would spend the same quota.
 */
function isCallerScoped(outcome: ProbeOutcome): boolean {
  if (outcome.kind === "ok") return false;
  if (
    outcome.code === "anon-gated" ||
    outcome.code === "unresolved-429" ||
    outcome.code === "quota-exhausted" ||
    outcome.code === "bad-key"
  )
    return true;
  // A "model is gone" verdict may be the wrong channel talking, so it is still retried
  // elsewhere.
  if (outcome.kind !== "dead" && (outcome.http === 403 || outcome.http === 429)) return true;
  return false;
}

/**
 * Send one minimal request to `model` on its current channel and classify it. Never throws, so
 * one bad model cannot abort a round.
 */
async function probeOnce(model: Model<Api>, deps: ProbeDeps): Promise<ProbeOutcome> {
  const apiKey = deps.apiKey?.trim() || ANONYMOUS_KEY;
  const recorder = createRecordingFetch(deps.fetchImpl ?? globalThis.fetch);
  const context = {
    messages: [{ role: "user", content: PROBE_PROMPT, timestamp: deps.now?.() ?? Date.now() }],
  };
  const signal = AbortSignal.timeout(deps.timeoutMs ?? PROBE_TIMEOUT_MS);
  // Read from the signal: the provider and the recorder both flatten an abort into a socket
  // failure.
  const expired = (error?: unknown): boolean =>
    signal.aborted ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
  let result: Record<string, unknown> | undefined;
  let thrown: unknown;
  try {
    const stream = deps.provider.streamSimple(model, context, {
      apiKey,
      maxTokens: PROBE_MAX_TOKENS,
      // Any reply will do, so ask for the cheapest effort.
      reasoning: "low",
      onPayload: (payload: unknown) => apiKey === ANONYMOUS_KEY ? enforceAnonymousTools(payload) : payload,
      // The SDK would otherwise retry a 429 twice and spend the shared quota.
      maxRetries: 0,
      signal,
      fetch: recorder.fetch,
    });
    result = await stream.result();
  } catch (error) {
    thrown = error;
  }
  if (thrown !== undefined) {
    const detail =
      thrown instanceof Error ? `${thrown.name}: ${thrown.message || "(empty)"}` : String(thrown);
    const timedOut = expired(thrown);
    return {
      kind: "inconclusive",
      reason: timedOut
        ? `probe timed out after ${deps.timeoutMs ?? PROBE_TIMEOUT_MS}ms`
        : `transport failure — ${detail.slice(0, 200)}`,
      code: timedOut ? "timeout" : "transport",
      http: 0,
    };
  }
  if (hasAnswer(result)) return { kind: "ok" };
  const { status, body, cause } = recorder.read();
  // The body is never persisted, so its allowlisted summary goes to the debug log.
  if (body !== "") debugLog(probeRefusalSummary(status, body));
  if (expired()) {
    return {
      kind: "inconclusive",
      reason: `probe timed out after ${deps.timeoutMs ?? PROBE_TIMEOUT_MS}ms`,
      code: "timeout",
      http: status,
    };
  }
  // No response arrived. Naming the cause separates a broken network from a refusing tier.
  if (cause !== undefined) {
    const abortedCause = /abort|timeout/i.test(cause);
    return {
      kind: "inconclusive",
      reason: abortedCause
        ? `probe timed out after ${deps.timeoutMs ?? PROBE_TIMEOUT_MS}ms`
        : `transport failure — ${cause}`,
      code: abortedCause ? "timeout" : "transport",
      http: 0,
    };
  }
  if (isModelUnavailableFailure(status, body)) {
    return {
      kind: "dead",
      reason: `上游回報此模型不可用（HTTP ${status}）`,
      code: "dead",
      http: status,
    };
  }
  if (status === 0) {
    const kind = classifyZenFailure(status, body);
    return { kind: "inconclusive", reason: kind, code: kind, http: 0, marker: anonGateMarker(body) };
  }
  const kind = classifyZenFailure(status, body);
  return {
    kind: "inconclusive",
    reason: `${kind}（HTTP ${status}）`,
    code: kind,
    http: status,
    marker: anonGateMarker(body),
  };
}

/**
 * Ask a model on each channel Zen might serve it on, the inferred one first.
 *
 * `dead` removes a model for good, so it needs every channel to have finished and said so: "not
 * supported" is also what the wrong channel answers, and a channel that timed out or dropped
 * the connection has said nothing about the model.
 */
export async function probeModel(model: Model<Api>, deps: ProbeDeps): Promise<ProbeOutcome> {
  let last: ProbeOutcome | null = null;
  // The first channel that reached no conclusion; its reason is the one reported.
  let silent: ProbeOutcome | null = null;
  for (const api of probeChannels(model)) {
    // `compat` is transport-specific and must not follow the model to another channel.
    const variant: Model<Api> = api === model.api ? model : { ...model, api, compat: undefined };
    const outcome = await probeOnce(variant, deps);
    if (outcome.kind === "ok") return { ...outcome, api: variant.api };
    if (isCallerScoped(outcome)) return outcome;
    if (outcome.kind === "dead") {
      last = outcome;
      continue;
    }
    if (silent === null) silent = outcome;
  }
  if (silent !== null) return silent;
  return (
    last ?? {
      kind: "inconclusive",
      reason: "no channel answered",
      code: "unknown",
      http: 0,
    }
  );
}
