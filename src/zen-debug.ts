/** Opt-in debug log. Sizes, kinds and allowlisted fields only, never content or credentials. */
import { getCurrentTools } from "@earendil-works/pi-ai";
import { anonGateMarker } from "./zen-failures.js";
import { ANONYMOUS_KEY } from "./zen-identity.js";

/** Set DSH_OPENCODE_FREE_DEBUG=1 to log Zen-bound request identity to stderr. */
export function debugLog(message: string): void {
  try {
    if (typeof process !== "undefined" && process.env?.DSH_OPENCODE_FREE_DEBUG === "1") {
      console.error(`[dsh-opencode-free] ${message}`);
    }
  } catch {
    // Logging must never break requests.
  }
}

/** Names the credential's kind only; no part of it is ever logged. */
function credentialKind(authorization: string | null): string {
  if (!authorization) return "(missing)";
  return authorization === `Bearer ${ANONYMOUS_KEY}` ? "anonymous" : "key";
}

export function identitySummary(headers: Headers, via: string): string {
  const ua = headers.get("User-Agent") ?? "(missing)";
  const session = headers.get("x-opencode-session") ?? "(missing)";
  const arid = headers.get("x-client-request-id") ?? "(missing)";
  return `${via} ua=${ua.slice(0, 28)}... session=${session.slice(0, 12)}... auth=${credentialKind(headers.get("authorization"))} arid=${arid.slice(0, 12)}...`;
}

const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Status, gate marker and the upstream's error code or type; never its message. */
export function probeRefusalSummary(status: number | undefined, body: string): string {
  let code = "";
  try {
    const error = (JSON.parse(body) as { error?: { code?: unknown; type?: unknown } } | null)?.error;
    const found = [error?.code, error?.type].find((value) => typeof value === "string" && ERROR_CODE_PATTERN.test(value));
    code = typeof found === "string" ? ` code=${found}` : "";
  } catch {
    // Not JSON: only the size is reported.
  }
  return `probe <- ${status} marker=${String(anonGateMarker(body))}${code} bytes=${body.length}`;
}

/** Sizes and shape only — never content. */
export function shapeSummary(context: unknown, options: unknown): string {
  try {
    const ctx = (context ?? {}) as { messages?: unknown[]; tools?: unknown[] };
    const opt = (options ?? {}) as { reasoning?: unknown; maxTokens?: unknown };
    let chars = 0;
    if (Array.isArray(ctx.messages)) {
      for (const m of ctx.messages) {
        const s = JSON.stringify(m) ?? "";
        chars += s.length;
        if (chars > 10_000_000) break;
      }
    }
    const tools = Array.isArray(ctx.messages)
      ? getCurrentTools(ctx.messages as Parameters<typeof getCurrentTools>[0]).length
      : 0;
    return `msgs=${Array.isArray(ctx.messages) ? ctx.messages.length : "?"} chars~${chars} tools=${tools} reasoning=${String(opt.reasoning ?? "(default)")}`;
  } catch {
    return "shape=(unavailable)";
  }
}
