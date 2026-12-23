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
 * Lazy revalidation window for the whole list. The GET spends no inference
 * quota, so thirty minutes keeps a withdrawn or newly free model's lag small;
 * the answer has no ETag and is re-downloaded in full (~95KB), which is why the
 * window is not shorter. Not driven by a timer: a read past the window starts
 * the refresh.
 */
export const CATALOG_TTL_MS = 30 * 60_000;

/**
 * Floor between two MANUAL probe rounds. The automatic round is bounded by
 * `probedToday(lastProbeAt, now)` (one per local calendar day), but `forceProbes()` is reachable
 * from the POST route, which has no server-side rate limit, and each round is up
 * to 34 real inference requests against a bucket shared per egress IP. Five
 * minutes is far below anything a user would notice and far above a double click
 *.
 */
export const FORCED_PROBE_MIN_INTERVAL_MS = 5 * 60_000;

export interface CatalogSnapshot {
  /** Every free model the list names, dead ones included (what a round probes). */
  readonly models: Model<Api>[];
  /**
   * Post-probe ids: exactly what the picker offers. A model a probe judged
   * `dead` is simply absent — there is no companion list naming it.
   */
  readonly visible: readonly string[];
  /**
   * One capability card per `visible` id, same order: what the detail-page
   * panel renders next to each row. Names and booleans only, never the full
   * records (which carry request-shaping internals the browser has no use for).
   */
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
 * What the panel polls while a round is running — and reads again after it
 * ends, so the last round's outcome is still on screen instead of vanishing.
 * `results` holds one entry per FINISHED model; the in-flight one is `current`;
 * everything else is waiting. `ms` is the wall time that model's probe took,
 * for the "✓ 142ms" badge.
 *
 * A failure carries `code` (a {@link ProbeFailureCode} the card localizes) and
 * `http` (0 when no status ever arrived). A red badge that only says "failed"
 * is the thing this type exists to prevent.
 */
export interface ProbeProgress {
  readonly running: boolean;
  readonly total: number;
  readonly done: number;
  readonly current: string | null;
  readonly results: Readonly<Record<string, ProbeProgressResult>>;
  /**
   * The ids this round accounts for — its whole scope, asked or not-yet-asked.
   *
   * A round now only asks about the models the user has switched ON, so "no
   * result yet" means two different things: queued, or not in this round at
   * all. The panel cannot tell them apart from `results` alone, and calling a
   * skipped model "waiting" is a claim about a round that will never reach it.
   */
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
  /** One ordered probe round; at most one per local day (D2). */
  runProbes(): Promise<void>;
  /** Ignores the daily gate; used by the panel button (D8). */
  forceProbes(): Promise<void>;
  /**
   * The live progress of the current (or last) probe round, for the panel's
   * progress pill and per-row badges. In-memory only — it is a transient fuel
   * gauge, not a verdict, so it is never persisted and never narrows anything.
   */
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

  // A one-liner over the pure rule above, so the call site reads as a question
  // ("is the catalogue stale?") rather than as an expression.
  const stale = (): boolean => catalogueIsStale(state.updatedAt, now, ttlMs);

  // The outside world, named once so the lifted functions can take it.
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

  // Read synchronously, once: see `readCacheSync`. `settleWarm` still runs so
  // the waits in `sync` and the probe round resolve at once.
  const found = readCacheSync(path);
  if (found !== null) {
    state.cache = found;
    // Adopted whatever its age: a stale state.cache is still a far better answer
    // than an empty picker, and `ensureFresh` revalidates on the first read
    // in the background rather than making the user wait for the network.
    adopt(state, deps, found, true);
  }
  settleWarm();

  /**
   * D2/D6b: one ordered round over the state.models that are still unjudged.
   *
   * Sequential `for…await` on purpose (no concurrency, no batching): the round
   * spends a shared anonymous-quota bucket, and firing 30+ requests at once
   * would both exhaust it faster and hammer upstream.
   *
   * A model already judged `dead` is NOT re-probed. The verdict is final by
   * design: re-asking a model the route has already refused spends quota to
   * re-learn a settled fact, and on this provider that is the difference
   * between ~34 requests a day and ~10. A Zen key does not change this — it
   * raises the quota, not the model list, so a refused model is refused with a
   * key too. Recovery is manual and is for upstream changes (a model coming
   * back, a channel being fixed): delete
   * `$DSH_HOME/dsh-opencode-free/catalog.json` and the next start re-derives
   * and re-state.probes the whole catalogue.
   *
   * Only conclusive verdicts are recorded. An `inconclusive` — or a prober that
   * rejects — leaves the model exactly as it was (D5): one gated IP must never
   * empty the picker.
   */

  return {
    current(): CatalogSnapshot {
      // One pass over the single effective list feeds both `visible` and
      // `capabilities`, so the ids and the cards can never disagree.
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
      // Single-flight: a read that lands mid-refresh joins it instead of
      // starting a second GET.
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
      // A manual round still costs one request per model from a bucket shared
      // per egress IP, and the POST route has no rate limit of its own — so
      // repeated clicks spent the whole office's quota. A short floor keeps the
      // button honest without making it useless: the user asked for a fresh
      // answer, not a second one five seconds later.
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
