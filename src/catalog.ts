/**
 * The catalogue the provider, the picker and the panel share. Refreshed by reads, not by a
 * timer. A listed model still has to answer the probe; see catalog-round.ts.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { type ProbeProgressResult, readCacheSync } from "./catalog-cache.js";
import { type ModelCapability, modelCapability } from "./catalog-models.js";
import { probedToday, runProbeSingle } from "./catalog-round.js";
import {
  type CatalogDeps,
  type CatalogSource,
  type CreateCatalogOptions,
  adopt,
  catalogueIsStale,
  effectiveList,
  initialState,
  runSingle,
} from "./catalog-state.js";

/**
 * How old the list may get before a read refreshes it. The GET spends no inference quota but
 * has no ETag, so each refresh downloads it in full (~95KB).
 */
export const CATALOG_TTL_MS = 30 * 60_000;

/**
 * Floor between two manual probe rounds: the route has no rate limit, and each round sends one
 * request per model against a quota shared by everyone behind the same IP.
 */
export const FORCED_PROBE_MIN_INTERVAL_MS = 5 * 60_000;

export interface CatalogSnapshot {
  /** Every free model the list names, dead ones included (what a round probes). */
  readonly models: Model<Api>[];
  /** What the picker offers. A model judged `dead` is absent and named nowhere else. */
  readonly visible: readonly string[];
  /** One card per `visible` id, in the same order. */
  readonly capabilities: readonly ModelCapability[];
  readonly source: CatalogSource;
  readonly updatedAt: number;
  /**
   * Conversational entries in the last answer whose cost could not be read.
   * Excluded from the list, never assumed free; a non-zero count means the
   * list's shape may have changed.
   */
  readonly unclassified: number;
  readonly refreshing: boolean;
  /** When the last probe round ran; 0 means never. */
  readonly probedAt?: number;
  /** The last round reached no conclusion (gated, quota, bad key, network). */
  readonly probeInconclusive?: boolean;
}

/**
 * What the panel polls during a round and reads after it. `results` holds the finished models
 * and `current` the one in flight.
 */
export interface ProbeProgress {
  readonly running: boolean;
  readonly total: number;
  readonly done: number;
  readonly current: string | null;
  readonly results: Readonly<Record<string, ProbeProgressResult>>;
  /** The round's whole scope. A model outside it is hidden or already settled, not waiting. */
  readonly targets: readonly string[];
  /** When the current (or last) round started; 0 means no round has ever run. */
  readonly startedAt: number;
}
export interface Catalog {
  current(): CatalogSnapshot;
  /** Listed, not-dead models — the single list the picker and the panel share. */
  effectiveModels(): Model<Api>[];
  /** Fire-and-forget revalidation; shared by concurrent callers. */
  ensureFresh(): Promise<void>;
  /** Ignores the TTL and waits for the sync to settle. */
  forceRefresh(): Promise<void>;
  /** One ordered probe round; at most one per local day. */
  runProbes(): Promise<void>;
  /** Ignores the daily gate; used by the panel button. */
  forceProbes(): Promise<void>;
  /** The progress of the current or last round. Never a verdict. */
  probeProgress(): ProbeProgress;
}

function effectiveVisible(list: readonly Model<Api>[]): string[] {
  return list.map((model) => model.id);
}

export function createCatalog(options: CreateCatalogOptions): Catalog {
  const {
    template,
    knownApis,
    cachePath: path,
    fetchImpl,
    ttlMs = CATALOG_TTL_MS,
  } = options;
  const now = options.now ?? Date.now;
  const probe = options.probe;
  const hidden = options.hidden;

  const state = initialState();

  /**
   * Resolves once the warm state.cache read has settled.
   *
   * The warm start is deliberately fire-and-forget — a container must answer
   * synchronously — but that left it free to land AFTER a sync and replace the
   * fresher section with the older cached one, holding a removed model in the
   * picker for a whole TTL. `sync(state, deps)` therefore waits for this before fetching.
   * The wait is one local `readFile` of the state.cache (megabytes, not a download)
   * and is bounded, so a wedged filesystem delays a sync rather than hanging
   * it forever.
   */
  const WARM_READ_TIMEOUT_MS = 2_000;
  let settleWarm: () => void = () => undefined;
  const warm = new Promise<void>((resolve) => {
    settleWarm = resolve;
  });

  const stale = (): boolean => catalogueIsStale(state.updatedAt, now, ttlMs);

  const deps: CatalogDeps = {
    path,
    fetchImpl,
    now,
    request: options.request,
    ttlMs,
    probe,
    hidden,
    template,
    knownApis,
    warmReadTimeoutMs: WARM_READ_TIMEOUT_MS,
    warm,
  };

  // Read once, synchronously: see `readCache`.
  const found = readCacheSync(path);
  if (found !== null) {
    state.cache = found;
    // Adopted whatever its age: the first read refreshes a stale list in the background.
    adopt(state, deps, found, true);
  }
  settleWarm();

  return {
    current(): CatalogSnapshot {
      const effective = effectiveList(state.models, state.probes);
      return {
        models: state.models.slice(),
        visible: effective.map((model) => model.id),
        capabilities: effective.map(modelCapability),
        source: state.source,
        updatedAt: state.updatedAt,
        unclassified: state.unclassified,
        refreshing: state.inflight !== null,
        probedAt: state.lastProbeAt,
        probeInconclusive: state.probeUntrusted,
      };
    },
    effectiveModels(): Model<Api>[] {
      return effectiveList(state.models, state.probes);
    },
    async ensureFresh(): Promise<void> {
      // Joins a refresh already under way.
      const refresh = state.inflight ?? (stale() ? runSingle(state, deps) : null);
      if (refresh !== null) await refresh;
    },
    async forceRefresh(): Promise<void> {
      return runSingle(state, deps);
    },
    async runProbes(): Promise<void> {
      if (probe === undefined) return;
      if (state.probeInflight !== null) return state.probeInflight;
      if (probedToday(state.lastProbeAt, now)) return;
      return runProbeSingle(state, deps);
    },
    async forceProbes(): Promise<void> {
      if (probe === undefined) return;
      if (now() - state.lastProbeAt < FORCED_PROBE_MIN_INTERVAL_MS) return;
      return runProbeSingle(state, deps);
    },
    probeProgress(): ProbeProgress {
      // A copy: the round mutates `state.probeRun` while the panel reads this.
      return {
        running: state.probeRun.running,
        total: state.probeRun.total,
        done: state.probeRun.done,
        current: state.probeRun.current,
        results: { ...state.probeRun.results },
        targets: state.probeRun.targets.slice(),
        startedAt: state.probeRun.startedAt,
      };
    },
  };
}
