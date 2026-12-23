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
 * D2: at most one round per LOCAL calendar day — the plan's rule, compared
 * against the previous round's local day via the injected `now` so a test can
 * place both ends exactly.
 *
 * Calendar day, not a rolling 24h window: the bound is on how much of the
 * shared anonymous bucket one day's sweep may spend, and "same day" is what a
 * user reading the panel would expect. The known edge is a round at 23:50
 * followed by one at 00:10 — different days, so both run. That is deliberate,
 * not an oversight; `forceProbes` bypasses this gate entirely, so a manual
 * click is never blocked either way.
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
 * How one probe outcome becomes the row the panel paints.
 *
 * This used to live inline in the round loop, where the interesting rule was
 * invisible between the transport plumbing: the card cannot say "failed" without
 * a `code`, and it must not call a re-confirmed death a removal. Both are
 * load-bearing — a row with no reason is the bug this field exists to prevent,
 * and reporting an old verdict as a fresh removal dates a change to this round
 * that happened in an earlier one.
 *
 * `priorVerdict` is read BEFORE the round writes the new one, which is the only
 * reason the `removed` flag can be answered at all.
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
  // A prober that predates the coded outcome still gets a reason: the verdict
  // itself is the coarse fallback, never a silent failure.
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
    // Which gate marker the body carried, so the refusal names itself instead of
    // arriving as one anonymous "未测到".
    ...(typeof outcome?.marker === "string" && outcome.marker !== "" ? { marker: outcome.marker } : {}),
  };
}

/**
 * A dead verdict is final ONLY once it has been earned by asking every channel.
 * A verdict without that marker predates the sweep, so it gets one re-check:
 * those are precisely the verdicts that may have been a wrong channel refused
 * rather than a model that is gone — and a permanent verdict on a wrong channel
 * is how a working model goes missing for good.
 */
function isSettled(id: string, probes: ProbeMap): boolean {
  const record = probes[id];
  if (record === undefined || record.verdict !== "dead") return false;
  return record.swept === true;
}

/**
 * What one round will ask: the models the user has switched ON that no earned
 * verdict has settled — a probe costs a request from a bucket shared by
 * everything behind this egress, so asking about a hidden model is an answer
 * nobody will read. A model the list no longer names is not in `models` at all,
 * so it is out of scope without being asked.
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
 * Exported for tests, and for that is the whole point of the extraction: a round
 * can now be driven with two plain objects, with no factory, no temp directory
 * and no network. Everything else in this file moved for the same reason.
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
  // Ask the list again first. One GET spends no inference quota, so a model the
  // list has withdrawn since the last sync costs nothing: it leaves the
  // catalogue here and is never asked. A failed GET leaves the held list in
  // place, and the round probes that.
  //
  // It is deliberately NOT recorded as a `dead` verdict. `dead` is permanent
  // and learned by asking the model; membership is recomputed from the list on
  // every sync, so a model Zen puts back simply reappears.
  await runSingle(state, deps);
  // A `dead` verdict is final ONLY once it has been earned by asking every
  // channel. A verdict without that marker predates the sweep, so it gets one
  // re-check: those are precisely the verdicts that may have been a wrong
  // channel refused rather than a model that is gone — and a permanent verdict
  // on a wrong channel is how a working model goes missing for good.
  // The round's scope, decided by one pure function.
  const targets = planRound(state.models, state.probes, hidden);
  // The panel polls this while the round runs: a progress pill ("4/10") and
  // one badge per row (ok with latency / failed / probing / waiting). It is
  // replaced wholesale at the start of every round and frozen when the round
  // ends, so a late poll never shows a previous round's leftovers as live.
  state.probeRun = {
    running: true,
    // The round's whole scope, so the panel can tell "queued" from "skipped".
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
      // The row badge reports whether the model ANSWERED, not what the
      // verdict was: `dead` removes the model from the list, but from this
      // round's point of view it is still "did not answer usably". Only
      // `ok` earns the green badge; everything else is red — and red carries
      // WHY, because a red badge with no reason is not a report.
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
        // Only an answer names a channel. A refusal is evidence that the
        // channel did not work, not evidence that another one would.
        ...(outcome.kind === "ok" && isMeasuredChannel(outcome.api) ? { api: outcome.api } : {}),
        // Reaching here means the prober exhausted every channel before
        // concluding, so this `dead` is earned and can be final.
        ...(outcome.kind === "dead" ? { swept: true } : {}),
      };
      // Applied HERE, not when the round ends. A row is painted the moment its
      // verdict lands, so a model shown as working must already be routed the
      // way it worked — waiting for the last model to finish left a visibly
      // successful model still going down the channel the probe had just ruled
      // out. The cache write stays once per round.
      if (outcome.kind === "ok") applyMeasuredChannel(state.models, state.probes);
    }
  } finally {
    state.probeRun.running = false;
    state.probeRun.current = null;
  }
  // The round marker is written even when nothing concluded: it is the only
  // thing that stops a fully-gated day from re-probing on every single read.
  state.lastProbeAt = stamp;
  state.probeUntrusted = untrusted;
  // One atomic write per round, never per model: a half-finished round must
  // not be read back as a complete set of verdicts.
  //
  // Written even when `state.cache` is null — i.e. a first boot whose list
  // fetch failed. With no list there is nothing to probe, so this records only
  // the round marker; `fetchedAt` stays 0, which `adopt` reads as "no list
  // yet", leaving the picker empty while any verdicts survive.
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
    // The report, so the panel's progress area survives a restart.
    lastRound: report,
  });
  // Mirror the write back into the in-memory record. Every sync path carries
  // `state.cache.lastRound` forward rather than re-deriving it, so a round that
  // writes the report to disk without recording it here leaves the NEXT sync
  // carrying `undefined` — which deleted the very report it had just written.
  // Two writers of one field, only one of which updated the state.source of truth:
  // reproduced 2026-09-30 (fixing the sync branch alone was not enough).
  if (state.cache !== null) state.cache = { ...state.cache, lastRound: report };
}

export function runProbeSingle(state: CatalogState, deps: CatalogDeps): Promise<void> {
  if (state.probeInflight !== null) return state.probeInflight;
  state.probeInflight = runProbeRound(state, deps).finally(() => {
    state.probeInflight = null;
  });
  return state.probeInflight;
}
