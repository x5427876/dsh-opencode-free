/** The catalogue file on disk: the last list, the probe verdicts and the last round. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Api } from "@earendil-works/pi-ai";
import { type CatalogRecord, isPlainObject } from "./catalog-list.js";

/**
 * Cache schema version. {@link readCache} still takes the verdicts of a version 1 file; any
 * other version is no cache.
 */
export const CACHE_VERSION = 2;

export interface CatalogCacheRecord {
  readonly version: number;
  /**
   * When the list in {@link models} was fetched; 0 means no list was ever
   * fetched (a cache that only carries verdicts), so there is nothing to adopt.
   */
  readonly fetchedAt: number;
  /** The free entries of the last successful answer, as published. Public data only. */
  readonly models: readonly CatalogRecord[];
  /** Conclusive verdicts only; empty means "no history", i.e. all unprobed. */
  readonly probes: ProbeMap;
  /** When the last probe ROUND ran, whether or not it concluded anything. */
  readonly lastProbeAt: number;
  /** The last round's report, so the panel still shows it after a restart. */
  readonly lastRound?: {
    readonly total: number;
    readonly done: number;
    readonly results: Record<string, ProbeProgressResult>;
    /** The round's scope, so a restored report still says what it covered. */
    readonly targets?: readonly string[];
  };
}

/** A conclusive verdict. `inconclusive` is deliberately NOT one of them. */
export type ProbeVerdict = "ok" | "dead";

export interface ProbeRecord {
  readonly verdict: ProbeVerdict;
  readonly at: number;
  readonly reason?: string;
  /**
   * Whether this `dead` came from asking every channel. Without it the refusal may have been a
   * wrong channel, so the model is asked again.
   */
  readonly swept?: boolean;
  /** The channel the model answered on. Outranks every inferred channel; only an `ok` has one. */
  readonly api?: string;
}

export type ProbeMap = Record<string, ProbeRecord>;

/** One model's outcome in a round: answered (with latency) or not (with why). */
export type ProbeProgressResult =
  | { readonly status: "ok"; readonly ms: number }
  | {
      readonly status: "failed";
      readonly ms: number;
      readonly code: string;
      readonly http: number;
      /**
       * Present only on a `dead` verdict: did THIS round take the model out of
       * the list, or did it only re-confirm a death that had already removed
       * it? A re-confirmation is a real answer and worth showing, but calling it
       * a removal reports a change the round did not make. Omitted by older
       * backends, which the card reads as "removed" — its own behaviour.
       */
      readonly removed?: boolean | undefined;
      /** Which anonymous-gate marker the refusal carried, when it named one. */
      readonly marker?: string | undefined;
    };

/** The two channels this provider speaks, and so the only values worth keeping. */
const MEASURED_CHANNELS: readonly string[] = ["openai-completions", "openai-responses"];

export function isMeasuredChannel(value: unknown): value is Api {
  return typeof value === "string" && MEASURED_CHANNELS.includes(value);
}

/** Read persisted verdicts defensively: a damaged entry is dropped, not fatal. */
function readProbes(value: unknown): ProbeMap {
  if (!isPlainObject(value)) return {};
  const probes: ProbeMap = {};
  for (const [id, entry] of Object.entries(value)) {
    if (!isPlainObject(entry)) continue;
    if (entry.verdict !== "ok" && entry.verdict !== "dead") continue;
    if (typeof entry.at !== "number" || !Number.isFinite(entry.at)) continue;
    probes[id] = {
      verdict: entry.verdict,
      at: entry.at,
      ...(typeof entry.reason === "string" && entry.reason !== "" ? { reason: entry.reason } : {}),
      ...(entry.swept === true ? { swept: true } : {}),
      ...(isMeasuredChannel(entry.api) ? { api: entry.api } : {}),
    };
  }
  return probes;
}

/** `$DSH_HOME/dsh-opencode-free/catalog.json`, with `~/.dsh` as the default home. */
export function cachePath(env: Record<string, string | undefined> = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== "" ? env.DSH_HOME : join(homedir(), ".dsh");
  return join(home, "dsh-opencode-free", "catalog.json");
}

/**
 * Any unreadable/foreign cache is simply "no cache" — never an error.
 *
 * Version 1 files (written before the list became the source) still carry the
 * verdicts and the last round's report, which are worth keeping across the
 * upgrade; their models dictionary and ETag belong to a source that no longer
 * exists and are dropped, so `fetchedAt` is 0 and the first read fetches.
 */
export async function readCache(path: string): Promise<CatalogCacheRecord | null> {
  try {
    return parseCache(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Read the cache; an unreadable or foreign file is no cache, never an error. Synchronous, so
 * the host's first model list is not empty while a good cache is on disk. A version 1 file
 * yields its verdicts and last report only: its models came from another source.
 */
export function readCacheSync(path: string): CatalogCacheRecord | null {
  try {
    return parseCache(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function parseCache(text: string): CatalogCacheRecord | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) return null;
    let models: readonly CatalogRecord[];
    let fetchedAt: number;
    if (parsed.version === CACHE_VERSION) {
      if (!Array.isArray(parsed.models)) return null;
      models = parsed.models.filter(isPlainObject);
      fetchedAt = typeof parsed.fetchedAt === "number" && Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : 0;
    } else if (parsed.version === 1) {
      if (!isPlainObject(parsed.models)) return null;
      models = [];
      fetchedAt = 0;
    } else {
      return null;
    }
    return {
      version: CACHE_VERSION,
      fetchedAt,
      models,
      probes: readProbes(parsed.probes),
      lastProbeAt:
        typeof parsed.lastProbeAt === "number" && Number.isFinite(parsed.lastProbeAt)
          ? parsed.lastProbeAt
          : 0,
      lastRound: readLastRound(parsed.lastRound),
    };
  } catch {
    return null;
  }
}

/** The last round's report; a damaged one is no report. */
function readLastRound(value: unknown): CatalogCacheRecord["lastRound"] {
  if (!isPlainObject(value)) return undefined;
  const total = value.total;
  const done = value.done;
  if (typeof total !== "number" || !isFinite(total) || total <= 0) return undefined;
  if (typeof done !== "number" || !isFinite(done)) return undefined;
  const results: Record<string, ProbeProgressResult> = {};
  if (isPlainObject(value.results)) {
    for (const [id, entry] of Object.entries(value.results)) {
      if (!isPlainObject(entry)) continue;
      if (entry.status === "ok" && typeof entry.ms === "number") {
        results[id] = { status: "ok", ms: entry.ms };
        continue;
      }
      if (entry.status === "failed" && typeof entry.ms === "number") {
        results[id] = {
          status: "failed",
          ms: entry.ms,
          code: typeof entry.code === "string" ? entry.code : "unknown",
          http: typeof entry.http === "number" && isFinite(entry.http) ? entry.http : 0,
          // Kept in both directions: the panel reads a missing flag as a fresh removal.
          ...(typeof entry.removed === "boolean" ? { removed: entry.removed } : {}),
          ...(typeof entry.marker === "string" && entry.marker !== "" ? { marker: entry.marker } : {}),
        };
      }
    }
  }
  const targets = Array.isArray(value.targets)
    ? value.targets.filter((id): id is string => typeof id === "string")
    : [];
  return { total, done, results, targets };
}

/** Temp file + rename, so a crash mid-write can never leave a torn cache. */
export async function writeCacheAtomic(
  path: string,
  record: {
    fetchedAt: number;
    models: readonly CatalogRecord[];
    probes?: ProbeMap;
    lastProbeAt?: number;
    lastRound?: CatalogCacheRecord["lastRound"];
  },
): Promise<boolean> {
  // Unpredictable, so another local user cannot plant a symlink under the staged name.
  const temporary = join(dirname(path), `.catalog.${randomUUID()}.tmp`);
  try {
    // Private to the user: it records which models they probe and when.
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const payload: Record<string, unknown> = {
      version: CACHE_VERSION,
      fetchedAt: record.fetchedAt,
      models: record.models,
    };
    // Omitted until a round has something to record.
    if (record.probes !== undefined && Object.keys(record.probes).length > 0) payload.probes = record.probes;
    if (record.lastProbeAt !== undefined && record.lastProbeAt > 0) payload.lastProbeAt = record.lastProbeAt;
    const round = record.lastRound;
    if (round !== undefined && round.total > 0) payload.lastRound = round;
    await writeFile(temporary, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
    return true;
  } catch {
    // A cache that cannot be written costs speed, nothing else. The staged file is removed, or
    // repeated failures (a locked target on Windows) would pile up copies.
    await rm(temporary, { force: true }).catch(() => undefined);
    return false;
  }
}
