/** Request context: the transcript shape providers read, and the compaction prompt swap. */
import {
  type Context,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { debugLog } from "./zen-debug.js";
import { ANONYMOUS_KEY, effectiveApiKey } from "./zen-identity.js";

/**
 * OpenCode's compaction system prompt, byte-identical to the CLI's. The anonymous tier refuses
 * pi's own summarization prompt with 403 and admits this one in an otherwise identical request.
 */
export const OPENCODE_SUMMARIZATION_PROMPT =
  "You are a context summarization agent. You are given a conversation between a user and an agent. Your goal is to produce a structured summary matching the format specified so another coding agent can continue the work.\n" +
  "Always follow the exact output structure requested by the user prompt. Keep every section, preserve exact file paths and identifiers when known, and prefer terse bullets over paragraphs.\n" +
  "Do not continue the conversation. Do not respond to any questions in the conversation. Only output the structured summary in the exact format requested by the user prompt. Respond in the same language as the conversation.\n";

/** Marker identifying Pi's own compaction system prompt wording. */
const PI_SUMMARIZATION_MARKER = "context summarization";

export type TranscriptMessage = Record<string, unknown> & { role?: unknown };

/** The only request shape a pi-ai provider reads: prompt and tools live in system messages. */
export type TranscriptContext = ReturnType<typeof normalizeContext>;

/**
 * Fold a legacy `Context` into the transcript pi-ai providers read; a transcript passes through
 * unchanged. Every entry point goes through this: a legacy `systemPrompt` or `tools` field that
 * reaches a provider is silently ignored.
 */
export function toTranscript<T>(context: T): T | TranscriptContext {
  if (!context || typeof context !== "object") return context;
  const legacy = context as { systemPrompt?: unknown; tools?: unknown };
  if (legacy.systemPrompt === undefined && legacy.tools === undefined) return context;
  return normalizeContext(context as unknown as Context) as unknown as TranscriptContext;
}

/**
 * Swap pi's compaction system prompt for OpenCode's on anonymous requests. Only a short,
 * standalone summarization prompt is rewritten: never conversation content, a request with
 * tools, or a keyed request.
 */
export function swapCompactionPrompt<T>(context: T, apiKey: unknown): T {
  if (effectiveApiKey(apiKey) !== ANONYMOUS_KEY) return context;
  if (!context || typeof context !== "object") return context;
  const sys = (context as { systemPrompt?: unknown }).systemPrompt;
  if (typeof sys === "string") {
    // Anchored: a user prompt that merely mentions context summarization must survive.
    if (sys.length > 2000 || !/^you are a context summarization/i.test(sys.trim())) return context;
    const msgs = (context as { messages?: unknown }).messages;
    if (Array.isArray(msgs) && getCurrentTools(msgs as Parameters<typeof getCurrentTools>[0]).length > 0)
      return context;
    return { ...(context as Record<string, unknown>), systemPrompt: OPENCODE_SUMMARIZATION_PROMPT } as T;
  }
  const msgs = (context as { messages?: unknown }).messages as TranscriptMessage[] | undefined;
  if (!Array.isArray(msgs)) return context;
  const transcript = msgs as Parameters<typeof getCurrentSystemPrompt>[0];
  const prompt = getCurrentSystemPrompt(transcript);
  // A declined swap looks exactly like a swap from outside, so say so in the debug log.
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
