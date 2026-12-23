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

// ── availability probe (spec model-probe D3/D4/D5) ──────────────────────────
//
// The probe answers one question per model: can it still answer at all? That
// is the only ground truth for "the free tier ended" — `status: "deprecated"`
// in a third-party catalogue meant both "gone" and "stale record"
// (muse-spark-1.2 and mimo-v2.5 were deprecated and still working;
// deepseek-v4-flash-free was deprecated and dead), so no static field can
// decide it.
//
// Everything here runs through `provider.streamSimple`, never a hand-built
// request: that path already applies the OpenCode CLI identity
// (requestOptions), injects the `read` + `bash` tool names the anonymous gate
// requires (applyAnonymousToolGate — a tool-less probe 403s on every model,
// see docs/protocol-notes.md), and maps upstream failures to guidance.

/**
 * The shortest thing a model will answer. A bare greeting, not an instruction:
 * asking for a specific token ("Reply with OK only") spends reasoning budget
 * satisfying a format the probe does not care about, and a model that reasons
 * before it answers can run the budget out before emitting anything at all.
 * 9router's per-model test uses `"hi"` for the same reason.
 */
const PROBE_PROMPT = "hi";

/**
 * The probe's output ceiling. A live A/B on output tokens (1024 vs 16, 33 models,
 * two runs in agreement) chose it: a smaller ceiling does not make the expensive
 * models cheaper, it makes the two most expensive ones stop answering.
 */
export const PROBE_MAX_TOKENS = 1024;

/**
 * The same 15s 9router's per-model test uses. The round is sequential over the
 * whole catalogue, so the per-model ceiling is the round's worst case multiplied:
 * 30s here was up to twice the wait for an answer that is either immediate or
 * never coming.
 */
const PROBE_TIMEOUT_MS = 15_000;

/** Why a probe did not get an answer the round could trust. */
export type ProbeFailureCode = "dead" | "timeout" | "transport" | ZenFailureKind | "error";

/**
 * What one probe learned about a model.
 *
 * `inconclusive` is not a failure of the probe — it is the absence of a
 * conclusion, and the caller must leave visibility untouched for it (D5).
 *
 * `code` and `http` are the machine-readable half of the same fact, kept
 * beside the human `reason`: the panel localizes the wording itself, so it
 * never has to ship a Chinese diagnostic to an English reader, and `http: 0`
 * says "no status ever arrived" rather than repeating a zero.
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
 * The provider method a probe needs.
 *
 * `stream` is what it actually asks for, because that is the road production
 * travels; `streamSimple` stays accepted so a reduced provider still works, but
 * {@link probeOnce} explains why asking the cheap way measures something else.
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
 * Wrap a fetch so the probe can read what the transport saw. The response is
 * cloned before it is handed on, so the provider still parses an untouched
 * body; a REJECTION is recorded too, because the provider resolves a socket
 * failure into a generic `stopReason: "error"` and the recorder is the only
 * place the cause is still intact.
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
        // An unreadable error body is not a conclusion; the status still stands.
      }
      return response;
    } catch (error) {
      // A dead socket never reaches a status, so without this the probe could
      // only say "unknown (HTTP 0)" — true, and useless to whoever has to
      // decide whether the panel's "untrustworthy" note is their network.
      if (cause === undefined) cause = describeTransportCause(error) || undefined;
      throw error;
    }
  }) as typeof fetch;
  return { fetch: wrapped, read: () => ({ status, body, cause }) };
}

/**
 * Whether a settled probe result proves the model answered.
 *
 * A `thinking` part counts. A reasoning model can spend the entire budget on
 * chain-of-thought and return `stopReason: "length"` with no text at all
 * (reproduced from 9router's issue #3010, which measured the same thing): the
 * model worked, it just never got to the answer. Requiring a text part reports
 * those models as failed, and the free tier is mostly reasoning models — so
 * that reading failed the models most likely to be good. `stopReason: "error"`
 * is still the one thing that settles it as no reply.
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
 * Send one minimal request to `model` and classify the outcome.
 *
 * Never throws: a probe that cannot reach a conclusion returns
 * `inconclusive` rather than rejecting, so one bad model cannot abort a
 * catalogue-wide probe run.
 */
/**
 * The endpoints a probe may ask a model on. Exactly the two this provider
 * implements — `createProvider` below registers `openai-completions` and
 * `openai-responses` and nothing else, so a third entry would be a promise the
 * transport cannot keep: pi-ai throws `has no API implementation` client-side
 * before any fetch, and the sweep would count an unasked channel as asked.
 *
 * A model is only alive on ONE of them, and which one is not published:
 * 9router has to hard-code it (a set for the Muse Spark family, another for
 * `union-alpha`, plus a family regex), while this plugin reads a channel from
 * the list entry, falling back to inference.
 *
 * That inference is the weak link, and it fails in the worst possible way. A
 * request down the wrong channel is refused with "model not supported" — which
 * reads exactly like a dead model. So a single wrong guess did not report a
 * routing mistake, it removed a working model from the picker permanently.
 * Asking the other channel before concluding anything is what makes the
 * verdict mean what it says: 9router's per-model test never hits this because
 * it always routes by its own hard-coded table, never by inference.
 */
const ZEN_CHANNELS: readonly Api[] = ["openai-completions", "openai-responses"];

/** The inferred channel first, then the rest. */
function probeChannels(model: Model<Api>): Api[] {
  return [model.api, ...ZEN_CHANNELS.filter((api) => api !== model.api)];
}

/**
 * Whether a failure could be this channel's fault rather than the model's.
 *
 * Only these are worth a second request. A gate (403) or a quota wall (429) is
 * channel-independent and retrying would spend the very quota being exhausted;
 * a timeout or a dead socket means the channel ACCEPTED the request, so the
 * model was reachable. Everything else — "not supported", "not found", a 4xx
 * the route rejected, or no conclusion at all — is exactly what the wrong
 * channel looks like.
 */
/**
 * Whether a conclusion is about the CALLER rather than the model, and so would
 * come back identical on every channel. A gate, an exhausted quota and a
 * rejected key are the same on both endpoints, and asking again would
 * spend the very quota that is already gone.
 */
function isCallerScoped(outcome: ProbeOutcome): boolean {
  // Only a failure carries a code; an `ok` never reaches here, but the type
  // says so and the check should not pretend otherwise.
  if (outcome.kind === "ok") return false;
  if (
    outcome.code === "anon-gated" ||
    outcome.code === "unresolved-429" ||
    outcome.code === "quota-exhausted" ||
    outcome.code === "bad-key"
  )
    return true;
  // 403/429 only when it is NOT a "this model is gone" verdict: that sentence
  // is the wrong channel talking, and it must still be retried elsewhere.
  if (outcome.kind !== "dead" && (outcome.http === 403 || outcome.http === 429)) return true;
  return false;
}

/**
 * Send one minimal request to `model` on its current channel and classify it.
 *
 * Never throws: a probe that cannot reach a conclusion returns
 * `inconclusive` rather than rejecting, so one bad model cannot abort a
 * catalogue-wide probe run.
 */
async function probeOnce(model: Model<Api>, deps: ProbeDeps): Promise<ProbeOutcome> {
  const apiKey = deps.apiKey?.trim() || "public";
  const recorder = createRecordingFetch(deps.fetchImpl ?? globalThis.fetch);
  const context = {
    messages: [{ role: "user", content: PROBE_PROMPT, timestamp: deps.now?.() ?? Date.now() }],
  };
  const signal = AbortSignal.timeout(deps.timeoutMs ?? PROBE_TIMEOUT_MS);
  // Whether the request ran out of time is a property of the SIGNAL, not of
  // whichever error happens to surface: the provider flattens an abort into a
  // generic `stopReason: "error"` and the recorder's cause into a socket
  // failure, so the error object alone would report a timeout as a dead
  // socket — the one misreading the reader cannot act on.
  const expired = (error?: unknown): boolean =>
    signal.aborted ||
    (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
  let result: Record<string, unknown> | undefined;
  let thrown: unknown;
  try {
    // `streamSimple`, not `stream`. Measured 2026-09-30: `stream()` ignores
    // `model.api` and resolves its own transport, so a model the catalogue
    // pinned to `openai-completions` went out on the responses channel. The
    // probe must ask the channel the catalogue chose — that choice is what the
    // channel sweep is built around. Aligning the probe with the live agent
    // path (system prompt, real tool schemas, the profile's cacheRetention) was
    // tried and reverted: it changed nothing about the host's refusals, and the
    // only thing it did change was the channel.
    const stream = deps.provider.streamSimple(model, context, {
      apiKey,
      maxTokens: PROBE_MAX_TOKENS,
      // The default reasoning effort for muse-spark is xhigh; a probe only
      // needs any reply, so it asks for the cheapest one.
      reasoning: "low",
      // The last gate before the bytes leave. See enforceAnonymousTools.
      onPayload: (payload: unknown) => apiKey === "public" ? enforceAnonymousTools(payload) : payload,
      // A probe must not spend a second call confirming anything: without this
      // a 429 costs three requests instead of one, because the SDK's default
      // retry policy treats a rate limit as worth repeating. Production retries
      // on a policy keyed to specific stop reasons; a refusal is not one of
      // them, so matching production here would only spend the shared bucket.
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
  // A reply settles the question: the model answers, so it is not dead.
  if (hasAnswer(result)) return { kind: "ok" };
  const { status, body, cause } = recorder.read();
  // The body is the only place the upstream's actual words exist, and an
  // `inconclusive` is never persisted — so without this a refusal is
  // unanswerable once the round ends. Three rounds of diagnosis failed on
  // exactly that: "which of FreeTierError / MissingSessionID / OpenCode-only
  // was it?" could not be asked of any artifact. Off unless the operator turns
  // it on, and reduced to allowlisted fields: an upstream payload can echo
  // request content, so its text is never logged.
  if (body !== "") debugLog(probeRefusalSummary(status, body));
  if (expired()) {
    return {
      kind: "inconclusive",
      reason: `probe timed out after ${deps.timeoutMs ?? PROBE_TIMEOUT_MS}ms`,
      code: "timeout",
      http: status,
    };
  }
  // No response was ever received, so there is no status to report. Naming the
  // socket cause is the whole value of this branch: it is what separates "my
  // network is down" from "the anonymous tier is refusing", and the two need
  // completely different things from the reader.
  if (cause !== undefined) {
    // The recorder keeps the socket cause intact while the SDK flattens it, so
    // the abort shows up HERE rather than as a throw. Reading it is what keeps
    // a timeout from being reported as "your network broke".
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
 * Ask a model on each channel Zen might serve it on, and conclude only once all
 * of them have been asked.
 *
 * The inferred channel goes first, so the common case still costs one request;
 * the extra requests are spent only on a model that has already failed. A
 * positive "this model is gone" is held, not returned, until the other channels
 * have had their chance — because that sentence is also exactly what the wrong
 * channel answers with, and `dead` is permanent.
 *
 * `dead` additionally requires that every channel that was asked FINISHED. A
 * channel that never answered — a dropped socket, a timeout, an unrecognised
 * body — has not said anything about the model, and "this request did not
 * complete" is not "this model is gone". Ranking a `dead` above such silence
 * (which is what a strength comparison does) let one transport failure on the
 * second channel turn a wrong-channel 404 into a permanent removal: the 404 was
 * the wrong channel talking, and the channel that might have contradicted it was
 * never reached. Silence vetoes; it does not merely lose an argument.
 */
export async function probeModel(model: Model<Api>, deps: ProbeDeps): Promise<ProbeOutcome> {
  // Null, not a placeholder conclusion: a placeholder would tie with a real
  // inconclusive on strength and then win the "first seen wins" tie-break,
  // replacing a transport failure with "no channel answered".
  let last: ProbeOutcome | null = null;
  // The first channel that failed to answer, kept for its reason and status —
  // the row has to say WHY it could not tell, not just that it could not.
  let silent: ProbeOutcome | null = null;
  for (const api of probeChannels(model)) {
    // A channel swap is a different transport, so it must not inherit the
    // previous channel's `compat` overrides — the same rule the catalogue's
    // own builder follows when it derives a model onto a different api.
    const variant: Model<Api> = api === model.api ? model : { ...model, api, compat: undefined };
    const outcome = await probeOnce(variant, deps);
    // An answer ends the question. So does anything about the caller, which
    // every channel would report identically.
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
