/**
 * Who the plugin says it is: endpoint, client version, headers and session ids, all defined
 * here only.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";

export const PROVIDER_ID = "opencode-zen-free";
export const BASE_URL = "https://opencode.ai/inference/openai/v1";

/** The version the plugin calls itself on the wire. */
const PLUGIN_VERSION: string = createRequire(import.meta.url)("../package.json").version;

/** The OpenCode CLI release whose request format anonymous requests follow (ADR 0008). */
export const OPENCODE_CLI_VERSION = "2.6.7";

/** The CLI's own form, with the plugin named at the end so upstream can tell the two apart. */
export const OPENCODE_USER_AGENT = `opencode/latest/${OPENCODE_CLI_VERSION}/cli dsh-opencode-free/${PLUGIN_VERSION}`;
export const OPENCODE_CLIENT = "cli";

/** The CLI sends a 40-hex project id; a fixed one keeps the host's directories out of it. */
export const OPENCODE_PROJECT = createHash("sha1").update("global").digest("hex");

/** The literal credential the free tier runs on; there is no other. */
export const ANONYMOUS_KEY = "public";

/** The key a request is sent with: the given one, or the anonymous key when there is none. */
export function effectiveApiKey(key: unknown): string {
  return typeof key === "string" && key.trim() ? key : ANONYMOUS_KEY;
}

/**
 * The part of the identity that does not change per request. It sits on the provider, the model
 * and the resolved auth, so calls that bypass the request path still look like OpenCode.
 */
export const STATIC_ZEN_HEADERS: Record<string, string> = {
  "User-Agent": OPENCODE_USER_AGENT,
  "x-opencode-client": OPENCODE_CLIENT,
  "x-opencode-project": OPENCODE_PROJECT,
};

/**
 * Every header the upstream gates admission on. One missing on any path is a 403 that reads
 * like a tier refusal, so tests assert that each path sends exactly these names.
 */
export const ZEN_IDENTITY_HEADERS: readonly string[] = Object.freeze([
  "Authorization",
  "User-Agent",
  "x-client-request-id",
  "x-opencode-client",
  "x-opencode-project",
  "x-opencode-session",
  "x-opencode-session-id",
  "x-session-id",
  "x-session-affinity",
  "traceparent",
  "b3",
]);

const TRACE_IDS = new Map<string, string>();

/**
 * The per-request headers derived from one `ses_` value, in the CLI's form:
 * every session header carries the same id, and the trace id stays fixed for
 * the session while each request gets its own span.
 */
export function sessionIdentity(session: string): Record<string, string> {
  let trace = TRACE_IDS.get(session);
  if (trace === undefined) {
    trace = randomBytes(16).toString("hex");
    TRACE_IDS.set(session, trace);
  }
  const span = randomBytes(8).toString("hex");
  return {
    "x-client-request-id": session,
    "x-opencode-session": session,
    "x-opencode-session-id": session,
    "x-session-id": session,
    "x-session-affinity": session,
    traceparent: `00-${trace}-${span}-01`,
    b3: `${trace}-${span}-1-${randomBytes(8).toString("hex")}`,
  };
}

/**
 * Stamp the whole identity onto a `Headers`. An Authorization the caller already set (a real
 * Zen key) is kept, never downgraded to the anonymous tier.
 */
export function applyZenIdentity(
  headers: Headers,
  options: { readonly session: string; readonly apiKey: string },
): Headers {
  if (!headers.get("authorization")) headers.set("Authorization", `Bearer ${options.apiKey}`);
  headers.set("User-Agent", OPENCODE_USER_AGENT);
  headers.set("x-opencode-client", OPENCODE_CLIENT);
  headers.set("x-opencode-project", OPENCODE_PROJECT);
  for (const [name, value] of Object.entries(sessionIdentity(options.session))) {
    if (name === "x-client-request-id" && headers.get(name)) continue;
    headers.set(name, value);
  }
  return headers;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function base62FromBytes(bytes: Uint8Array, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += BASE62[bytes[i % bytes.length] % 62];
  return out;
}

/**
 * One OpenCode session id per DSH session, for the life of this process: reusing it keeps the
 * upstream's cache affinity, and nothing is persisted. The first 12 hex digits are the CLI's
 * descending timestamp; the gate rejects any other form (ADR 0001).
 */
const SESSION_IDS = new Map<string, string>();
export const GUARD_FALLBACK_SESSION = randomUUID();
let sessionTimestamp = -1;
let sessionCounter = 0;
export const ZEN_SESSION_PATTERN = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
export type SessionGetter = () => string | undefined;

export function sessionHeader(sessionId: string): string {
  const existing = SESSION_IDS.get(sessionId);
  if (existing !== undefined) return existing;
  const timestamp = Math.max(Date.now(), sessionTimestamp);
  if (timestamp !== sessionTimestamp) sessionCounter = 0;
  sessionTimestamp = timestamp;
  if (++sessionCounter > 0xfff) {
    sessionTimestamp++;
    sessionCounter = 1;
  }
  const encoded = ~(BigInt(sessionTimestamp) * 0x1000n + BigInt(sessionCounter));
  const hex = (encoded & 0xffffffffffffn).toString(16).padStart(12, "0");
  const id = `ses_${hex}${base62FromBytes(randomBytes(14), 14)}`;
  SESSION_IDS.set(sessionId, id);
  return id;
}

/** Random valid OpenCode request id (`msg_` + 12 hex + 14 base62). */
export function requestHeader(): string {
  return `msg_${randomBytes(6).toString("hex")}${base62FromBytes(randomBytes(14), 14)}`;
}

/** Env var for an optional Zen API key (account quota instead of anonymous). */
export const ZEN_API_KEY_ENV = "OPENCODE_API_KEY";

/**
 * Key priority: plugin `apiKey` config first, then `OPENCODE_API_KEY`, then
 * anonymous "public".
 */
export async function resolveZenApiKey(input: {
  env: (name: string) => Promise<string | undefined>;
  configKey?: string | undefined;
}): Promise<{ apiKey: string; source: string }> {
  const configured = input.configKey?.trim();
  if (configured) return { apiKey: configured, source: "plugin apiKey config" };
  let envKey: string | undefined;
  try {
    envKey = (await input.env(ZEN_API_KEY_ENV))?.trim() || undefined;
  } catch {
    envKey = undefined;
  }
  if (envKey) return { apiKey: envKey, source: ZEN_API_KEY_ENV };
  return { apiKey: ANONYMOUS_KEY, source: "Anonymous free tier" };
}

/**
 * The one request for Zen's model list, shared by the catalogue and `fetchZenModelIds` so both
 * ask the same question. Without the anonymous bearer and a versioned User-Agent the free tier
 * answers 403.
 */
export function zenListRequest(): { url: string; headers: Record<string, string> } {
  return {
    url: `${BASE_URL}/models`,
    headers: {
      Authorization: `Bearer ${ANONYMOUS_KEY}`,
      "User-Agent": OPENCODE_USER_AGENT,
      "x-opencode-client": OPENCODE_CLIENT,
    },
  };
}
