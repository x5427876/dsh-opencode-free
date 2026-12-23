/** Turns free list entries into pi-ai models. Pure. */
import type { Api, Model } from "@earendil-works/pi-ai";
import { type CatalogRecord, isFree, isPlainObject } from "./catalog-list.js";

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** pi-ai's level vocabulary, in the order it filters them. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * pi-ai offers `xhigh` and `max` only when the map names them, but offers the other levels
 * unless they map to `null`, so the unpublished ones have to be nulled out.
 */
const OPT_IN_THINKING_LEVELS = new Set<string>(["xhigh", "max"]);

/**
 * The published reasoning levels (`capabilities.reasoning.effort`) as pi-ai's
 * `thinkingLevelMap`. The level name is what goes on the wire, so the map only says which
 * levels exist. A published `none` has no pi-ai level and is ignored.
 *
 * `undefined` means no levels were published, so pi-ai uses its default set.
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
    // Offered, not nulled: `off` means "send no reasoning parameter", and compatRequestOptions
    // strips the placeholder effort pi-ai would send for it.
    if (level === "off") continue;
    if (published.has(level)) map[level] = level;
    else if (!OPT_IN_THINKING_LEVELS.has(level)) map[level] = null;
  }
  return map;
}

/**
 * The channel a model speaks: what the entry declares, then pi-ai's builtin table, then the
 * provider's default.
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
  /** pi-ai's builtin `id -> api`. */
  readonly knownApis?: ReadonlyMap<string, Api>;
  /** An already identity-mapped record supplying the fallback field values. */
  readonly template: Model<Api>;
}

export interface DerivedCatalog {
  /** Every free conversational model the list names, in id order. */
  readonly candidates: Model<Api>[];
}

/**
 * One list entry to one pi-ai model. Capabilities come from the entry, and a field it does not
 * publish falls back to the template. `thinkingLevelMap` never falls back: another model's
 * levels would offer ones this model rejects, which the host reports as an error.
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
    // Free by construction; explicit, so no inherited rate can return.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: finitePositive(limit.context) ?? template.contextWindow,
    maxTokens: finitePositive(limit.output) ?? template.maxTokens,
    thinkingLevelMap: (levels ?? undefined) as Model<Api>["thinkingLevelMap"],
    compat: compatFor(record, template, api) as Model<Api>["compat"],
  };
}

/** Whether the endpoint requires `reasoning_content` back on every assistant message. */
function requiresReasoningContentPassback(record: CatalogRecord): boolean {
  const api = record.api;
  const completions = isPlainObject(api) ? api["chat-completions"] : undefined;
  const compatibility = isPlainObject(completions) ? completions.compatibility : undefined;
  return isPlainObject(compatibility) && compatibility.reasoning_field === "reasoning_content";
}

/** `compat` is transport-specific: the template's overrides are dropped on another channel. */
function compatFor(
  record: CatalogRecord,
  template: Model<Api>,
  api: Api,
): Model<Api>["compat"] {
  if (api !== template.api) return undefined;
  if (!requiresReasoningContentPassback(record)) return template.compat;
  return { ...template.compat, requiresReasoningContentOnAssistantMessages: true };
}

/** Alphabetical by id. A plain comparison, because `localeCompare` depends on the host's locale. */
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
  return { candidates: candidates.sort(byId) };
}

/**
 * What the panel shows for one model. `thinking` is the id of its strongest published level, or
 * null when it publishes none.
 */
export interface ModelCapability {
  readonly id: string;
  readonly image: boolean;
  readonly thinking: string | null;
}

/** Strongest-first thinking levels; `off` is never a badge. */
const THINKING_LEVEL_RANK = ["max", "xhigh", "high", "medium", "low", "minimal"] as const;

/** The strongest level the record's map names, or null. */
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
