import { ZEN_API_KEY_ENV } from "./zen-identity.js";

/** Upstream failure classes with actionable guidance (see spec v0.2). */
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

/**
 * Advice for a socket-level failure, kept out of {@link ZenFailureKind} on
 * purpose: no status was ever received, so this is not one of the HTTP classes
 * `classifyZenFailure` decides between, and it says nothing about the request
 * Zen would have accepted.
 */
export const ZEN_TRANSPORT_GUIDANCE =
  "請求未送出或連線被中斷，沒有收到任何 HTTP 回應。這是本機到 Zen 的網路層問題，與模型、額度、key 無關；" +
  "請檢查代理、VPN、防火牆與 DNS 後重試。";

const ANON_GATED_PATTERN = /FreeTierError|MissingSessionID|only be used .*OpenCode/i;

/** Sent both for an exhausted anonymous quota and for an admission refusal. */
export const UNRESOLVED_429_PATTERN = /FreeUsageLimitError/;
const QUOTA_PATTERN = /usage[\s\S]{0,40}(exceeded|limit)|rate[\s-]?limit|quota/i;
const BAD_KEY_PATTERN = /invalid[\s\S]{0,60}key|unauthorized|authentication_error/i;

/**
 * Map an upstream failure to its actionable class. Body markers win over
 * status: a 403 carrying key text is still key trouble only when no
 * anonymity-gate marker is present, and an unrecognized 403 stays unknown
 * rather than guessed.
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
 * Which of the three markers {@link ANON_GATED_PATTERN} actually matched.
 *
 * `anon-gated` folds three upstream conditions into one code, and they call for
 * three different repairs: a `FreeTierError` is a tier refusal, a
 * `MissingSessionID` is a header the request failed to carry, and
 * "only be used … OpenCode" is an identity the route did not recognise. The
 * folded code is right for the reader (none of them is a verdict about the
 * model) and useless for the person who has to fix it — so the round records
 * which one fired.
 *
 * This exists because the body is the only place that fact ever exists, and an
 * `inconclusive` is never persisted: without this, a refusal is unanswerable
 * the moment the round ends. Tested in the same order as the pattern, so the
 * marker always names the branch that actually decided the classification.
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
 * Upstream wording that means *this model* is gone, as opposed to a gate, an
 * exhausted quota, or a bad credential. Deliberately narrow: an unrecognized
 * failure must never read as "dead" (see {@link isModelUnavailableFailure}).
 *
 * Calibrated against real Zen bodies on 2026-09-29 rather than written from
 * imagination — the P6 acceptance target was `deepseek-v4-flash-free` dying,
 * and it did not, because the wording is "Model is unavailable." with a
 * filler between the subject and the predicate.
 */
const MODEL_GONE_PATTERNS: readonly RegExp[] = [
  // "Upstream request failed: Model is unavailable." — deepseek-v4-flash-free,
  // whose free tier is over. HTTP 400, credential-independent.
  //
  // The gaps are bounded but NOT dot-excluded: model ids contain dots
  // (`kimi-k2.5-free`, `gpt-5.5-free`), so a `[^.]` class silently failed to
  // match every real body that names the model before the predicate.
  /\bmodel\b.{0,40}?\b(?:is|was)\s+(?:unavailable|unsupported|disabled|retired)\b/i,
  // "Model kimi-k2.5-free is not supported" — the route declining to serve a
  // model a catalogue still listed at zero cost. Observed 2026-09-29 on 25 of 34
  // catalogue models, HTTP 401. Counted as gone: on this provider a Zen key
  // changes the quota, NOT the model list, so these models are unavailable to a
  // keyed caller too. `ModelError` is a model-routing error, not an auth one.
  /\bmodels?\b.{0,60}?\bnot\s+supported\b/i,
  // "model not found" / "does not exist" / "unrecognized model"
  /\bmodels?\b.{0,24}?\b(?:not\s+found|does\s+not\s+exist|unrecognized)\b/i,
  /\bno\s+longer\s+(?:available|served|supported|provided|offered)\b/i,
  /\b(?:retired|sunset|discontinued|decommissioned)\b/i,
];

/**
 * The same sentence about the REQUEST rather than the model. Zen answers
 * `Model space-bunny-free is not supported for format openai` (HTTP 401) when a
 * healthy model is sent down the wrong channel — the model is fine, the
 * request shape is not. Counting that as death would empty the picker the
 * moment channel inference ever picks wrong, so the format-scoped reading is
 * excluded explicitly. Observed 2026-09-29.
 */
const FORMAT_SCOPED_PATTERN = /\bfor\s+format\b|\bunsupported\s+format\b|\bformat\s+is\s+not\b/i;

/**
 * A failure about the ENDPOINT is not a failure about the model, and the two
 * are one word apart on this provider: `ling-3.0-flash-fin-free` answers
 * "Upstream request failed: Endpoint is unavailable." while the genuinely dead
 * `deepseek-v4-flash-free` answers the same sentence with "Model". Matching
 * "is unavailable" without this guard would empty the picker of working
 * models, so the endpoint reading is excluded by name.
 */
const ENDPOINT_FAILURE_PATTERN =
  /\bendpoint\b.{0,40}?\b(?:is|was)\s+(?:unavailable|unsupported|not\s+found|unreachable)\b/i;

/** Statuses that mean the addressed model itself is gone. */
const MODEL_GONE_STATUSES = new Set([404, 410]);

/**
 * Whether an upstream failure *positively* identifies this model as gone.
 *
 * `dead` is the only probe verdict that removes a model from the picker, so
 * this predicate is the whole safety boundary: it must not fire by default.
 * A single gated IP makes every model answer 403 `FreeTierError` at once —
 * if that reached `dead` the whole catalogue would empty itself. Every
 * specific marker the request path already understands is therefore excluded
 * *before* the model-gone check, so a body carrying both a quota marker and
 * model wording resolves to `inconclusive` (the safe side).
 */
export function isModelUnavailableFailure(status: number, bodyText: string): boolean {
  const body = typeof bodyText === "string" ? bodyText : "";
  // A gate, an exhausted quota, or a credential problem is never evidence
  // about the model itself. These run first and are stronger than any status:
  // a body carrying both a quota marker and model wording resolves to
  // `inconclusive`, the safe side.
  if (ANON_GATED_PATTERN.test(body)) return false;
  if (QUOTA_PATTERN.test(body)) return false;
  if (BAD_KEY_PATTERN.test(body)) return false;
  // Nor is an unreachable endpoint.
  if (ENDPOINT_FAILURE_PATTERN.test(body)) return false;
  if (MODEL_GONE_STATUSES.has(status)) return true;
  if (!MODEL_GONE_PATTERNS.some((pattern) => pattern.test(body))) return false;
  // "not supported for format openai" is the channel being wrong, not the
  // model being gone.
  if (FORMAT_SCOPED_PATTERN.test(body)) return false;
  // 429 is always the quota bucket, never the model.
  if (status === 429) return false;
  // 401 is usually the credential, but a body that NAMES the model as
  // unsupported is the route declining to serve it, which is the exact question
  // this probe was sent to answer — and a key would not change the answer,
  // since one changes the quota rather than the model list. A genuinely bad or
  // missing key never gets here: BAD_KEY_PATTERN above claims it first.
  return true;
}
