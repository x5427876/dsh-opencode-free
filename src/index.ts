/**
 * DSH host plugin: registers the `opencode-zen-free` provider route on `ctx.llm` through DSH's
 * generic `PiAiAdapter`, and the routes the panel reads. Requests go straight to Zen over
 * pi-ai's transports; tools execute through DSH.
 */
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import type { PiAiAdapterOptions } from "@deepseek-ai/dsh-llm-pi-ai";
import z from "@deepseek-ai/schemastery";
import { createModels } from "@earendil-works/pi-ai";
import type {
  AuthContext,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  Provider,
} from "@earendil-works/pi-ai";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import { Buffer } from "node:buffer";
import { createCatalog } from "./catalog.js";
import { cachePath } from "./catalog-cache.js";
import type { Catalog } from "./catalog.js";
import type { FetchLike, FetchLikeResponse } from "./catalog-list.js";
import { ANONYMOUS_KEY, PROVIDER_ID, ZEN_API_KEY_ENV } from "./zen-identity.js";
import { builtinFreeModels, builtinKnownApis, catalogTemplate } from "./zen-models.js";
import { patchCompatDirectTransport, patchGlobalFetchForZen, patchNodeHttpForZen } from "./zen-patches.js";
import { probeModel } from "./zen-probe.js";
import { zenProvider } from "./zen-provider.js";
import type { ProbeStreamer } from "./zen-probe.js";
import { needsOpenCodeCiphers, zenHttpsFetch } from "./zen-tls.js";

export { OPENCODE_SUMMARIZATION_PROMPT, swapCompactionPrompt } from "./zen-compaction.js";
export {
  ZEN_FAILURE_GUIDANCE,
  ZEN_TRANSPORT_GUIDANCE,
  classifyZenFailure,
  isModelUnavailableFailure,
} from "./zen-failures.js";
export {
  createTransportRecorder,
  describeTransportCause,
  isEncryptedContentError,
  stripStaleReasoning,
} from "./zen-fetch.js";
export { mapTransportErrorToGuidance } from "./zen-guidance.js";
export {
  BASE_URL,
  OPENCODE_CLIENT,
  OPENCODE_PROJECT,
  OPENCODE_USER_AGENT,
  PROVIDER_ID,
  STATIC_ZEN_HEADERS,
  ZEN_API_KEY_ENV,
  requestHeader,
  resolveZenApiKey,
  sessionHeader,
} from "./zen-identity.js";
export { builtinFreeModels, builtinKnownApis, catalogTemplate } from "./zen-models.js";
export { probeModel } from "./zen-probe.js";
export { fetchZenModelIds, freeModels, zenProvider } from "./zen-provider.js";
export type { ProbeDeps, ProbeOutcome, ProbeStreamer } from "./zen-probe.js";

export const name = "opencode-free";
// `webServer` backs the routes the panel reads.
export const inject: readonly string[] = ["llm", "webServer"];

/** Panel routes. The prefix is package-scoped, so it cannot collide. */
const CATALOG_ROUTE = "/dsh-opencode-free/api/catalog";
const REFRESH_ROUTE = "/dsh-opencode-free/api/refresh";
const PROBE_ROUTE = "/dsh-opencode-free/api/probe";

/** Plugin configuration: only the optional Zen key. Everything else is automatic. */
export interface Config {
  readonly apiKey?: string | undefined;
  // Volatile, or DSH does not serve the panel's form row. DSH passes a live ref; tests and
  // other hosts may pass a plain array.
  readonly hiddenModels?:
    readonly string[] | { readonly get: () => readonly string[] | undefined } | undefined;
}

export const Config = z.object({
  apiKey: z.string(),
  hiddenModels: z.array(z.string()).default([]).volatile(),
});

const PI_AI_AUTH_CONTEXT: AuthContext = Object.freeze({
  async env(name: string): Promise<string | undefined> {
    return process.env[name];
  },
  async fileExists(path: string): Promise<boolean> {
    const expanded =
      path === "~" || path.startsWith("~/") ? resolvePath(homedir(), path.slice(1).replace(/^\//, "")) : path;
    try {
      await access(expanded);
      return true;
    } catch {
      return false;
    }
  },
});

/**
 * `PiAiAdapter` requires a credential store. The key comes from the config or the environment
 * on every request, so this one holds nothing.
 */
class EphemeralCredentialStore {
  async read(): Promise<Credential | undefined> {
    return undefined;
  }
  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    return [];
  }
  async modify(
    _providerId: string,
    update: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return update(undefined);
  }
  async delete(_providerId: string, options?: AuthOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
  }
}

// Minimal structural view of the DSH host context this plugin consumes.
interface HostContext {
  readonly llm: {
    readonly registerAdapter: (providers: readonly string[], adapter: unknown) => unknown;
  };
  readonly get: (key: string) => unknown;
  readonly inject: (requires: readonly string[], apply: (child: never) => void) => void;
  readonly effect: (fn: () => (() => void) | void, label?: string) => unknown;
  readonly [key: string]: unknown;
}

/** The subset of `webServer.register` this plugin uses (gitbash-shell's shape). */
interface WebServerContext {
  readonly webServer: {
    readonly register: (options: { kind: "prefix"; path: string; handler: RouteHandler }) => () => void;
  };
  readonly effect: (fn: () => (() => void) | void, label?: string) => unknown;
}

type RouteRequest = { readonly method?: string; readonly headers?: Record<string, string | undefined> };
type RouteResponse = {
  writeHead: (code: number, headers: Record<string, string | number>) => void;
  end: (body: string) => void;
};
type RouteHandler = (req: RouteRequest, res: RouteResponse) => void;

function sendJson(res: RouteResponse, code: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    // Never cached: the panel repaints from a snapshot that changes underneath it.
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * The payload of all three panel routes. Never a config value, and never the full model
 * records, which carry request-shaping internals.
 */
function catalogPayload(catalog: Catalog): Record<string, unknown> {
  const snapshot = catalog.current();
  return {
    visible: [...snapshot.visible],
    models: snapshot.capabilities.map((card) => ({ ...card })),
    source: snapshot.source,
    updatedAt: snapshot.updatedAt,
    // Entries whose cost could not be read. Non-zero means the list may be short.
    unclassified: snapshot.unclassified,
    refreshing: snapshot.refreshing,
    ...(snapshot.probedAt === undefined ? {} : { probedAt: snapshot.probedAt }),
    ...(snapshot.probeInconclusive === undefined ? {} : { probeInconclusive: snapshot.probeInconclusive }),
  };
}

/**
 * Same-origin fence for the mutating routes: a POST must carry an Origin or Referer matching
 * Host, so a third-party page cannot spend the shared quota.
 */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "0.0.0.0"]);

function sameOrigin(req: RouteRequest): boolean {
  const headers = req.headers ?? {};
  const host = headers.host ?? "";
  const origin = headers.origin ?? headers.referer ?? "";
  if (host === "" || origin === "") return false;
  // Host must name this machine: under DNS rebinding a hostile page sends an Origin and a Host
  // that agree with each other.
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  if (!LOCAL_HOSTS.has(name.toLowerCase())) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function registerCatalogRoutes(ctx: HostContext, catalog: Catalog): void {
  try {
    ctx.inject(["webServer"], (child: never) => {
      const wctx = child as unknown as WebServerContext;
      try {
        const readHandler: RouteHandler = (req, res) => {
          if ((req.method ?? "GET").toUpperCase() !== "GET") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          sendJson(res, 200, catalogPayload(catalog));
        };
        const refreshHandler: RouteHandler = (req, res) => {
          if ((req.method ?? "GET").toUpperCase() !== "POST") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { error: "forbidden", reason: "cross-origin" });
            return;
          }
          // Awaited, so the panel repaints from the new list.
          catalog
            .forceRefresh()
            .catch(() => undefined)
            .then(() => sendJson(res, 200, catalogPayload(catalog)));
        };
        // POST starts a round and GET reports its progress, which the panel polls.
        const probeHandler: RouteHandler = (req, res) => {
          const method = (req.method ?? "GET").toUpperCase();
          if (method === "GET") {
            sendJson(res, 200, catalog.probeProgress());
            return;
          }
          if (method !== "POST") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          if (!sameOrigin(req)) {
            sendJson(res, 403, { error: "forbidden", reason: "cross-origin" });
            return;
          }
          // 202 at once: a round sends one request per model and can outlast the host's request
          // timeout. The body carries no progress, because `running` is not set yet and the
          // panel would read the round as finished.
          void catalog.forceProbes().catch(() => undefined);
          sendJson(res, 202, catalogPayload(catalog));
        };
        const disposers = [
          wctx.webServer.register({ kind: "prefix", path: CATALOG_ROUTE, handler: readHandler }),
          wctx.webServer.register({ kind: "prefix", path: REFRESH_ROUTE, handler: refreshHandler }),
          wctx.webServer.register({ kind: "prefix", path: PROBE_ROUTE, handler: probeHandler }),
        ];
        wctx.effect(
          () => () => {
            for (const dispose of disposers) {
              try {
                dispose();
              } catch {
              }
            }
          },
          "opencode-free: catalogue routes",
        );
      } catch (error) {
        // A missing route degrades the panel only.
        console.warn(`opencode-free: catalogue routes failed: ${(error as Error)?.message ?? error}`);
      }
    });
  } catch (error) {
    console.warn(`opencode-free: webServer wiring failed: ${(error as Error)?.message ?? error}`);
  }
}

export function apply(ctx: HostContext, config?: Config): void {
  const configuredKey = config?.apiKey?.trim() || undefined;
  const getConfigKey = (): string | undefined =>
    configuredKey || process.env[ZEN_API_KEY_ENV]?.trim() || undefined;

  const template = catalogTemplate();
  // `hiddenModels` is read live, so the picker and a probe round always agree on it.
  const rawHidden: unknown = config?.hiddenModels;
  const hiddenGet =
    typeof rawHidden === "object" && rawHidden !== null && "get" in rawHidden
      ? (rawHidden as { readonly get?: unknown }).get
      : undefined;
  const isHidden = (id: string): boolean => {
    const live: unknown = typeof hiddenGet === "function" ? (hiddenGet as () => unknown)() : rawHidden;
    const list: readonly string[] = Array.isArray(live) ? (live as readonly string[]) : [];
    return list.some((entry) => String(entry).trim() === id);
  };

  let provider: Provider = undefined as unknown as Provider;
  const catalog = createCatalog({
    template: template ?? builtinFreeModels()[0]!,
    knownApis: builtinKnownApis(),
    cachePath: cachePath(),
    hidden: isHidden,
    fetchImpl: ((url, init) =>
      fetch(url, init as RequestInit) as unknown as Promise<FetchLikeResponse>) as FetchLike,
    now: Date.now,
    // The provider needs the catalogue and the probe needs the provider, so this closure reads
    // `provider` at call time.
    probe: async (model) =>
      await probeModel(model, {
        provider: provider as unknown as ProbeStreamer,
        apiKey: getConfigKey() ?? ANONYMOUS_KEY,
      }),
  });
  registerCatalogRoutes(ctx, catalog);

  provider = zenProvider(() => undefined, getConfigKey, { catalog });
  const filtered = {
    ...provider,
    getModels: () => {
      // Fire-and-forget, so a cold catalogue never delays the read that refreshes it.
      void catalog.ensureFresh().catch(() => undefined);
      // One round per local day, started the same way; without a list there is nothing to
      // probe.
      const snapshot = catalog.current();
      if (snapshot.source !== "none") void catalog.runProbes().catch(() => undefined);
      return provider.getModels().filter((m) => !isHidden(m.id));
    },
    // Required by the pi-ai Provider interface; DSH never calls it.
    refreshModels: (c: unknown) => (provider as { refreshModels: (c: unknown) => unknown }).refreshModels(c),
  };
  const auth = Object.freeze({
    credentials: new EphemeralCredentialStore() as unknown as CredentialStore,
    authContext: PI_AI_AUTH_CONTEXT,
  });
  const authModels = createModels(auth);
  authModels.setProvider(filtered as unknown as Parameters<typeof authModels.setProvider>[0]);
  const profile = Object.freeze({
    provider: PROVIDER_ID,
    displayName: "OpenCode Zen Free",
    piProvider: filtered,
    modelErrors: /* @__PURE__ */ new Map<string, string>(),
    configuredMaxTokens: /* @__PURE__ */ new Map<string, number>(),
    streamIdleTimeoutMs: 600 * 1_000,
    timeoutMs: 180_000,
    maxRequestImageBytes: 20 * 1024 * 1024,
    requestImagePixelBudget: 2048 * 2048,
    requestImageMaxBytes: 1024 * 1024,
    retryPolicy: resolveRetryPolicy(undefined, "opencode-free retryPolicy"),
    cacheRetention: "short" as const,
    transport: "sse" as const,
  });
  const profiles = /* @__PURE__ */ new Map([[PROVIDER_ID, profile]]);
  const adapter = new PiAiAdapter({
    profiles: () => profiles as unknown as ReturnType<PiAiAdapterOptions["profiles"]>,
    auth,
    resolveApiKey: async (route: string) => {
      if (route !== PROVIDER_ID) return undefined;
      return getConfigKey() ?? ANONYMOUS_KEY;
    },
    resolveAttachments: () => ctx.get("attachments"),
  } as unknown as PiAiAdapterOptions);
  ctx.llm.registerAdapter([PROVIDER_ID], adapter);

  // Requests that bypass the provider (compat transport, fetch, node:http) get the same Zen
  // identity. A failed patch must not break registration, and disposing the plugin undoes the
  // patches, which are process-wide.
  const restoreTransport: Array<() => void> = [];
  try {
    restoreTransport.push(patchCompatDirectTransport(() => undefined));
  } catch {
    // The provider still works without it.
  }
  try {
    restoreTransport.push(
      patchGlobalFetchForZen(() => undefined, needsOpenCodeCiphers() ? zenHttpsFetch : undefined),
    );
  } catch {
    // The known paths are already covered.
  }
  try {
    restoreTransport.push(patchNodeHttpForZen(() => undefined));
  } catch {
    // Fetch covers the common case.
  }
  ctx.effect(
    () => () => {
      for (const restore of restoreTransport) {
        try {
          restore();
        } catch {
          // Best effort.
        }
      }
    },
    "opencode-free: transport patches",
  );
}
