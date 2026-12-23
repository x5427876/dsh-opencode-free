import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { BASE_URL, PROVIDER_ID, STATIC_ZEN_HEADERS } from "./zen-identity.js";

export const SUPPORTED_APIS = new Set(["openai-responses", "openai-completions"]);

/**
 * The pi-ai builtin free set, identity-mapped. Since the catalogue moved to
 * `catalog.ts` (Zen's own model list owns WHICH models are free), this is no
 * longer the source of truth and no longer a fallback list: it is the identity
 * `template` the derived records inherit from, and what a provider built
 * without a catalogue reports.
 */
export function builtinFreeModels(): Model<Api>[] {
  return getBuiltinModels("opencode")
    .filter((m) => SUPPORTED_APIS.has(m.api) && Object.values(m.cost).every((cost) => cost === 0))
    .map((m) => ({
      ...m,
      provider: PROVIDER_ID,
      baseUrl: BASE_URL,
      // Static gate headers so side-channels that bypass zenProvider().stream()
      // (e.g. direct compat `completeSimple`, which resolves auth +
      // model.headers but never calls our requestOptions wrapper) still look
      // like OpenCode. Dynamic per-request headers (x-opencode-session /
      // x-opencode-request / Authorization) are added in requestOptions() for
      // the main path; compat createClient merges model.headers then options
      // headers, so these survive both paths.
      headers: {
        ...m.headers,
        ...STATIC_ZEN_HEADERS,
      },
    }));
}

/**
 * The identity/field template `catalog.ts` clones onto every derived record.
 * It carries the Zen identity (provider/baseUrl/headers) so catalog.ts needs no
 * import from this module and no import cycle exists.
 *
 * The pin was `mimo-v2.5-free`, described as the most completely populated
 * builtin free record. pi-ai 0.87 renamed that record to
 * `mimo-v2.6-flash-free`, so from the 0.87 port onward the `find` matched
 * nothing and every caller fell through to its own fallback — on 2026-09-30
 * that was `builtinFreeModels()[0]`, i.e. `big-pickle`, a model Zen does not
 * serve at all. Nothing broke, and the reason is worth keeping in view: the
 * template only supplies IDENTITY, the channel comes from the list entry's
 * own declaration, and capability fields are read from that entry rather than
 * inherited. But a silently-unmatched pin is a trap for the next reader, so the
 * fallback lives here now — deterministic, and preferring a record the free
 * tier actually serves.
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

/**
 * pi-ai's builtin `id -> api` table: tier 1 of D6's channel inference, and the
 * only tier that knows a channel the published metadata cannot express.
 */
export function builtinKnownApis(): Map<string, Api> {
  const known = new Map<string, Api>();
  for (const model of getBuiltinModels("opencode")) known.set(model.id, model.api);
  return known;
}
