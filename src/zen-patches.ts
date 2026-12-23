/** Process-wide patches that give requests outside the provider the same Zen identity. */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { Api, FetchFunction, Model, StreamOptions } from "@earendil-works/pi-ai";
import { getApiProvider, registerApiProvider } from "@earendil-works/pi-ai/compat";
import { applyAnonymousToolGate } from "./zen-admission.js";
import { swapCompactionPrompt, toTranscript } from "./zen-compaction.js";
import { debugLog, identitySummary, shapeSummary } from "./zen-debug.js";
import { createTransportRecorder } from "./zen-fetch.js";
import { withGuidance } from "./zen-guidance.js";
import {
  ANONYMOUS_KEY,
  BASE_URL,
  GUARD_FALLBACK_SESSION,
  OPENCODE_CLIENT,
  OPENCODE_PROJECT,
  OPENCODE_USER_AGENT,
  PROVIDER_ID,
  type SessionGetter,
  ZEN_IDENTITY_HEADERS,
  ZEN_SESSION_PATTERN,
  applyZenIdentity,
  sessionHeader,
  sessionIdentity,
} from "./zen-identity.js";
import { SUPPORTED_APIS } from "./zen-models.js";
import { compatRequestOptions } from "./zen-request.js";
import { OPENCODE_TLS_CIPHERS, needsOpenCodeCiphers } from "./zen-tls.js";

type CompatApiEntry = ReturnType<typeof getApiProvider>;

/** Unpatched compat entries, on globalThis so a reload wraps the original, not a wrapper. */
const COMPAT_ORIGINALS_KEY = "__dshOpenCodeFreeCompatOriginals";
function compatOriginals(): Map<string, NonNullable<CompatApiEntry>> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[COMPAT_ORIGINALS_KEY];
  if (existing instanceof Map) return existing as Map<string, NonNullable<CompatApiEntry>>;
  const created = new Map<string, NonNullable<CompatApiEntry>>();
  g[COMPAT_ORIGINALS_KEY] = created;
  return created;
}

/**
 * Wrap pi-ai's registry entry for each supported api. Restoring puts the original back only
 * while the registry still holds this patch's entry, so a plugin that registered later keeps
 * its own.
 */
export function patchCompatDirectTransport(getSessionId: SessionGetter = () => undefined): () => void {
  const stash = compatOriginals();
  const installed = new Map<string, CompatApiEntry>();
  for (const api of SUPPORTED_APIS) {
    if (!stash.has(api)) {
      const current = getApiProvider(api);
      if (!current) continue;
      stash.set(api, current);
    }
    const original = stash.get(api)!;
    const fallbackSession = randomUUID();
    // No reasoning default here: in compat, omission means off.
    const wrapStream = (stream: (...args: never[]) => unknown) => {
      const origStream = stream.bind(original);
      return (model: Model<Api>, context: never, options: StreamOptions) => {
        if ((model as Model<Api>).provider !== PROVIDER_ID)
          return origStream(model as never, context as never, options as never);
        const key = (options as { apiKey?: unknown } | undefined)?.apiKey;
        const gate = applyAnonymousToolGate(swapCompactionPrompt(toTranscript(context), key), key);
        const ctx = gate.context;
        const recorder = createTransportRecorder(
          options?.fetch as FetchFunction | undefined,
          options?.maxTokens ?? model.maxTokens,
        );
        const processed = compatRequestOptions(options, getSessionId, fallbackSession, recorder);
        debugLog(
          `${identitySummary(new Headers(processed.headers as HeadersInit | undefined), "compat")} ${shapeSummary(ctx, options)}`,
        );
        const out = origStream(model as never, ctx as never, processed as never);
        return withGuidance(out as object, gate, recorder);
      };
    };
    registerApiProvider(
      {
        api: api as Parameters<typeof registerApiProvider>[0]["api"],
        stream: wrapStream(original.stream as (...args: never[]) => unknown) as never,
        streamSimple: wrapStream(original.streamSimple as (...args: never[]) => unknown) as never,
      },
      "dsh-opencode-free",
    );
    installed.set(api, getApiProvider(api));
  }
  return () => {
    for (const [api, ours] of installed) {
      if (getApiProvider(api) !== ours) continue;
      const original = stash.get(api);
      if (original) {
        registerApiProvider({
          api: api as Parameters<typeof registerApiProvider>[0]["api"],
          stream: original.stream,
          streamSimple: original.streamSimple,
        } as Parameters<typeof registerApiProvider>[0]);
      }
      stash.delete(api);
    }
    installed.clear();
  };
}

/** Where the unpatched global fetch is stashed. */
const FETCH_GUARD_ORIGINAL_KEY = "__dshOpenCodeFreeFetchOriginal";

function zenPath(input: unknown): string {
  try {
    if (typeof input === "string") return new URL(input).pathname;
    if (input instanceof URL) return input.pathname;
    const url = (input as { url?: unknown })?.url;
    if (typeof url === "string") return new URL(url).pathname;
    return String(input).slice(0, 80);
  } catch {
    return "(unparseable)";
  }
}

function isZenRequest(input: unknown): boolean {
  try {
    const value = typeof input === "string" || input instanceof URL
      ? input
      : (input as { url?: unknown } | null)?.url;
    if (typeof value !== "string" && !(value instanceof URL)) return false;
    const url = new URL(value);
    const base = new URL(BASE_URL);
    return url.origin === base.origin &&
      (url.pathname === base.pathname || url.pathname.startsWith(`${base.pathname}/`));
  } catch {
    return false;
  }
}

/**
 * Last resort: any in-process `fetch` to the Zen base URL carries the free-tier identity, even
 * on paths that bypass the provider and the compat patch. Other hosts pass through.
 *
 * `zenTransport`, when given, carries the Zen requests: the gate refuses a client whose TLS
 * cipher list differs from the official CLI's, and Node's fetch cannot change it per request.
 */
export function patchGlobalFetchForZen(
  getSessionId: SessionGetter = () => undefined,
  zenTransport?: (input: unknown, init?: unknown) => Promise<Response>,
): () => void {
  const g = globalThis as Record<string, unknown>;
  if (!g[FETCH_GUARD_ORIGINAL_KEY]) g[FETCH_GUARD_ORIGINAL_KEY] = globalThis.fetch;
  const original = g[FETCH_GUARD_ORIGINAL_KEY] as typeof fetch;
  const callOriginal = (input: unknown, init: unknown): Promise<Response> =>
    (original as (u: never, i: never) => Promise<Response>)(input as never, init as never);
  const callZen = zenTransport ?? callOriginal;
  const guarded = (async (input: unknown, init?: unknown) => {
    if (!isZenRequest(input)) return callOriginal(input, init);
    const rawInit = (init ?? {}) as Record<string, unknown>;
    // Only building the identity may fall back to the original request. A network failure below
    // must reach the caller: resending without the identity would turn it into a 403 "tier
    // refused".
    let headers: Headers;
    try {
      headers = new Headers(input instanceof Request ? input.headers : undefined);
      if (rawInit.headers !== undefined) {
        headers = new Headers(rawInit.headers as HeadersInit);
      }
      const existing = headers.get("x-opencode-session");
      const session =
        existing && ZEN_SESSION_PATTERN.test(existing)
          ? existing
          : sessionHeader(getSessionId() ?? GUARD_FALLBACK_SESSION);
      applyZenIdentity(headers, { session, apiKey: ANONYMOUS_KEY });
    } catch {
      return callOriginal(input, init);
    }
    debugLog(identitySummary(headers, "fetch"));
    const startedAt = Date.now();
    try {
      const response = await callZen(input, { ...rawInit, headers });
      debugLog(`fetch <- ${response.status} ${zenPath(input)} after ${Date.now() - startedAt}ms`);
      return response;
    } catch (error) {
      const detail = error instanceof Error ? `${error.name}: ${error.message || "(empty)"}` : String(error);
      debugLog(`fetch FAILED ${zenPath(input)} after ${Date.now() - startedAt}ms: ${detail.slice(0, 200)}`);
      throw error;
    }
  }) as typeof fetch;
  globalThis.fetch = guarded;
  return () => {
    if (globalThis.fetch === guarded) globalThis.fetch = original;
  };
}

/** Header shapes accepted by node:http/https, which axios and node-fetch style callers use. */
export type NodeHeadersInit =
  Record<string, string | string[] | number | undefined> | [string, string][] | Headers | undefined;

function readNodeHeader(headers: NodeHeadersInit, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) {
    for (let i = headers.length - 1; i >= 0; i--) {
      const pair = headers[i];
      if (pair && pair[0]?.toLowerCase() === lower) return String(pair[1]);
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (value === undefined) return undefined;
    return Array.isArray(value) ? String(value[0]) : String(value);
  }
  return undefined;
}

export function applyZenHeadersToNodeHeaders(
  headers: NodeHeadersInit,
  getSessionId: SessionGetter = () => undefined,
): NodeHeadersInit {
  let out = headers;
  const set = (name: string, value: string): void => {
    if (!out) {
      out = { [name]: value };
      return;
    }
    if (out instanceof Headers) {
      out.set(name, value);
      return;
    }
    if (Array.isArray(out)) {
      const lower = name.toLowerCase();
      out = [...out.filter((pair) => pair?.[0]?.toLowerCase() !== lower), [name, value] as [string, string]];
      return;
    }
    const lower = name.toLowerCase();
    for (const key of Object.keys(out)) {
      if (key.toLowerCase() === lower) delete (out as Record<string, unknown>)[key];
    }
    (out as Record<string, string>)[name] = value;
  };
  const existing = readNodeHeader(out, "x-opencode-session");
  const session =
    existing && ZEN_SESSION_PATTERN.test(existing) ? existing : sessionHeader(getSessionId() ?? GUARD_FALLBACK_SESSION);
  const perSession = sessionIdentity(session);
  for (const name of ZEN_IDENTITY_HEADERS) {
    const want =
      name === "Authorization"
        ? `Bearer ${readNodeHeader(out, "authorization") ? String(readNodeHeader(out, "authorization")).replace(/^Bearers+/i, "") : ANONYMOUS_KEY}`
        : name === "User-Agent"
          ? OPENCODE_USER_AGENT
          : name === "x-opencode-client"
            ? OPENCODE_CLIENT
            : name === "x-opencode-project"
              ? OPENCODE_PROJECT
              : perSession[name];
    if (name === "Authorization" && readNodeHeader(out, "authorization")) continue;
    set(name, want);
  }
  return out;
}

function splitHttpArgs(args: unknown[]): { options: Record<string, unknown>; callback: unknown } {
  const [first, second, third] = args;
  if (typeof first === "string" || first instanceof URL) {
    const url = typeof first === "string" ? new URL(first) : first;
    const opts = (typeof second === "object" && second !== null ? second : {}) as Record<string, unknown>;
    return {
      options: {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        ...opts,
      },
      callback: typeof second === "function" ? second : third,
    };
  }
  return { options: { ...((first as Record<string, unknown> | undefined) ?? {}) }, callback: second };
}

export function isZenNodeRequestOptions(options: Record<string, unknown>): boolean {
  const host = String(options.hostname ?? options.host ?? "");
  const port = options.port === undefined || options.port === "" ? "" : `:${options.port}`;
  return isZenRequest(`${options.protocol ?? "https:"}//${host}${port}${options.path ?? "/"}`);
}

const NODE_HTTP_ORIGINALS_KEY = "__dshOpenCodeFreeNodeHttpOriginals";

type NodeHttpModule = Record<string, (...args: never[]) => unknown>;

function nodeHttpStash(): Map<string, (...args: never[]) => unknown> {
  const g = globalThis as Record<string, unknown>;
  const existing = g[NODE_HTTP_ORIGINALS_KEY];
  if (existing instanceof Map) return existing as Map<string, (...args: never[]) => unknown>;
  const created = new Map<string, (...args: never[]) => unknown>();
  g[NODE_HTTP_ORIGINALS_KEY] = created;
  return created;
}

export function patchNodeHttpForZen(getSessionId: SessionGetter = () => undefined): () => void {
  const require = createRequire(import.meta.url);
  const targets: [string, NodeHttpModule][] = [
    ["http", require("node:http")],
    ["https", require("node:https")],
  ];
  const stash = nodeHttpStash();
  // What each replacement stands in for, so unloading can put it back.
  const replaced: Array<[NodeHttpModule, string, unknown, unknown]> = [];
  for (const [modName, mod] of targets) {
    for (const fnName of ["request", "get"]) {
      const key = `${modName}.${fnName}`;
      if (!stash.has(key) && typeof mod[fnName] === "function") stash.set(key, mod[fnName]);
      const original = stash.get(key);
      if (!original) continue;
      const callOriginal = (self: unknown, args: unknown[]): unknown =>
        (original as (...a: unknown[]) => unknown).apply(self, args);
      const wrapped = function (this: unknown, ...args: unknown[]) {
        try {
          const { options, callback } = splitHttpArgs(args);
          if (!isZenNodeRequestOptions({ ...options, protocol: options.protocol ?? `${modName}:` })) {
            return callOriginal(this, args);
          }
          options.headers = applyZenHeadersToNodeHeaders(
            options.headers as NodeHeadersInit,
            getSessionId,
          ) as unknown as Record<string, unknown>;
          if (modName === "https" && options.ciphers === undefined && needsOpenCodeCiphers()) {
            options.ciphers = OPENCODE_TLS_CIPHERS;
          }
          return callOriginal(this, [options, callback]);
        } catch {
          return callOriginal(this, args);
        }
      };
      mod[fnName] = wrapped as (...args: never[]) => unknown;
      replaced.push([mod, fnName, original, wrapped]);
    }
  }
  // Restore only what is still ours: a plugin that wrapped `http.request` later keeps its
  // wrapper.
  return () => {
    for (const [mod, fnName, original, wrapped] of replaced) {
      if (typeof original === "function" && mod[fnName] === wrapped) {
        mod[fnName] = original as (...args: never[]) => unknown;
      }
    }
  };
}
