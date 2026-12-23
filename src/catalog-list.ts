import { Buffer } from "node:buffer";
import { zenListRequest } from "./zen-identity.js";

/** D1: bounded so a hung endpoint cannot pin a plugin fiber. */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** R1: the real answer is ~95KB; 2MB leaves headroom and rejects a runaway. */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/** One entry of Zen's model list, before mapping. Deliberately loose. */
export type CatalogRecord = Record<string, unknown>;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

type CostClass = "free" | "paid" | "unparseable";

/**
 * What one entry's declared text cost says. The input and output prices must be
 * readable numbers; a cache price is optional but, when declared, must be one
 * too. Anything unreadable is `unparseable` — never guessed free.
 */
export function costClassOf(record: CatalogRecord): CostClass {
  const cost = record.cost;
  const text = isPlainObject(cost) ? cost.text : undefined;
  if (!isPlainObject(text)) return "unparseable";
  const { input, output } = text;
  if (!isPlainObject(input) || !isPlainObject(output)) return "unparseable";
  if (!nonNegative(input.price) || !nonNegative(output.price)) return "unparseable";
  const declared: number[] = [input.price, output.price];
  for (const side of [input, output]) {
    if (side.cache === undefined) continue;
    if (!isPlainObject(side.cache)) return "unparseable";
    for (const price of [side.cache.read, side.cache.write]) {
      if (price === undefined) continue;
      if (!nonNegative(price)) return "unparseable";
      declared.push(price);
    }
  }
  return declared.every((price) => price === 0) ? "free" : "paid";
}

/** D2: a conversational entry whose every declared cost is zero. */
export function isFree(record: CatalogRecord): boolean {
  return record.type === "chat" && costClassOf(record) === "free";
}

/** What one successful answer contained, after validation. */
export interface OfficialList {
  /** The free conversational entries, as published, in published order. */
  readonly free: CatalogRecord[];
  /**
   * Conversational entries whose cost could not be read. They are excluded from
   * {@link free}, never treated as free, and counted so a changed shape shows up
   * as a number instead of as a silently shorter list.
   */
  readonly unclassified: number;
}

/**
 * Validate one answer. `null` means "could not tell" and must leave the current
 * list alone: the body is not `{data: [...]}`, the list is empty, or not one
 * entry has a readable cost (a renamed field, not a withdrawal of everything).
 * A well-formed answer naming zero free models is NOT `null` — it is the answer.
 */
export function parseOfficialList(body: unknown): OfficialList | null {
  if (!isPlainObject(body) || !Array.isArray(body.data)) return null;
  const seen = new Set<string>();
  const free: CatalogRecord[] = [];
  let readable = 0;
  let unclassified = 0;
  let entries = 0;
  for (const entry of body.data) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || entry.id === "" || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries += 1;
    const cost = costClassOf(entry);
    if (cost !== "unparseable") readable += 1;
    if (entry.type !== "chat") continue;
    if (cost === "unparseable") unclassified += 1;
    else if (cost === "free") free.push(entry);
  }
  if (entries === 0 || readable === 0) return null;
  return { free, unclassified };
}

export interface FetchLikeResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<FetchLikeResponse>;

export interface FetchListOptions {
  readonly fetchImpl: FetchLike;
  /** Defaults to Zen's list request (URL and the headers its free tier requires). */
  readonly request?: { readonly url: string; readonly headers: Record<string, string> };
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export type FetchListResult =
  | { readonly kind: "ok"; readonly list: OfficialList }
  | { readonly kind: "failed"; readonly reason: string };

/** D1: one GET. Every failure mode is reported, never thrown. */
export async function fetchOfficialList(options: FetchListOptions): Promise<FetchListResult> {
  const {
    fetchImpl,
    request = zenListRequest(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
  } = options;
  try {
    const response = await fetchImpl(request.url, {
      headers: { ...request.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { kind: "failed", reason: `http ${response.status}` };
    const text = await readBounded(response, maxBytes);
    if (text === null) return { kind: "failed", reason: "response too large" };
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // A stable reason, not the engine's SyntaxError text: callers and logs
      // compare on this vocabulary.
      return { kind: "failed", reason: "malformed response body" };
    }
    const list = parseOfficialList(body);
    if (list === null) return { kind: "failed", reason: "unrecognised model list" };
    return { kind: "ok", list };
  } catch (error) {
    const name = isPlainObject(error) && typeof error.name === "string" ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);
    return { kind: "failed", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : message };
  }
}

/**
 * Read a response body, refusing to grow past `maxBytes`.
 *
 * `await response.text()` first and check the length afterwards can only
 * REJECT an oversized body, never prevent it: by the time the check ran, the
 * whole thing was already resident in the DSH process. A 20MB ceiling that still
 * admits a 400MB error page buys nothing, and the symptom (a desktop host dying
 * with no visible cause) is three steps removed from the reason. Measured
 * 2026-09-30: a 40MB body against a 20MB cap buffered all 40MB.
 *
 * `content-length` is consulted first because it makes the common case free; the
 * streaming read is what makes the chunked case honest. Returns null when the
 * body is refused, which the caller reports as `response too large` — the same
 * reason string as before, so nothing downstream had to change.
 */
async function readBounded(response: FetchLikeResponse, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const body = (response as { body?: ReadableStream<Uint8Array> | null }).body;
  // No stream (a hand-rolled fetch double, or a Response subclass): fall back to
  // the buffered read and check afterwards. Slightly less safe, and the only way
  // to serve those inputs at all.
  if (!body || typeof body.getReader !== "function") {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") > maxBytes ? null : text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    // Stop the transfer rather than finishing it: the point of the cap is not
    // to spend the memory, and cancelling is what actually returns it.
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
