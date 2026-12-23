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
 * What the transport layer reports for one probe. Structurally compatible with
 * `zen-provider`'s `ProbeOutcome`; declared here so this module keeps no
 * dependency on the transport and no import cycle is introduced. A prober may
 * also reject, which is treated as "no conclusion" (D5).
 */
export interface ProbeResult {
  readonly kind: ProbeVerdict | "inconclusive";
  readonly reason?: string;
  /**
   * The channel that answered, on an `ok` only. The catalogue stores it and
   * routes the model by it, so a probe that succeeded on the second channel is
   * not followed by a chat that fails on the first.
   */
  readonly api?: Api;
  /** Machine-readable failure code; the panel localizes it rather than guessing. */
  readonly code?: string;
  /** HTTP status the transport saw; 0 means no response ever arrived. */
  readonly http?: number;
  /**
   * Which anonymous-gate marker the upstream body carried, when it carried
   * one. `code: "anon-gated"` deliberately folds three conditions together
   * because none of them is a verdict about the model — but they need three
   * different fixes, and the body is the only place that fact ever exists.
   * Carried into the round record so the panel can say which.
   */
  readonly marker?: string | null | undefined;
}

export interface CreateCatalogOptions {
  /** Identity + fallback field source; an already identity-mapped record. */
  readonly template: Model<Api>;
  readonly knownApis?: ReadonlyMap<string, Api>;
  readonly cachePath: string;
  readonly fetchImpl: FetchLike;
  /**
   * Sends one minimal request per model and classifies the answer. Injected so
   * this module keeps no transport dependency; when absent, probing is simply
   * unavailable and every probe entry point is a no-op.
   */
  readonly probe?: ((model: Model<Api>) => Promise<ProbeResult>) | undefined;
  /**
   * Is this model switched OFF in the picker? A round asks only about the
   * models the user has on: a probe costs a request from a bucket shared by
   * everything behind this egress, so spending one on a model that is hidden
   * is an answer nobody will read, taken at the expense of the ones that will
   * be. Read live, so a toggle mid-round is honoured on the next round.
   */
  readonly hidden?: ((id: string) => boolean) | undefined;
  readonly now?: () => number;
  readonly ttlMs?: number;
  /** Overrides Zen's list request (URL and headers); tests and tools only. */
  readonly request?: FetchListOptions["request"];
}

/**
 * Everything a Catalogue owns, in one place.
 *
 * These were fourteen separate `let` bindings captured by the factory closure,
 * which made the round scheduler reachable only by building a whole Catalogue,
 * driving a round and reading the result. One owner object is what lets the
 * scheduler take (state, deps) instead of capturing a dozen variables.
 *
 * `probeRun` stays a mutable object replaced wholesale at the start of every
 * round: the panel polls a copy while the round mutates the original, and no
 * verdict logic ever reads it.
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

/** Empty until a list is adopted: there is no offline floor to show instead. */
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
 * Point a model at the channel it was last MEASURED on.
 *
 * The single place that claim is applied. Two callers, one rule: the round when
 * it records the answer, and the warm read when it adopts a cache that already
 * holds one — which is the half that makes it survive a restart. Without both,
 * the probe knows and nothing else does.
 */
export function applyMeasuredChannel(models: readonly Model<Api>[], probes: ProbeMap): void {
  for (const model of models) {
    const measured = probes[model.id]?.api;
    if (measured === undefined || measured === model.api) continue;
    (model as { api: Api }).api = measured;
  }
}

/**
 * The one list the picker and the panel share: the catalogue minus everything
 * a probe judged dead. A dead model is dropped from here and named nowhere —
 * the user asked for it to simply not be in the list, so there is deliberately
 * no companion "unavailable" list to restore or to go stale.
 *
 * `models` itself still carries dead entries, and that is load-bearing rather
 * than untidy: the verdict lives in `probes`, keyed by id, and a model the list
 * drops and later names again must come back with its verdict instead of as a
 * fresh candidate to be re-probed to the same answer.
 */
export function effectiveList(models: readonly Model<Api>[], probes: ProbeMap): Model<Api>[] {
  // Order comes from where the catalogue is born (derive); this only filters,
  // so it cannot drift from it.
  return models.filter((model) => probes[model.id]?.verdict !== "dead");
}

export function catalogueIsStale(updatedAt: number, now: () => number, ttl: number): boolean {
  // "Never fetched" is stale by definition, not by arithmetic. Testing it as an
  // inequality would let a small or injected clock read 0 as fresh, which is
  // exactly the case where a real question is still outstanding.
  return updatedAt === 0 || now() - updatedAt > ttl;
}

/**
 * Install a list as the catalogue. The one place `state.models` is written, so
 * the warm start and a fetch cannot disagree about what adopting means.
 *
 * A channel a previous process MEASURED is re-applied: without it a refresh
 * would silently revert every model to its declared channel and the very
 * failure the probe ruled out would come back.
 */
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

// Warm start: a valid state.cache restores the catalogue without any network.
export function adopt(
  state: CatalogState,
  deps: CatalogDeps,
  record: CatalogCacheRecord,
  // Restoring the finished-round report belongs to STARTUP. It is what makes a
  // restarted host show the last outcome instead of an empty progress area —
  // but it is a snapshot of a round that already ended, and an ordinary sync
  // re-adopting it mid-round replaced a live `probeRun` (running:true) with
  // the previous one (running:false, done:2). The round then carried on
  // incrementing `done` on that swapped-in object, so the panel reported 4/2 and
  // the wrong tally was persisted. A refresh updates the
  // catalogue and the verdicts; it has nothing to say about a round in flight.
  restoreRound = false,
): void {
  if (Object.keys(record.probes).length > 0) state.probes = { ...record.probes };
  // A record that never held a fetched list (`fetchedAt` 0: verdicts only, or a
  // version 1 file) is NOT a catalogue. Adopting it would empty the picker for
  // the sake of verdicts; keep "no list yet" and take only the probe state. A
  // fetched list that really is empty is a catalogue and is adopted.
  if (record.fetchedAt > 0) install(state, deps, record.models, record.fetchedAt, 0);
  else applyMeasuredChannel(state.models, state.probes);
  if (record.lastProbeAt > state.lastProbeAt) state.lastProbeAt = record.lastProbeAt;
  // The report of a round that already finished, so a restart shows the
  // outcome instead of an empty progress area. `running` stays false: this is
  // a completed round, not one to follow.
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
  // Verdicts for models the list no longer names are KEPT: a model Zen drops
  // and later names again comes back with its verdict (see effectiveList).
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
  // Carry `lastRound` across the rebuild: a sync is not a probe round and has
  // nothing new to report, but its write replaces the whole record — so
  // omitting the field deletes the last round's report from disk.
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
