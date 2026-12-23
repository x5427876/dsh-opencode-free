/** The probe round: which models to ask, and what each answer changes. */
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type CatalogCacheRecord,
  type ProbeMap,
  type ProbeProgressResult,
  isMeasuredChannel,
  writeCacheAtomic,
} from "./catalog-cache.js";
import {
  type CatalogDeps,
  type CatalogState,
  type ProbeResult,
  applyMeasuredChannel,
  runSingle,
} from "./catalog-state.js";

/**
 * Whether a round already ran this local calendar day. Not a rolling 24 hours: rounds at 23:50
 * and 00:10 both run.
 */
export function probedToday(lastProbeAt: number, now: () => number): boolean {
  if (lastProbeAt <= 0) return false;
  const previous = new Date(lastProbeAt);
  const today = new Date(now());
  return (
    previous.getFullYear() === today.getFullYear() &&
    previous.getMonth() === today.getMonth() &&
    previous.getDate() === today.getDate()
  );
}

/**
 * How one probe outcome becomes the row the panel paints. A failure always has a `code`, and
 * `removed` is true only when this round took the model out, so `priorVerdict` must be read
 * before the new verdict is written.
 */
export function probeRowFor(
  outcome:
    | {
        readonly kind?: string;
        readonly code?: string;
        readonly http?: number;
        readonly marker?: string | null;
      }
    | null
    | undefined,
  elapsed: number,
  priorVerdict: string | undefined,
): ProbeProgressResult {
  if (outcome !== undefined && outcome !== null && outcome.kind === "ok") {
    return { status: "ok", ms: elapsed };
  }
  const code =
    typeof outcome?.code === "string" && outcome.code !== ""
      ? outcome.code
      : outcome?.kind === "dead"
        ? "dead"
        : "unknown";
  return {
    status: "failed",
    ms: elapsed,
    code,
    http: typeof outcome?.http === "number" && isFinite(outcome.http) ? outcome.http : 0,
    ...(code === "dead" ? { removed: priorVerdict !== "dead" } : {}),
    ...(typeof outcome?.marker === "string" && outcome.marker !== "" ? { marker: outcome.marker } : {}),
  };
}

/**
 * A dead verdict is final only when every channel was asked; a final one is not probed again,
 * since the answer would only spend quota.
 */
function isSettled(id: string, probes: ProbeMap): boolean {
  const record = probes[id];
  if (record === undefined || record.verdict !== "dead") return false;
  return record.swept === true;
}

/**
 * What one round asks: the models the user has switched on that have no final verdict. Each
 * probe spends a quota shared by everyone behind the same IP.
 */
export function planRound(
  models: readonly Model<Api>[],
  probes: ProbeMap,
  hidden: ((id: string) => boolean) | undefined,
): Model<Api>[] {
  const isShown = (id: string): boolean => hidden?.(id) !== true;
  return models.filter((model) => isShown(model.id) && !isSettled(model.id, probes));
}

/**
 * One sequential round. Never concurrent: it would exhaust the shared quota faster. Only a
 * conclusive verdict is recorded, so a gated IP cannot empty the picker.
 *
 * A final `dead` is undone by deleting the cache file.
 */
export async function runProbeRound(state: CatalogState, deps: CatalogDeps): Promise<void> {
  const { path, hidden, probe } = deps;
  // A round reads `state.probes` twice — to decide what is already settled, and
  // to answer `priorVerdict`, which is the only thing that lets it tell a fresh
  // removal from a re-confirmed old one — and `state.models` to decide what to
  // ask. All of it arrives with the warm cache read, which is fire-and-forget.
  //
  // A round that started before that read landed therefore computed every prior
  // verdict as "unknown": it re-asked models it already knew the answer for, and
  // reported old deaths as removals that had just happened. `sync()` already
  // waits on this same promise for this same reason; a round has to as well.
  await Promise.race([
    deps.warm,
    new Promise<void>((resolve) => setTimeout(resolve, deps.warmReadTimeoutMs).unref?.()),
  ]);
  const stamp = deps.now();
  // Refresh the list first: it costs no quota, and a withdrawn model is then never asked. A
  // withdrawal is not recorded as `dead`, so a model that returns simply reappears.
  await runSingle(state, deps);
  // A `dead` verdict is final ONLY once it has been earned by asking every
  // channel. A verdict without that marker predates the sweep, so it gets one
  // re-check: those are precisely the verdicts that may have been a wrong
  // channel refused rather than a model that is gone — and a permanent verdict
  // on a wrong channel is how a working model goes missing for good.
  // The round's scope, decided by one pure function.
  const targets = planRound(state.models, state.probes, hidden);
  // The panel polls this while the round runs.
  state.probeRun = {
    running: true,
    // Lets the panel tell a queued model from a skipped one.
    targets: targets.map((model) => model.id),
    total: targets.length,
    done: 0,
    current: null,
    results: {},
    startedAt: stamp,
  };
  let untrusted = false;
  try {
    for (const model of targets) {
      state.probeRun.current = model.id;
      const started = deps.now();
      let outcome: ProbeResult;
      try {
        outcome = await probe!(model);
      } catch {
        untrusted = true;
        state.probeRun.results[model.id] = {
          status: "failed",
          ms: Math.max(0, deps.now() - started),
          code: "error",
          http: 0,
        };
        state.probeRun.done += 1;
        continue;
      }
      const elapsed = Math.max(0, deps.now() - started);
      state.probeRun.results[model.id] = probeRowFor(outcome, elapsed, state.probes[model.id]?.verdict);
      state.probeRun.done += 1;
      if (outcome === undefined || outcome === null || outcome.kind === "inconclusive") {
        untrusted = true;
        continue;
      }
      if (outcome.kind !== "ok" && outcome.kind !== "dead") {
        untrusted = true;
        continue;
      }
      state.probes[model.id] = {
        verdict: outcome.kind,
        at: stamp,
        ...(typeof outcome.reason === "string" && outcome.reason !== "" ? { reason: outcome.reason } : {}),
        ...(outcome.kind === "ok" && isMeasuredChannel(outcome.api) ? { api: outcome.api } : {}),
        // The prober concludes `dead` only after asking every channel.
        ...(outcome.kind === "dead" ? { swept: true } : {}),
      };
      // Applied at once: a row shown as working must already be routed that way.
      if (outcome.kind === "ok") applyMeasuredChannel(state.models, state.probes);
    }
  } finally {
    state.probeRun.running = false;
    state.probeRun.current = null;
  }
  // Written even when nothing concluded, or a fully gated day would re-probe on every read.
  state.lastProbeAt = stamp;
  state.probeUntrusted = untrusted;
  // One write per round, so a half-finished one is never read back as complete. Without a list
  // `fetchedAt` stays 0, which `adopt` reads as "no list yet".
  const report: NonNullable<CatalogCacheRecord["lastRound"]> = {
    total: state.probeRun.total,
    done: state.probeRun.done,
    results: state.probeRun.results,
    targets: state.probeRun.targets,
  };
  await writeCacheAtomic(path, {
    fetchedAt: state.cache?.fetchedAt ?? 0,
    models: state.cache?.models ?? [],
    probes: state.probes,
    lastProbeAt: state.lastProbeAt,
    lastRound: report,
  });
  // Syncs carry `state.cache.lastRound` forward, so the in-memory record needs it too.
  if (state.cache !== null) state.cache = { ...state.cache, lastRound: report };
}

export function runProbeSingle(state: CatalogState, deps: CatalogDeps): Promise<void> {
  if (state.probeInflight !== null) return state.probeInflight;
  state.probeInflight = runProbeRound(state, deps).finally(() => {
    state.probeInflight = null;
  });
  return state.probeInflight;
}
