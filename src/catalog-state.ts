/** The catalogue's state, and how a cached or fetched list becomes the current one. */
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  CACHE_VERSION,
  type CatalogCacheRecord,
  type ProbeMap,
  type ProbeProgressResult,
  type ProbeVerdict,
  writeCacheAtomic,
} from "./catalog-cache.js";
import {
  type CatalogRecord,
  type FetchLike,
  type FetchListOptions,
  fetchOfficialList,
} from "./catalog-list.js";
import { derive } from "./catalog-models.js";

/**
 * Where the catalogue came from, as reported to the panel: `official` once a
 * list has been adopted (from the cache or the network), `none` before that.
 */
export type CatalogSource = "official" | "none";

/**
 * What one probe reports. Structurally `ProbeOutcome` of zen-probe.ts, declared here so the
 * catalogue does not depend on the transport.
 */
export interface ProbeResult {
  readonly kind: ProbeVerdict | "inconclusive";
  readonly reason?: string;
  /** The channel that answered, on an `ok` only. */
  readonly api?: Api;
  /** Machine-readable failure code; the panel localizes it rather than guessing. */
  readonly code?: string;
  /** HTTP status the transport saw; 0 means no response ever arrived. */
  readonly http?: number;
  /** Which anonymous-gate marker the refusal carried, so the panel can say which. */
  readonly marker?: string | null | undefined;
}

export interface CreateCatalogOptions {
  /** Identity + fallback field source; an already identity-mapped record. */
  readonly template: Model<Api>;
  readonly knownApis?: ReadonlyMap<string, Api>;
  readonly cachePath: string;
  readonly fetchImpl: FetchLike;
  /** Asks one model and classifies the answer. Absent, every probe entry point is a no-op. */
  readonly probe?: ((model: Model<Api>) => Promise<ProbeResult>) | undefined;
  /** Whether the user switched this model off. Read live, so a toggle applies to the next round. */
  readonly hidden?: ((id: string) => boolean) | undefined;
  readonly now?: () => number;
  readonly ttlMs?: number;
  /** Overrides Zen's list request (URL and headers); tests and tools only. */
  readonly request?: FetchListOptions["request"];
}

/**
 * Everything a catalogue owns. `probeRun` is replaced at the start of each round; the panel
 * polls a copy of it.
 */
export interface CatalogState {
  cache: CatalogCacheRecord | null;
  models: Model<Api>[];
  source: CatalogSource;
  updatedAt: number;
  /** Unreadable-cost chat entries in the last adopted answer; see {@link CatalogSnapshot}. */
  unclassified: number;
  inflight: Promise<void> | null;
  probes: ProbeMap;
  lastProbeAt: number;
  probeUntrusted: boolean;
  probeRun: {
    running: boolean;
    total: number;
    done: number;
    current: string | null;
    results: Record<string, ProbeProgressResult>;
    startedAt: number;
    targets: string[];
  };
  probeInflight: Promise<void> | null;
}

/** Everything a Catalogue needs from the outside world. */
export interface CatalogDeps {
  readonly path: string;
  readonly fetchImpl: FetchLike;
  readonly now: () => number;
  readonly request: CreateCatalogOptions["request"];
  readonly ttlMs: number;
  readonly probe: CreateCatalogOptions["probe"];
  readonly hidden: CreateCatalogOptions["hidden"];
  readonly template: Model<Api>;
  readonly knownApis: ReadonlyMap<string, Api> | undefined;
  /** Bounds how long a sync waits for the warm cache read to land. */
  readonly warmReadTimeoutMs: number;
  /** Resolves once the warm cache read has settled. */
  readonly warm: Promise<void>;
}

/** Empty until a list is adopted; there is no offline list to show instead. */
export function initialState(): CatalogState {
  return {
    cache: null,
    models: [],
    source: "none",
    updatedAt: 0,
    unclassified: 0,
    inflight: null,
    probes: {},
    lastProbeAt: 0,
    probeUntrusted: false,
    probeRun: { running: false, total: 0, done: 0, current: null, results: {}, targets: [], startedAt: 0 },
    probeInflight: null,
  };
}

/**
 * Route each model by the channel it last answered on. Applied both when a round records an
 * answer and when a list is installed, or the chat would fail on a model the probe called ok.
 */
export function applyMeasuredChannel(models: readonly Model<Api>[], probes: ProbeMap): void {
  for (const model of models) {
    const measured = probes[model.id]?.api;
    if (measured === undefined || measured === model.api) continue;
    (model as { api: Api }).api = measured;
  }
}

/**
 * The one list the picker and the panel share: the catalogue without the models a probe judged
 * dead. `models` keeps those, so a model that Zen drops and lists again returns with its
 * verdict.
 */
export function effectiveList(models: readonly Model<Api>[], probes: ProbeMap): Model<Api>[] {
  return models.filter((model) => probes[model.id]?.verdict !== "dead");
}

export function catalogueIsStale(updatedAt: number, now: () => number, ttl: number): boolean {
  // "Never fetched" is stale whatever the clock says.
  return updatedAt === 0 || now() - updatedAt > ttl;
}

/** Install a list as the catalogue: the one place `state.models` is written. */
function install(
  state: CatalogState,
  deps: CatalogDeps,
  entries: readonly CatalogRecord[],
  stamp: number,
  unclassified: number,
): void {
  state.models = derive(entries, { knownApis: deps.knownApis, template: deps.template }).candidates;
  state.source = "official";
  state.updatedAt = stamp;
  state.unclassified = unclassified;
  applyMeasuredChannel(state.models, state.probes);
}

// Restore the catalogue and verdicts from a cache record.
export function adopt(
  state: CatalogState,
  deps: CatalogDeps,
  record: CatalogCacheRecord,
  restoreRound = false,
): void {
  if (Object.keys(record.probes).length > 0) state.probes = { ...record.probes };
  // `fetchedAt` 0 means verdicts without a list: take those and keep "no list yet". A fetched
  // list that is empty is a real answer and is installed.
  if (record.fetchedAt > 0) install(state, deps, record.models, record.fetchedAt, 0);
  else applyMeasuredChannel(state.models, state.probes);
  if (record.lastProbeAt > state.lastProbeAt) state.lastProbeAt = record.lastProbeAt;
  // A finished round's report, so a restart does not show an empty progress area.
  const restored = record.lastRound;
  if (restoreRound && restored !== undefined && restored.total > 0) {
    state.probeRun = {
      running: false,
      total: restored.total,
      done: restored.done,
      current: null,
      results: { ...restored.results },
      targets: Array.isArray(restored.targets) ? restored.targets.slice() : [],
      startedAt: record.lastProbeAt,
    };
  }
}

async function sync(state: CatalogState, deps: CatalogDeps): Promise<void> {
  const { path, fetchImpl, request, warmReadTimeoutMs } = deps;
  // Never fetch before the warm read settles: the answer below is adopted over
  // whatever the warm start installed, so letting the two interleave either
  // resurrects a removed model or drops the persisted probe history.
  await Promise.race([
    deps.warm,
    new Promise<void>((resolve) => setTimeout(resolve, warmReadTimeoutMs).unref?.()),
  ]);
  const result = await fetchOfficialList({ fetchImpl, request });
  if (result.kind === "failed") return; // failure preserves the current catalogue
  const stamp = deps.now();
  // A sync rewrites the whole record, so the last round's report is carried over.
  const previousRound = state.cache?.lastRound;
  state.cache = {
    version: CACHE_VERSION,
    fetchedAt: stamp,
    models: result.list.free,
    probes: state.probes,
    lastProbeAt: state.lastProbeAt,
    lastRound: previousRound,
  };
  install(state, deps, result.list.free, stamp, result.list.unclassified);
  await writeCacheAtomic(path, {
    fetchedAt: stamp,
    models: result.list.free,
    probes: state.probes,
    lastProbeAt: state.lastProbeAt,
    lastRound: previousRound,
  });
}

export function runSingle(state: CatalogState, deps: CatalogDeps): Promise<void> {
  if (state.inflight !== null) return state.inflight;
  state.inflight = sync(state, deps).finally(() => {
    state.inflight = null;
  });
  return state.inflight;
}
