import { randomUUID } from "node:crypto";
import {
  type Api,
  type FetchFunction,
  type Model,
  type Provider,
  type StreamOptions,
  createProvider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { Catalog } from "./catalog.js";
import { applyAnonymousToolGate } from "./zen-admission.js";
import { swapCompactionPrompt, toTranscript } from "./zen-compaction.js";
import { debugLog, identitySummary, shapeSummary } from "./zen-debug.js";
import { type TransportRecorder, createTransportRecorder } from "./zen-fetch.js";
import { withGuidance } from "./zen-guidance.js";
import {
  BASE_URL,
  PROVIDER_ID,
  STATIC_ZEN_HEADERS,
  resolveZenApiKey,
  zenListRequest,
} from "./zen-identity.js";
import { builtinFreeModels } from "./zen-models.js";
import { compatRequestOptions } from "./zen-request.js";

/**
 * Back-compat pointer to the catalogue a live provider is using, so the
 * exported `freeModels()` keeps reporting what the picker actually offers.
 * It holds no state of its own — `catalog.ts` stays the single owner — and is
 * only ever set by `zenProvider({ catalog })` at plugin startup.
 */
let activeCatalog: Catalog | null = null;

/**
 * The catalogue the picker offers. With a catalogue attached it is that
 * catalogue's list (so `listModels`, this export, and the panel's `visible` are
 * one list, empty until a list has been fetched); without one, the pi-ai
 * builtin free set.
 */
export function freeModels(): Model<Api>[] {
  return activeCatalog === null ? builtinFreeModels() : activeCatalog.effectiveModels();
}

/**
 * The ids Zen currently serves, from one `GET /inference/v1/models`.
 *
 * This is the free tier's availability check, and it is deliberately the cheap
 * one: a catalogue GET costs no inference quota, so it can be asked far more
 * often than a completion can be spent. 9router reaches the same conclusion
 * about its OpenCode Free provider — its connection test is exactly this
 * request, `valid = res.ok` — which is why asking it per model id is affordable
 * here in a way asking a completion per model id is not.
 *
 * The headers are 9router's, and they are load-bearing rather than
 * decorative: the same request without `Bearer public` and a versioned
 * `opencode/x.y.z` User-Agent is the shape the free tier answers with 403
 * `FreeTierError`. One function so the host refresh and the probe round cannot
 * drift into asking upstream two different questions.
 *
 * Resolves null on any failure or malformed body: a null must never narrow the
 * catalogue, only a successful answer may.
 */
export async function fetchZenModelIds(
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<readonly string[] | null> {
  try {
    const request = zenListRequest();
    const response = await fetchImpl(request.url, {
      signal: signal ?? AbortSignal.timeout(5000),
      headers: request.headers,
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: { id?: unknown }[] } | null;
    if (body === null || typeof body !== "object" || !Array.isArray(body.data)) return null;
    const ids = body.data
      .map((entry) => (entry === null || typeof entry !== "object" ? "" : (entry as { id?: unknown }).id))
      // Upstream ids are strings; anything else is not a model id we can gate on.
      .filter((id): id is string => typeof id === "string" && id !== "");
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

/** Reuse pi-ai's native serializers, streaming parsers, reasoning, and tool handling. */
export interface ZenProviderOptions {
  /**
   * The catalogue derived from Zen's model list (see `catalog.ts`). When
   * present it owns which models are offered: `getModels()` reads its list and
   * `refreshModels` asks it to re-fetch. Omitted, the provider falls back to
   * the pi-ai builtin free set intersected with Zen's ids, which is what every
   * pre-catalogue caller and test expects.
   */
  readonly catalog?: Catalog | undefined;
}

export function zenProvider(
  getSessionId: () => string | undefined = () => undefined,
  getConfigKey: () => string | undefined = () => undefined,
  options: ZenProviderOptions = {},
): Provider {
  const fallbackSession = randomUUID();
  const catalog = options.catalog ?? null;
  // Unconditional: null is itself a valid value (the pre-catalogue path).
  // Leaving the previous instance's catalogue in place made freeModels()
  // report a provider that no longer existed.
  activeCatalog = catalog;
  // Without a catalogue, the pi-ai builtin set is what Zen's live ids get
  // intersected against, so a model Zen dropped can come back when it returns.
  // With one, the catalogue is read live instead (it is empty until a list
  // lands, then replaced wholesale), never snapshotted.
  const baseline = builtinFreeModels();
  const effective = (): Model<Api>[] => (catalog === null ? catalogue : catalog.effectiveModels());
  let catalogue = baseline;
  const provider = createProvider({
    id: PROVIDER_ID,
    name: "OpenCode Zen Free",
    baseUrl: BASE_URL,
    headers: { ...STATIC_ZEN_HEADERS },
    auth: {
      apiKey: {
        name: "OpenCode Zen API key (or anonymous free tier)",
        async resolve({ ctx }) {
          // Headers here feed modelRegistry.getApiKeyAndHeaders(), which is
          // what side-channels forward as options.headers into compat
          // createClient. Main path still sets full dynamic headers in
          // requestOptions().
          const resolved = await resolveZenApiKey({
            env: (name) => ctx.env(name),
            configKey: getConfigKey(),
          });
          return {
            auth: { apiKey: resolved.apiKey, headers: { ...STATIC_ZEN_HEADERS } },
            source: resolved.source,
          };
        },
      },
    },
    models: baseline,
    api: {
      "openai-responses": openAIResponsesApi(),
      "openai-completions": openAICompletionsApi(),
    },
  });

  function requestOptions<T extends StreamOptions>(
    model: Model<Api>,
    options: T = {} as T,
    context?: unknown,
  ): { processed: T; recorder: TransportRecorder } {
    const recorder = createTransportRecorder(
      options?.fetch as FetchFunction | undefined,
      options?.maxTokens ?? model.maxTokens,
    );
    const processed = compatRequestOptions(options, getSessionId, fallbackSession, recorder);
    debugLog(
      `${identitySummary(new Headers(processed.headers as HeadersInit | undefined), "provider")} ${shapeSummary(context, options)}`,
    );
    return { processed, recorder };
  }

  return {
    ...provider,
    // With a catalogue attached this is its post-gate list, so the picker, the
    // exported freeModels(), and the panel endpoint all report one list.
    getModels: () => effective(),
    async refreshModels(ctx) {
      if (catalog !== null) {
        // The catalogue is the list: one re-fetch refreshes it, and what the
        // host persists is exactly what the picker offers.
        if (!ctx.allowNetwork || ctx.signal.aborted) return;
        await catalog.forceRefresh();
        if (catalog.current().source === "none") throw new Error("Zen model catalogue unavailable");
        const next = catalog.effectiveModels();
        await ctx.publish({ persist: { models: next, checkedAt: Date.now() }, update: () => undefined });
        return;
      }
      const select = (ids: Set<unknown>) => baseline.filter((m) => ids.has(m.id));
      if (ctx.stored) {
        const restored = select(new Set(ctx.stored.models.map((m) => m.id)));
        if (
          !(await ctx.publish({
            update: () => {
              catalogue = restored;
            },
          }))
        )
          return;
      }
      if (!ctx.allowNetwork || ctx.signal.aborted) return;
      const signal = ctx.signal;
      // The same fetch the probe round uses. One function, so the host refresh
      // and a probe round cannot end up asking upstream two different questions
      // and disagreeing about the same model.
      const availableIds = await fetchZenModelIds(globalThis.fetch, signal);
      if (availableIds === null) throw new Error("Zen model catalogue unavailable");
      const available = new Set<unknown>(availableIds);
      const next = select(available);
      await ctx.publish({
        persist: { models: next, checkedAt: Date.now() },
        update: () => {
          catalogue = next;
        },
      });
    },
    stream(model, context, options) {
      const key = (options as { apiKey?: unknown } | undefined)?.apiKey;
      const gate = applyAnonymousToolGate(swapCompactionPrompt(toTranscript(context), key), key);
      const { processed, recorder } = requestOptions(model, options, gate.context);
      return withGuidance(provider.stream(model, gate.context, processed), gate, recorder);
    },
    streamSimple(model, context, options) {
      const key = (options as { apiKey?: unknown } | undefined)?.apiKey;
      const gate = applyAnonymousToolGate(swapCompactionPrompt(toTranscript(context), key), key);
      const { processed, recorder } = requestOptions(model, options, gate.context);
      return withGuidance(
        provider.streamSimple(model, gate.context, {
          ...processed,
          reasoning: options?.reasoning ?? (model.id.startsWith("muse-spark-") ? "xhigh" : undefined),
        }),
        gate,
        recorder,
      );
    },
  };
}
