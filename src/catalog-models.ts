import type { Api, Model } from "@earendil-works/pi-ai";
import { type CatalogRecord, isFree, isPlainObject } from "./catalog-list.js";

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** pi-ai's level vocabulary, in the order it filters them. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * `getSupportedThinkingLevels` treats `xhigh` and `max` as opt-in — absent from
 * the map means NOT offered — but includes `off`/`minimal`/`low`/`medium`/`high`
 * unless they are explicitly mapped to `null`. A faithful map therefore has to
 * null out the ones the list does not publish; leaving them absent would
 * offer a level the model rejects.
 */
const OPT_IN_THINKING_LEVELS = new Set<string>(["xhigh", "max"]);

/**
 * D6: the reasoning levels the list publishes for this model
 * (`capabilities.reasoning.effort`), as pi-ai's `thinkingLevelMap`.
 *
 * The values are identity because OpenCode is OpenAI-compatible and the level
 * name is what goes on the wire (`reasoning_effort` on completions, `effort` on
 * responses); the map's job here is to say which levels EXIST. A published
 * `none` is not a level pi-ai has a name for and is ignored.
 *
 * `off` is deliberately left absent (offered) rather than nulled: it means
 * "send no reasoning parameter", which is a real choice the user asked to keep
 * as an explicit row. The placeholder effort pi-ai would otherwise put on the
 * wire for it (`"none"` by default, `"off"` when explicitly chosen — neither of
 * which pi-ai's own builtin records nor OpenCode ever send) is stripped back
 * to "no reasoning object" by the plugin's onPayload guard in zen-provider.ts,
 * so offering it is safe.
 *
 * `undefined` means "no level list was published, so make no claim" — pi-ai
 * then falls back to its own default set. Guessing there would offer levels
 * upstream rejects, which surfaces as an `UNSUPPORTED_REASONING_EFFORT` failure
 * rather than as a clamp.
 */
export function thinkingLevelMapFor(record: CatalogRecord): Record<string, string | null> | undefined {
  const capabilities = record.capabilities;
  const reasoning = isPlainObject(capabilities) ? capabilities.reasoning : undefined;
  const effort = isPlainObject(reasoning) ? reasoning.effort : undefined;
  if (!Array.isArray(effort)) return undefined;
  const published = new Set<string>();
  for (const value of effort) {
    if (typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value)) published.add(value);
  }
  if (published.size === 0) return undefined;
  const map: Record<string, string | null> = {};
  for (const level of THINKING_LEVELS) {
    // `off` stays absent (offered) rather than nulled: the user asked to keep
    // it as an explicit choice. The placeholder effort this would otherwise
    // put on the wire is stripped back to "no reasoning object" by the
    // plugin's onPayload guard (see zen-provider.ts), so offering it is safe.
    if (level === "off") continue;
    if (published.has(level)) map[level] = level;
    else if (!OPT_IN_THINKING_LEVELS.has(level)) map[level] = null;
  }
  return map;
}

/**
 * D6, three tiers: the channel the entry itself declares (`api` keys), then the
 * pi-ai builtin table when it knows the model, then the provider's own default.
 * The entry wins because it is the upstream's own statement of where the model
 * is served; the rest are inference.
 */
export function channelFor(record: CatalogRecord, knownApis?: ReadonlyMap<string, Api>): Api {
  const api = record.api;
  if (isPlainObject(api)) {
    if ("chat-completions" in api) return "openai-completions";
    if ("responses" in api) return "openai-responses";
  }
  const id = typeof record.id === "string" ? record.id : undefined;
  if (id !== undefined && knownApis !== undefined) {
    const known = knownApis.get(id);
    if (known !== undefined) return known;
  }
  return "openai-completions";
}

export interface DeriveOptions {
  /** pi-ai builtin `id -> api`, tier 2 of D6. */
  readonly knownApis?: ReadonlyMap<string, Api>;
  /** An already identity-mapped record supplying the fallback field values. */
  readonly template: Model<Api>;
}

export interface DerivedCatalog {
  /** Every free conversational model the list names, in id order. */
  readonly candidates: Model<Api>[];
}

/**
 * One list entry → one pi-ai model. Everything the plugin can learn about a
 * model's CAPABILITIES is taken from the entry rather than inherited:
 *
 *   - image input      ← `modalities.input` (pi-ai knows only text/image, so any
 *                        `image/*` type counts as image; audio/video/pdf are
 *                        dropped, not silently kept)
 *   - context window   ← `limit.context`
 *   - max output       ← `limit.output`
 *   - thinking levels  ← `capabilities.reasoning.effort`
 *
 * A field the list does not publish falls back to the template, and the
 * template is one fixed record — so `thinkingLevelMap` is set EXPLICITLY in
 * both branches. Inheriting another model's level list would offer levels this
 * model rejects, which the host reports as `UNSUPPORTED_REASONING_EFFORT`
 * rather than clamping.
 */
function buildModel(
  record: CatalogRecord,
  template: Model<Api>,
  knownApis?: ReadonlyMap<string, Api>,
): Model<Api> {
  const id = typeof record.id === "string" && record.id !== "" ? record.id : "";
  const api = channelFor(record, knownApis);
  const limit = isPlainObject(record.limit) ? record.limit : {};
  const capabilities = isPlainObject(record.capabilities) ? record.capabilities : {};
  const reasoning = isPlainObject(capabilities.reasoning) ? capabilities.reasoning : {};
  const modalities = isPlainObject(record.modalities) ? record.modalities : {};
  const declaredInput: ("text" | "image")[] = [];
  if (Array.isArray(modalities.input)) {
    const types = modalities.input.filter((entry): entry is string => typeof entry === "string");
    if (types.includes("text")) declaredInput.push("text");
    if (types.some((type) => type === "image" || type.startsWith("image/"))) declaredInput.push("image");
  }
  const levels = thinkingLevelMapFor(record);
  return {
    ...template,
    id,
    name: typeof record.name === "string" && record.name !== "" ? record.name : id,
    api,
    reasoning: typeof reasoning.supported === "boolean" ? reasoning.supported : template.reasoning,
    input: declaredInput.length > 0 ? declaredInput : template.input,
    // Free by construction here (isFree already proved it); stated explicitly
    // so a stray inherited tier cannot reintroduce a non-zero rate.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: finitePositive(limit.context) ?? template.contextWindow,
    maxTokens: finitePositive(limit.output) ?? template.maxTokens,
    thinkingLevelMap: (levels ?? undefined) as Model<Api>["thinkingLevelMap"],
    // `compat` is transport-specific. Carrying the template's completions
    // overrides onto a responses model would misconfigure it, so a channel
    // change drops them and lets pi-ai auto-detect from baseUrl.
    // A `reasoning_content` field additionally requires passback on every
    // assistant message in thinking mode with tools.
    compat: compatFor(record, template, api) as Model<Api>["compat"],
  };
}

/**
 * Whether the entry says its reasoning travels in a `reasoning_content` field
 * (`api["chat-completions"].compatibility.reasoning_field`) that the endpoint
 * requires on every assistant message in thinking mode when tools are present.
 */
function requiresReasoningContentPassback(record: CatalogRecord): boolean {
  const api = record.api;
  const completions = isPlainObject(api) ? api["chat-completions"] : undefined;
  const compatibility = isPlainObject(completions) ? completions.compatibility : undefined;
  return isPlainObject(compatibility) && compatibility.reasoning_field === "reasoning_content";
}

/**
 * The compat block for one derived model. Dropped entirely when the channel
 * changes, so a responses model never inherits completions overrides.
 */
function compatFor(
  record: CatalogRecord,
  template: Model<Api>,
  api: Api,
): Model<Api>["compat"] {
  if (api !== template.api) return undefined;
  if (!requiresReasoningContentPassback(record)) return template.compat;
  return { ...template.compat, requiresReasoningContentOnAssistantMessages: true };
}

/**
 * Alphabetical by id, with a plain comparison rather than `localeCompare`: the
 * ids are lowercase ASCII, and ICU collation orders `kimi-k2.5-free` and
 * `kimi-k2-5-free` differently depending on the host's locale — a list whose
 * order depends on the machine is not an order anyone can rely on.
 */
export function byId<T extends { readonly id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Pure: list entries → catalogue. Anything that is not a free chat entry is skipped. */
export function derive(entries: readonly CatalogRecord[], options: DeriveOptions): DerivedCatalog {
  const candidates: Model<Api>[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || entry.id === "" || seen.has(entry.id)) continue;
    if (!isFree(entry)) continue;
    seen.add(entry.id);
    candidates.push(buildModel(entry, options.template, options.knownApis));
  }
  // Sorted HERE, at the one place the list is born, so the snapshot, the
  // visible set and the picker all inherit the same order instead of each
  // deciding for itself.
  return { candidates: candidates.sort(byId) };
}

/**
 * The three facts the detail-page panel renders per row. `thinking` is the
 * strongest published thinking level (`"Max"`, `"XHigh"`, …) or `null` when
 * the model publishes no level list — the panel shows no thinking badge then,
 * rather than guessing. The raw level id travels here; display capitalization
 * is the panel's business.
 */
export interface ModelCapability {
  readonly id: string;
  readonly image: boolean;
  readonly thinking: string | null;
}

/** Strongest-first thinking levels; `off` is never a badge. */
const THINKING_LEVEL_RANK = ["max", "xhigh", "high", "medium", "low", "minimal"] as const;

/**
 * The badge level for one derived record: the strongest level whose map value
 * is a real (string) entry. A string-valued map entry IS a published level —
 * `thinkingLevelMapFor` only writes identity entries for published names and
 * `null` for unpublished ones — so this reads the same fact back without
 * re-parsing the list. No map, or no string entry, means no badge.
 */
export function topThinkingLevel(model: Model<Api>): string | null {
  const map = model.thinkingLevelMap;
  if (!map || typeof map !== "object") return null;
  for (const level of THINKING_LEVEL_RANK) {
    if (typeof (map as Record<string, unknown>)[level] === "string") return level;
  }
  return null;
}

/** Project one effective record to the panel's capability card. */
export function modelCapability(model: Model<Api>): ModelCapability {
  return {
    id: model.id,
    image: Array.isArray(model.input) && model.input.includes("image"),
    thinking: topThinkingLevel(model),
  };
}
