import { type CallRestoration, restoreAdmissionCalls } from "./zen-admission.js";
import {
  ZEN_FAILURE_GUIDANCE,
  ZEN_TRANSPORT_GUIDANCE,
  type ZenFailureKind,
  classifyZenFailure,
} from "./zen-failures.js";
import type { RequestMaxTokens, TransportRecorder } from "./zen-fetch.js";

/**
 * Rewrite a resolved transport failure into actionable guidance. pi-ai
 * resolves HTTP failures as `{ stopReason: "error", errorMessage }` (live
 * probe: `"OpenAI API error (403): {full body}"`), so status and body are
 * both recoverable here with full fidelity. Unknown shapes pass through
 * untouched; iteration behavior is never altered, only `result()`.
 */
const TRANSPORT_ERROR_PATTERN = /(?:\((\d{3})\):|^(\d{3}):? )([\s\S]*)$/;

/**
 * Append the recorded socket reason to a failure the HTTP classifier could not
 * place. APPENDED, never substituted: the host derives the failure class from
 * this very message, and the upstream wording that got here ("Connection
 * error.", "terminated") is what carries it.
 */
function appendTransportDetail<T extends Record<string, unknown>>(
  record: T,
  message: string,
  recorder?: TransportRecorder,
): T {
  const detail = recorder?.detail();
  if (detail === undefined || message.includes(detail)) return record;
  return { ...record, errorMessage: `${message}｜${ZEN_TRANSPORT_GUIDANCE}（${detail}）` } as T;
}

/**
 * The wording both overflow detectors accept: pi-ai's `/exceeds the context
 * window/i` and the host's own `EXCEEDS_MODEL_CONTEXT`. It holds no bare
 * three-digit number, so DSH's status-literal scan cannot re-file the failure.
 */
export const CONTEXT_OVERFLOW_CLAUSE = "input exceeds the context window of this model";

/** The upstream's generic refusal, with nothing after it that says what was wrong. */
const GENERIC_INVALID_REQUEST = /\[invalid_request_error\] invalid request[\s"'.}\]\\]*$/i;

/**
 * Zen answers a request over the context window with the same generic
 * `invalid request` it uses for any other malformed one, so neither detector
 * recognises it and compaction never runs. Name the overflow only when the
 * request itself shows it: pi-ai lowers `max_tokens` to what fits the window,
 * so a sent value below the requested one means the input was already near the
 * limit. A schema error, an output ceiling, an unsupported parameter, or a
 * policy refusal either carries its own wording or leaves `max_tokens`
 * untouched, and stays as the upstream said it. APPENDED, never substituted.
 */
export function appendContextOverflowClause(message: string, tokens: RequestMaxTokens = {}): string {
  const { requested, emitted } = tokens;
  if (!GENERIC_INVALID_REQUEST.test(message)) return message;
  if (requested === undefined || emitted === undefined || !(emitted < requested)) return message;
  return `${message}｜${CONTEXT_OVERFLOW_CLAUSE}`;
}

/** An error no HTTP rule placed: add what the transport and the request tell us. */
function appendUnclassifiedDetail<T extends Record<string, unknown>>(
  record: T,
  message: string,
  recorder?: TransportRecorder,
): T {
  const withDetail = appendTransportDetail(record, message, recorder);
  const current = (withDetail as { errorMessage?: unknown }).errorMessage;
  if (typeof current !== "string") return withDetail;
  const next = appendContextOverflowClause(current, recorder?.maxTokens());
  return next === current ? withDetail : { ...withDetail, errorMessage: next };
}

/**
 * DSH files a failure by its message, and retries a 429 as RATE_LIMIT up to
 * five times. An unresolved 429 carries the upstream's own "usage limit
 * reached", which DSH files as QUOTA and does not retry: a retry cannot fix an
 * exhausted bucket or an admission refusal, and spends what the IP shares.
 */
function guidanceMessage(kind: Exclude<ZenFailureKind, "unknown">, status: string | undefined): string {
  const upstream = kind === "unresolved-429" ? `上游 HTTP ${status}：usage limit reached` : `上游 HTTP ${status}`;
  return `${ZEN_FAILURE_GUIDANCE[kind]}（${upstream}）`;
}

export function mapTransportErrorToGuidance<T>(result: T, recorder?: TransportRecorder): T {
  if (!result || typeof result !== "object") return result;
  const rec = result as Record<string, unknown>;
  if (rec.stopReason !== "error" || typeof rec.errorMessage !== "string") return result;
  const m = TRANSPORT_ERROR_PATTERN.exec(rec.errorMessage);
  if (!m) return appendUnclassifiedDetail(rec, rec.errorMessage, recorder) as T;
  const kind = classifyZenFailure(Number(m[1] ?? m[2]), m[3] ?? "");
  if (kind === "unknown") return appendUnclassifiedDetail(rec, rec.errorMessage, recorder) as T;
  return { ...rec, errorMessage: guidanceMessage(kind, m[1] ?? m[2]) } as T;
}

function mapEventErrorToGuidance<T>(event: T, recorder?: TransportRecorder): T {
  if (!event || typeof event !== "object") return event;
  const rec = event as Record<string, unknown>;
  if (rec.type !== "error") return event;
  const inner = rec.error as Record<string, unknown> | undefined;
  if (!inner || typeof inner !== "object" || typeof inner.errorMessage !== "string") return event;
  const m = TRANSPORT_ERROR_PATTERN.exec(inner.errorMessage);
  if (!m) {
    return { ...rec, error: appendUnclassifiedDetail(inner, inner.errorMessage, recorder) } as T;
  }
  const kind = classifyZenFailure(Number(m[1] ?? m[2]), m[3] ?? "");
  if (kind === "unknown") {
    return { ...rec, error: appendUnclassifiedDetail(inner, inner.errorMessage, recorder) } as T;
  }
  return { ...rec, error: { ...inner, errorMessage: guidanceMessage(kind, m[1] ?? m[2]) } } as T;
}

export function withGuidance<T extends object>(stream: T, restoration?: CallRestoration, recorder?: TransportRecorder): T {
  return new Proxy(stream, {
    get(target, prop, _receiver) {
      if (prop === "result") {
        const inner = (target as { result: () => Promise<unknown> }).result;
        return async () => {
          const result = await inner.call(target);
          if (restoration) restoreAdmissionCalls(result, restoration);
          return mapTransportErrorToGuidance(result, recorder);
        };
      }
      if (prop === Symbol.asyncIterator) {
        // Not every stream shape is async-iterable — this module's own
        // ProbeStreamer declares only `result()`. `undefined.bind` used to throw
        // a TypeError whose message named "bind" and nothing about the real
        // problem, from a property ACCESS rather than from the call
        //.
        const iter = (target as Record<symbol, unknown>)[Symbol.asyncIterator];
        if (typeof iter !== "function") return Reflect.get(target, prop, target);
        const inner = (iter as () => AsyncIterableIterator<unknown>).bind(target);
        return async function* () {
          const pending: unknown[] = [];
          const incomplete = new Set<number>();
          const unavailable = restoration?.unavailable ?? [];
          for await (const event of inner()) {
            if (restoration) restoreAdmissionCalls(event, restoration);
            const frame = event as { type?: string; contentIndex?: number; partial?: { content?: { name?: string }[] } };
            if (frame.type?.startsWith("toolcall_") && typeof frame.contentIndex === "number") {
              const name = frame.partial?.content?.[frame.contentIndex]?.name ?? "";
              if (frame.type === "toolcall_end") incomplete.delete(frame.contentIndex);
              else if (unavailable.some(tool => tool.startsWith(name))) incomplete.add(frame.contentIndex);
            }
            // Hold incomplete tool names until the host can distinguish a real
            // tool from an unavailable declaration. Preserve event order.
            if (incomplete.size > 0 || pending.length > 0) {
              pending.push(event);
              if (incomplete.size > 0) continue;
              for (const held of pending) yield mapEventErrorToGuidance(held, recorder);
              pending.length = 0;
              continue;
            }
            yield mapEventErrorToGuidance(event, recorder);
          }
          if (pending.length > 0) throw new Error("Unresolved unavailable admission tool name; no host execution is permitted.");
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
