/** The stream options every Zen request is sent with. */
import type { FetchFunction, StreamOptions } from "@earendil-works/pi-ai";
import {
  type TransportRecorder,
  withEncryptedContentFallback,
  withoutUnresolved429Retry,
} from "./zen-fetch.js";
import {
  OPENCODE_CLIENT,
  OPENCODE_PROJECT,
  OPENCODE_USER_AGENT,
  type SessionGetter,
  ZEN_IDENTITY_HEADERS,
  sessionHeader,
  sessionIdentity,
} from "./zen-identity.js";

export function compatRequestOptions<T extends StreamOptions>(
  options: T,
  getSessionId: SessionGetter,
  fallbackSession: string,
  recorder?: TransportRecorder,
): T {
  const headers = Object.fromEntries(
    Object.entries(options?.headers ?? {}).filter(
      ([name]) =>
        !ZEN_IDENTITY_HEADERS.some((owned) => owned.toLowerCase() === name.toLowerCase()),
    ),
  );
  const opencodeSession = sessionHeader(options?.sessionId ?? getSessionId() ?? fallbackSession);
  // Authorization is rebuilt from the effective key, so a stale incoming header cannot mismatch
  // it.
  const rawKey = (options as { apiKey?: unknown } | undefined)?.apiKey;
  const effectiveApiKey = typeof rawKey === "string" && rawKey.trim() ? rawKey : "public";
  const incomingPayload = (options as { onPayload?: unknown } | undefined)?.onPayload;
  return {
    ...options,
    apiKey: effectiveApiKey,
    // Compaction forces cacheRetention "none", for which pi-ai drops its session headers, and
    // Zen answers 403 without them. Setting the id here keeps them.
    sessionId: opencodeSession,
    timeoutMs: options?.timeoutMs ?? 180_000,
    maxRetries: options?.maxRetries ?? 2,
    fetch: withoutUnresolved429Retry(withEncryptedContentFallback(options?.fetch as FetchFunction | undefined, recorder)) as T["fetch"],
    // pi-ai renders the "off" level as effort "none" or "off", values OpenCode never sends.
    // Strip them to no reasoning object, which is what OpenCode's "Default" sends. A caller's
    // onPayload runs first, so its edits are checked too.
    onPayload: (async (payload: unknown, model: never) => {
      let next = payload as Record<string, unknown>;
      if (typeof incomingPayload === "function") {
        const out = await (incomingPayload as (p: never, m: never) => unknown)(payload as never, model);
        if (out !== undefined) next = out as Record<string, unknown>;
      }
      const reasoning = next?.reasoning;
      if (reasoning !== null && typeof reasoning === "object") {
        const effort = (reasoning as { effort?: unknown }).effort;
        if (effort === "none" || effort === "off") {
          const { reasoning: _dropped, ...rest } = next;
          recorder?.notePayload(rest);
          return rest;
        }
      }
      recorder?.notePayload(next);
      return next === payload ? undefined : next;
    }) as T["onPayload"],
    headers: {
      ...headers,
      Authorization: `Bearer ${effectiveApiKey}`,
      ...sessionIdentity(opencodeSession),
      "x-opencode-client": OPENCODE_CLIENT,
      "x-opencode-project": OPENCODE_PROJECT,
      "User-Agent": OPENCODE_USER_AGENT,
    },
  };
}
