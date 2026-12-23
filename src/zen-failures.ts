/** What an upstream failure means, read from its status and body. */
import { ZEN_API_KEY_ENV } from "./zen-identity.js";

/** Upstream failure classes, each with guidance the user can act on. */
export type ZenFailureKind = "anon-gated" | "unresolved-429" | "quota-exhausted" | "bad-key" | "unknown";

export const ZEN_FAILURE_GUIDANCE: Record<ZenFailureKind, string> = {
  "anon-gated":
    "上游拒絕免費層請求。此錯誤不足以判定匿名額度耗盡或排除插件相容性問題。若有 Zen key，可透過插件 config.apiKey 或環境變數 " +
    ZEN_API_KEY_ENV +
    " 設定後重測；不保證能解除拒絕。",
  "unresolved-429":
    "上游回 429，分不出是匿名額度用盡，還是准入拒絕（上游判定請求不像官方客戶端）。" +
    "在同一個 IP 用官方 OpenCode 送一次：也失敗就是匿名額度用盡，等重置或換網路；官方成功就是准入拒絕，請回報。" +
    "機房或 VPN 的出口 IP 常常已經沒有匿名額度。設定 Zen key（插件 config.apiKey 或 " +
    ZEN_API_KEY_ENV +
    "）可以繼續，但第三方客戶端用 key 只能使用付費模型。",
  "quota-exhausted":
    "額度或速率限制用盡。稍後重試，或掛 Zen key（插件 config.apiKey 或 " + ZEN_API_KEY_ENV + "）繼續用。",
  "bad-key": "Zen key 無效。檢查 key 是否正確、過期或被撤銷；匿名用量不受影響。",
  unknown: "未知的上游錯誤。稍後重試；仍異常請回報狀態碼與錯誤訊息（不要附上 key）。",
};

/** Advice for a socket-level failure. Not a {@link ZenFailureKind}: no status was received. */
export const ZEN_TRANSPORT_GUIDANCE =
  "請求未送出或連線被中斷，沒有收到任何 HTTP 回應。這是本機到 Zen 的網路層問題，與模型、額度、key 無關；" +
  "請檢查代理、VPN、防火牆與 DNS 後重試。";

const ANON_GATED_PATTERN = /FreeTierError|MissingSessionID|only be used .*OpenCode/i;

/** Sent both for an exhausted anonymous quota and for an admission refusal. */
export const UNRESOLVED_429_PATTERN = /FreeUsageLimitError/;
const QUOTA_PATTERN = /usage[\s\S]{0,40}(exceeded|limit)|rate[\s-]?limit|quota/i;
const BAD_KEY_PATTERN = /invalid[\s\S]{0,60}key|unauthorized|authentication_error/i;

/**
 * Map an upstream failure to its class. Body markers win over status, and an unrecognised
 * failure stays `unknown` rather than guessed.
 */
export function classifyZenFailure(status: number, bodyText: string): ZenFailureKind {
  const body = typeof bodyText === "string" ? bodyText : "";
  if (ANON_GATED_PATTERN.test(body)) return "anon-gated";
  if (UNRESOLVED_429_PATTERN.test(body)) return "unresolved-429";
  if (status === 429 || QUOTA_PATTERN.test(body)) return "quota-exhausted";
  if (status === 401 || BAD_KEY_PATTERN.test(body)) return "bad-key";
  return "unknown";
}

/**
 * Which marker of {@link ANON_GATED_PATTERN} matched, tested in the same order. The three need
 * different repairs (a tier refusal, a missing session header, an unrecognised identity), and
 * only the body tells them apart.
 */
export type AnonGateMarker = "FreeTierError" | "MissingSessionID" | "opencode-only" | null;

export function anonGateMarker(bodyText: string): AnonGateMarker {
  const body = typeof bodyText === "string" ? bodyText : "";
  if (/FreeTierError/i.test(body)) return "FreeTierError";
  if (/MissingSessionID/i.test(body)) return "MissingSessionID";
  if (/only be used .*OpenCode/i.test(body)) return "opencode-only";
  return null;
}

/**
 * Upstream wording that means this model is gone, taken from real Zen bodies. Deliberately
 * narrow: see {@link isModelUnavailableFailure}. The gaps are bounded but allow dots, because
 * model ids contain them.
 */
const MODEL_GONE_PATTERNS: readonly RegExp[] = [
  // "Upstream request failed: Model is unavailable." (HTTP 400)
  /\bmodel\b.{0,40}?\b(?:is|was)\s+(?:unavailable|unsupported|disabled|retired)\b/i,
  // "Model kimi-k2.5-free is not supported" (HTTP 401): the route no longer serves the model. A
  // key does not change that, since it raises the quota, not the model list.
  /\bmodels?\b.{0,60}?\bnot\s+supported\b/i,
  // "model not found" / "does not exist" / "unrecognized model"
  /\bmodels?\b.{0,24}?\b(?:not\s+found|does\s+not\s+exist|unrecognized)\b/i,
  /\bno\s+longer\s+(?:available|served|supported|provided|offered)\b/i,
  /\b(?:retired|sunset|discontinued|decommissioned)\b/i,
];

/**
 * The same sentence about the request: a healthy model sent down the wrong channel answers
 * "Model … is not supported for format openai".
 */
const FORMAT_SCOPED_PATTERN = /\bfor\s+format\b|\bunsupported\s+format\b|\bformat\s+is\s+not\b/i;

/**
 * "Endpoint is unavailable" is one word away from "Model is unavailable" and says nothing about
 * the model.
 */
const ENDPOINT_FAILURE_PATTERN =
  /\bendpoint\b.{0,40}?\b(?:is|was)\s+(?:unavailable|unsupported|not\s+found|unreachable)\b/i;

/** Statuses that mean the addressed model itself is gone. */
const MODEL_GONE_STATUSES = new Set([404, 410]);

/**
 * Whether an upstream failure positively identifies this model as gone.
 *
 * `dead` is the only verdict that removes a model from the picker, so this must never fire by
 * default: one gated IP makes every model answer 403 at once. Gate, quota, credential and
 * endpoint failures are therefore excluded before the model wording is read.
 */
export function isModelUnavailableFailure(status: number, bodyText: string): boolean {
  const body = typeof bodyText === "string" ? bodyText : "";
  if (ANON_GATED_PATTERN.test(body)) return false;
  if (QUOTA_PATTERN.test(body)) return false;
  if (BAD_KEY_PATTERN.test(body)) return false;
  if (ENDPOINT_FAILURE_PATTERN.test(body)) return false;
  if (MODEL_GONE_STATUSES.has(status)) return true;
  if (!MODEL_GONE_PATTERNS.some((pattern) => pattern.test(body))) return false;
  if (FORMAT_SCOPED_PATTERN.test(body)) return false;
  // A 429 is always the quota, never the model.
  if (status === 429) return false;
  // A 401 lands here only when the body names the model; a bad key was excluded above.
  return true;
}
