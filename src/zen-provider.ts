/** The pi-ai provider DSH talks to; it wires the zen-* modules together. */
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

/** The catalogue of the live provider, so {@link freeModels} reports what the picker offers. */
let activeCatalog: Catalog | null = null;

/** The models the picker offers; the pi-ai builtin free set when no catalogue is attached. */
export function freeModels(): Model<Api>[] {
  return activeCatalog === null ? builtinFreeModels() : activeCatalog.effectiveModels();
}

/**
 * The ids Zen currently serves. Null on any failure or malformed body: only a successful answer
 * may narrow the catalogue.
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
      .filter((id): id is string => typeof id === "string" && id !== "");
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

export interface ZenProviderOptions {
  /**
   * Owns which models are offered. Without it the provider offers the pi-ai builtin free set
   * intersected with Zen's ids.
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
  // Unconditional, so a provider without a catalogue clears the previous one's.
  activeCatalog = catalog;
  // The full builtin set, so a model Zen drops can come back when it returns.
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
          // Side-channels forward these headers into compat createClient; the request path sets
          // the full per-request identity itself.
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
    getModels: () => effective(),
    async refreshModels(ctx) {
      if (catalog !== null) {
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
