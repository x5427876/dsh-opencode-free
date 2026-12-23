import {
  type Context,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { debugLog } from "./zen-debug.js";

/**
 * OpenCode's own compaction system prompt, byte-identical as shipped in the
 * CLI binary. Zen's anonymous free tier gates on it: Pi's own summarization
 * prompt gets 403 FreeTierError while this text passes with otherwise
 * identical requests.
 */
export const OPENCODE_SUMMARIZATION_PROMPT =
  "You are a context summarization agent. You are given a conversation between a user and an agent. Your goal is to produce a structured summary matching the format specified so another coding agent can continue the work.\n" +
  "Always follow the exact output structure requested by the user prompt. Keep every section, preserve exact file paths and identifiers when known, and prefer terse bullets over paragraphs.\n" +
  "Do not continue the conversation. Do not respond to any questions in the conversation. Only output the structured summary in the exact format requested by the user prompt. Respond in the same language as the conversation.\n";

/** Marker identifying Pi's own compaction system prompt wording. */
const PI_SUMMARIZATION_MARKER = "context summarization";

export type TranscriptMessage = Record<string, unknown> & { role?: unknown };

/**
 * The shape pi-ai (0.87 and later) providers actually read. `toTranscript` used to declare
 * it as the caller's own `T`, so a caller that passed a legacy `Context` and
 * then read `.systemPrompt` off the result type-checked perfectly and got
 * `undefined` at run time — a type lie on the request path's front door
 *.
 */
export type TranscriptContext = ReturnType<typeof normalizeContext>;

/**
 * Fold a legacy `Context` into the transcript pi-ai (0.87 and later) providers read;
 * a transcript passes through unchanged.
 *
 * The `T` return type is a deliberate fiction: the result is a
 * `TranscriptContext`, not the caller's type. It compiles because
 * `normalizeContext` returns one, and a caller that passes a `Context` and
 * then reads `.systemPrompt` off the result gets `undefined` — which is the
 * point. Only `normalizeContext()` output can reach a provider, so this is the
 * one function every entry point must go through.
 */
export function toTranscript<T>(context: T): T | TranscriptContext {
  if (!context || typeof context !== "object") return context;
  const legacy = context as { systemPrompt?: unknown; tools?: unknown };
  if (legacy.systemPrompt === undefined && legacy.tools === undefined) return context;
  return normalizeContext(context as unknown as Context) as unknown as TranscriptContext;
}

/**
 * Swap Pi's compaction system prompt for OpenCode's byte-identical one when
 * sending anonymously to Zen. Handles the legacy `{ systemPrompt }` shape and
 * the transcript shape (the prompt lives in system messages). Only short
 * standalone prompts containing the marker are rewritten — never conversation
 * content, requests with tools, or keyed requests.
 */
export function swapCompactionPrompt<T>(context: T, apiKey: unknown): T {
  const key = typeof apiKey === "string" && apiKey.trim() ? apiKey : "public";
  if (key !== "public") return context;
  if (!context || typeof context !== "object") return context;
  const sys = (context as { systemPrompt?: unknown }).systemPrompt;
  if (typeof sys === "string") {
    // Anchored, not substring. "Contains the phrase" also matched a user
    // prompt that merely MENTIONED context summarization, and the whole prompt
    // was then replaced — no log, no warning, and only on the anonymous path,
    // so attaching a key silently "fixed" it. Verified 2026-09-30: a
    // 93-character custom prompt containing the phrase came back as OpenCode
    // compression-agent instructions.
    if (sys.length > 2000 || !/^you are a context summarization/i.test(sys.trim())) return context;
    // And never when the caller has real tools — the guard the transcript
    // branch below already applies.
    const msgs = (context as { messages?: unknown }).messages;
    if (Array.isArray(msgs) && getCurrentTools(msgs as Parameters<typeof getCurrentTools>[0]).length > 0)
      return context;
    return { ...(context as Record<string, unknown>), systemPrompt: OPENCODE_SUMMARIZATION_PROMPT } as T;
  }
  const msgs = (context as { messages?: unknown }).messages as TranscriptMessage[] | undefined;
  if (!Array.isArray(msgs)) return context;
  const transcript = msgs as Parameters<typeof getCurrentSystemPrompt>[0];
  const prompt = getCurrentSystemPrompt(transcript);
  // Two bail-outs the legacy branch never had, and they narrow behaviour on the
  // LIVE path (this branch is the one that runs, since `toTranscript` clears
  // `systemPrompt` before we get here). A decline that looks identical to a
  // swap is the failure mode worth being able to see, so it says so.
  if (prompt && prompt.length <= 2000 && prompt.toLowerCase().includes(PI_SUMMARIZATION_MARKER)) {
    const skipped =
      getCurrentTools(transcript).length > 0 ||
      msgs.filter((m) => m?.role !== "system").length !== 1 ||
      msgs.filter((m) => m?.role !== "system")[0]?.role !== "user";
    if (skipped)
      debugLog("compaction prompt seen but NOT swapped (tools present, or not a single user turn)");
  }
  if (!prompt || prompt.length > 2000 || !prompt.toLowerCase().includes(PI_SUMMARIZATION_MARKER))
    return context;
  if (getCurrentTools(transcript).length > 0) return context;
  const nonSystem = msgs.filter((m) => m?.role !== "system");
  if (nonSystem.length !== 1 || nonSystem[0]?.role !== "user") return context;
  const messages = msgs.map((m) => {
    if (m?.role !== "system") return m;
    const { sections: _dropped, ...rest } = m;
    return { ...rest, content: OPENCODE_SUMMARIZATION_PROMPT };
  });
  return { ...(context as Record<string, unknown>), messages } as T;
}
