/** pi-ai's builtin Zen records, carrying the plugin's identity. */
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { BASE_URL, PROVIDER_ID, STATIC_ZEN_HEADERS } from "./zen-identity.js";

export const SUPPORTED_APIS = new Set(["openai-responses", "openai-completions"]);

/**
 * The pi-ai builtin free set with the Zen identity: the source of the catalogue's template, and
 * what a provider built without a catalogue offers.
 */
export function builtinFreeModels(): Model<Api>[] {
  return getBuiltinModels("opencode")
    .filter((m) => SUPPORTED_APIS.has(m.api) && Object.values(m.cost).every((cost) => cost === 0))
    .map((m) => ({
      ...m,
      provider: PROVIDER_ID,
      baseUrl: BASE_URL,
      // Paths that bypass the provider (compat `completeSimple`) read only auth and
      // `model.headers`, so the static identity has to be here too.
      headers: {
        ...m.headers,
        ...STATIC_ZEN_HEADERS,
      },
    }));
}

/**
 * The record every catalogue entry inherits its Zen identity from. Channel and capabilities
 * come from the list entry, so any builtin free record works; these are preferred, in order,
 * because pi-ai renames records between releases.
 */
const TEMPLATE_IDS = ["mimo-v2.6-flash-free", "mimo-v2.5-free"] as const;

export function catalogTemplate(): Model<Api> | undefined {
  const models = builtinFreeModels();
  for (const id of TEMPLATE_IDS) {
    const found = models.find((model) => model.id === id);
    if (found !== undefined) return found;
  }
  return models.find((model) => model.id.includes("-free"));
}

/** pi-ai's builtin `id -> api` table, used when a list entry declares no channel. */
export function builtinKnownApis(): Map<string, Api> {
  const known = new Map<string, Api>();
  for (const model of getBuiltinModels("opencode")) known.set(model.id, model.api);
  return known;
}
