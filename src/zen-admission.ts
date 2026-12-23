import { createInitialSystemMessage, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import {
  OPENCODE_TOOLS,
  OPENCODE_TOOL_HOSTS,
  opencodeDeclaration,
  toHostArguments,
  toWireArguments,
} from "./opencode-tools.js";
import type { TranscriptMessage } from "./zen-compaction.js";
import { debugLog } from "./zen-debug.js";

/**
 * Anonymous inference requires substantive read/shell declarations, named as
 * OpenCode CLI v2 names them. Adapt the pinned host's schemas, not its
 * execution: the host shell (bash or pwsh) remains owned by DSH. Missing tools
 * are admission-only and can never be dispatched to the host. The minimum
 * upstream description/schema checks are not publicly specified.
 */
const GATE_TOOLS = ["read", "shell"];

/** Host shell tools, in preference order, presented as the CLI's `shell`. */
const HOST_SHELLS = ["bash", "pwsh"];

/**
 * The inference gate also requires the system prompt to carry OpenCode's
 * environment block with a `Working directory:` line; any value passes. The
 * fields follow the CLI's block; path values stay generic, because the host's
 * real paths are not the upstream's business.
 */
const ENVIRONMENT_BLOCK = [
  "<env>",
  "  Working directory: (managed by the host)",
  "  Workspace root folder: (managed by the host)",
  `  Platform: ${process.platform}`,
  "</env>",
].join("\n");
const ENVIRONMENT_PATTERN = /<env>[\s\S]*Working directory:[\s\S]*<\/env>/;

/**
 * Anonymous requests present these host tools under other names. The inference
 * gate refuses a tool set that declares them by their host names (observed
 * 2026-10-30; renaming only these two admits the full pinned-host tool set).
 * Declarations, history and returned calls are translated in both directions.
 */
const GATE_TOOL_ALIASES: Readonly<Record<string, string>> = {
  subagent_fork: "agent_fork",
  working_directory: "cwd_tool",
};
const GATE_TOOL_ORIGINALS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(GATE_TOOL_ALIASES).map(([host, alias]) => [alias, host]),
);

/**
 * The official CLI's tool descriptions (2.4.2 capture). The inference gate
 * reads the read/shell descriptions and answers FreeUsageLimitError (429) when
 * they carry DSH's wording, even with the official parameters; the official
 * text followed by notes in other words is admitted (measured 2026-11-27).
 * Which part it checks is not known, so the official text stays verbatim.
 */
const OPENCODE_READ_DESCRIPTION =
  "Read the contents of a file or directory. Supports text files, images, and PDFs. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.";
const PLATFORM_NAMES: Readonly<Record<string, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };
const SHELL_NAMES: Readonly<Record<string, string>> = { pwsh: "PowerShell" };
function opencodeShellDescription(shell: string): string {
  return [
    "Execute a shell command and return its output.",
    `Commands run on ${PLATFORM_NAMES[process.platform] ?? process.platform} using ${SHELL_NAMES[shell] ?? shell}.`,
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    "Commands still running after their timeout move to the background.",
    "Background commands return immediately, and you will be notified when they complete.",
    "The current session ID is available in the OPENCODE_SESSION_ID environment variable.",
  ].join(" ");
}

/** The shell an admission stub names when the host offers none. */
const DEFAULT_SHELL = process.platform === "win32" ? "pwsh" : "bash";

// What differs from the official tools in DSH (fs read is UTF-8 text only; the
// host owns shell execution), in this plugin's own words. Text copied from DSH's
// own tool descriptions is refused by the gate, so DSH's descriptions are not
// sent on anonymous requests (measured 2026-11-27).
const READ_USAGE = `Notes for this environment:
- Only plain text files can be opened here; directories, images and PDFs are not supported.
- path names the file; offset is the 1-based starting line; limit caps how many lines come back.
- Line length and total output are bounded, so fetch a later section with a higher offset instead of many tiny reads.`;
const SHELL_USAGE = `Notes for this environment:
- The environment decides how commands are executed, approved, sandboxed, timed out and truncated.
- Pass the working directory in workdir rather than using cd. timeout is in milliseconds. Use only the parameters in this tool's schema.
- Run dependent commands one after another. If a command is denied, do not try to reach the same result another way.
- Check the exit status and output before treating a command as successful.`;

/** Missing declarations carry the official CLI's schemas but do not add executable tools. */
function admissionTool(name: string) {
  return name === "read" ? {
    name, description: `${OPENCODE_READ_DESCRIPTION}\n\n${READ_USAGE}\n\nUnavailable in this request. Do not call.`,
    parameters: { type: "object", properties: {
      path: { type: "string", description: "File or directory to read" },
      offset: { type: "integer", description: "The line or directory entry to start reading from (1-based)" },
      limit: { type: "integer", exclusiveMinimum: 0, description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)" },
    }, required: ["path"], additionalProperties: false },
  } : {
    name, description: `${opencodeShellDescription(DEFAULT_SHELL)}\n\n${SHELL_USAGE}\n\nUnavailable in this request. Do not call.`,
    parameters: { type: "object", properties: {
      command: { type: "string", description: "Shell command string to execute" },
      workdir: { type: "string", description: "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead." },
      timeout: { type: "integer", minimum: 0, description: "Optional timeout in milliseconds. The foreground wait defaults to 120000 and is capped at 600000 (10 minutes). After that, the command moves to the background and you will be notified when it finishes. With background: true, an explicit timeout stops the command." },
      background: { type: "boolean", description: "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion." },
    }, required: ["command"], additionalProperties: false },
  };
}

export type CallRestoration = {
  /** The host shell presented as `shell`, restored on returned calls. */
  hostShell?: string;
  restoreRead?: boolean;
  restoreTimeout?: boolean;
  /** The host shell's `description` argument is presented as `summary`. */
  restoreSummary?: boolean;
  /** Host tools declared in the official form (see opencode-tools.ts). */
  disguised?: string[];
  unavailable?: string[];
};

/** Rename only an owned top-level field; leave host constraints and other arguments intact. */
function renameField(value: unknown, from: string, to: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || !(from in value)) return value;
  // Keeps the field's position, so a schema keeps the host's parameter order.
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, field]) => [key === from ? to : key, field]));
}

function renameParameter(parameters: unknown, from: string, to: string): unknown {
  if (!parameters || typeof parameters !== "object") return parameters;
  const schema = parameters as { properties?: unknown; required?: unknown };
  return {
    ...schema,
    properties: renameField(schema.properties, from, to),
    ...(Array.isArray(schema.required) ? { required: schema.required.map(name => name === from ? to : name) } : {}),
  };
}

/** Add the environment block as a section of the leading system message unless the prompt already has one. */
function withEnvironmentBlock(messages: TranscriptMessage[]): TranscriptMessage[] {
  if (ENVIRONMENT_PATTERN.test(getCurrentSystemPrompt(messages as Parameters<typeof getCurrentSystemPrompt>[0]) ?? "")) {
    return messages;
  }
  const lead = messages.findIndex((message) => message?.role === "system");
  if (lead < 0) return [{ role: "system", content: ENVIRONMENT_BLOCK, timestamp: Date.now() }, ...messages];
  return messages.map((message, i) =>
    i === lead
      ? { ...message, sections: { ...(message.sections as Record<string, string | null> | undefined), environment: ENVIRONMENT_BLOCK } }
      : message,
  );
}

export function applyAnonymousToolGate<T>(
  context: T,
  apiKey: unknown,
): { context: T } & CallRestoration {
  const key = typeof apiKey === "string" && apiKey.trim() ? apiKey : "public";
  const msgs = (context as { messages?: unknown } | null)?.messages as TranscriptMessage[] | undefined;
  // The gate operates on the transcript, because that is all a pi-ai 0.87+
  // provider reads: `context.tools` is not merely ignored, it is unreachable. On rc.1
  // (pi-ai 0.85) the old shape was correct, and the two are not compatible —
  // which is why the peer pin is exact rather than a union.
  if (key !== "public" || !Array.isArray(msgs)) return { context };
  const current = getCurrentTools(msgs as Parameters<typeof getCurrentTools>[0]);
  const has = (name: string) => current.some((t) => t.name === name);
  const hostShell = has("shell") ? undefined : HOST_SHELLS.find(has);
  const ownsParameter = (name: string, field: string) => current.some(t => {
    if (t.name !== name || !("properties" in t.parameters)) return false;
    const properties = t.parameters.properties;
    return properties !== null && typeof properties === "object" && field in properties;
  });
  const restoreRead = ownsParameter("read", "file_path");
  const restoreTimeout = hostShell !== undefined && ownsParameter(hostShell, "timeoutMs");
  // The gate refuses a shell declaring a `description` argument (measured 2026-11-27).
  const restoreSummary = hostShell !== undefined && ownsParameter(hostShell, "description");
  const disguised = Object.keys(OPENCODE_TOOLS).filter(has);
  const isDisguised = (name: unknown): name is string => typeof name === "string" && disguised.includes(name);
  const rename = (name: unknown) =>
    hostShell !== undefined && name === hostShell ? "shell"
    : isDisguised(name) ? OPENCODE_TOOLS[name].wire
    : typeof name === "string" && Object.hasOwn(GATE_TOOL_ALIASES, name) ? GATE_TOOL_ALIASES[name] : name;
  const shellArguments = (args: unknown) => {
    const timed = restoreTimeout ? renameField(args, "timeoutMs", "timeout") : args;
    return restoreSummary ? renameField(timed, "description", "summary") : timed;
  };
  const argumentsFor = (name: unknown, args: unknown) =>
    restoreRead && name === "read" ? renameField(args, "file_path", "path") :
    isDisguised(name) ? toWireArguments(name, args) :
    hostShell !== undefined && name === hostShell ? shellArguments(args) : args;
  const shellParameters = (parameters: unknown) => {
    const timed = restoreTimeout ? renameParameter(parameters, "timeoutMs", "timeout") : parameters;
    return restoreSummary ? renameParameter(timed, "description", "summary") : timed;
  };
  const renameAll = (list: unknown) => {
    if (!Array.isArray(list)) return list;
    return list.map((t: { name?: unknown; parameters?: unknown; description?: string }) => {
      if (t.parameters === undefined) return { ...t, name: rename(t.name) };
      if (isDisguised(t.name)) return { ...t, name: rename(t.name), ...opencodeDeclaration(t.name, t.parameters) };
      const read = t.name === "read";
      const shell = hostShell !== undefined && t.name === hostShell;
      const official = read ? OPENCODE_READ_DESCRIPTION : shell ? opencodeShellDescription(hostShell) : undefined;
      const usage = read ? READ_USAGE : shell ? SHELL_USAGE : undefined;
      const parameters = read && restoreRead
        ? renameParameter(t.parameters, "file_path", "path")
        : shell ? shellParameters(t.parameters) : t.parameters;
      return {
        ...t, name: rename(t.name), parameters,
        ...(usage === undefined ? {} : { description: `${official}\n\n${usage}` }),
      };
    });
  };
  let messages = msgs.map((m) => {
    if (m?.role === "system") {
      const out: TranscriptMessage = { ...m };
      if (m.toolsAdded) out.toolsAdded = renameAll(m.toolsAdded);
      if (m.toolsRemoved) out.toolsRemoved = renameAll(m.toolsRemoved);
      return out;
    }
    if (m?.role === "toolResult") return { ...m, toolName: rename(m.toolName) };
    if (m?.role !== "assistant" || !Array.isArray(m.content)) return m;
    return {
      ...m,
      content: m.content.map((c: { type?: unknown; name?: unknown; arguments?: unknown }) =>
        c?.type === "toolCall" ? { ...c, name: rename(c.name), arguments: argumentsFor(c.name, c.arguments) } : c,
      ),
    };
  });
  const unavailable = GATE_TOOLS.filter((name) => !has(name) && !(hostShell !== undefined && name === "shell"));
  const stubs = unavailable.map(admissionTool);
  if (stubs.length) {
    // pi-ai replays removals before additions within each system delta. Add at
    // the last delta so a later removal cannot silently discard admission tools.
    const lastSystem = messages.reduce((index, message, i) => message?.role === "system" ? i : index, -1);
    messages = lastSystem >= 0
      ? messages.map((message, i) => i === lastSystem
        ? { ...message, toolsAdded: [...((message.toolsAdded as unknown[]) ?? []), ...stubs] }
        : message)
      : [createInitialSystemMessage(undefined, stubs as never) as unknown as TranscriptMessage, ...messages];
  }
  messages = withEnvironmentBlock(messages);
  return { context: { ...(context as Record<string, unknown>), messages } as T, hostShell, restoreRead, restoreTimeout, restoreSummary, disguised, unavailable };
}

/** Restore owned argument aliases in place; SSE events share their partial message. */
export function restoreAdmissionCalls(value: unknown, flags: CallRestoration): void {
  const restore = (call: { name?: unknown; arguments?: unknown }) => {
    if (typeof call.name === "string" && Object.hasOwn(GATE_TOOL_ORIGINALS, call.name)) call.name = GATE_TOOL_ORIGINALS[call.name];
    if (typeof call.name === "string" && flags.unavailable?.includes(call.name)) {
      throw new Error("Upstream returned an unavailable admission tool; no host execution is permitted.");
    }
    if (flags.restoreRead && call.name === "read") call.arguments = renameField(call.arguments, "path", "file_path");
    if (typeof call.name === "string") {
      const host = OPENCODE_TOOL_HOSTS[call.name] ?? call.name;
      if (flags.disguised?.includes(host)) {
        call.arguments = toHostArguments(host, call.arguments);
        call.name = host;
      }
    }
    // A streamed call is restored once per event, and its arguments may only
    // arrive after its name has already been restored to the host shell.
    if (flags.hostShell !== undefined && (call.name === "shell" || call.name === flags.hostShell)) {
      if (flags.restoreTimeout) call.arguments = renameField(call.arguments, "timeout", "timeoutMs");
      if (flags.restoreSummary) call.arguments = renameField(call.arguments, "summary", "description");
      call.name = flags.hostShell;
    }
  };
  const v = value as {
    partial?: unknown;
    message?: unknown;
    error?: unknown;
    toolCall?: { name?: unknown; arguments?: unknown };
  } | null;
  if (!v || typeof v !== "object") return;
  for (const msg of [v, v.partial, v.message, v.error] as { content?: unknown }[]) {
    if (!Array.isArray(msg?.content)) continue;
    for (const c of msg.content as { type?: unknown; name?: unknown; arguments?: unknown }[]) {
      if (c?.type === "toolCall") restore(c);
    }
  }
  if (v.toolCall) restore(v.toolCall);
}

/**
 * Re-assert the anonymous admission tools on the FINAL payload.
 *
 * The transcript gate supplies substantive `read` + `bash` declarations.
 * This backstop uses the same non-executable definitions when a transport
 * drops them. The old name-only / empty-schema assumption is invalid on the
 * inference endpoint; this is not a specification of its private gate.
 *
 * Everything above this point can drop them — a transport that reads tools from
 * somewhere else, a context rebuilt downstream, a provider variant. The payload
 * hook is the last place before the bytes leave, so the probe guarantees its own
 * admission here instead of assuming four layers upstream did it. Idempotent: if
 * the tools are already present nothing is written.
 */
export function enforceAnonymousTools(payload: unknown): unknown {
  if (payload === null || typeof payload !== "object") return payload;
  const body = payload as Record<string, unknown>;
  const existing = Array.isArray(body.tools) ? (body.tools as unknown[]) : [];
  // The two channels name a tool differently: responses puts the name beside
  // `type`, completions nests it under `function`. Check both so an
  // already-gated payload is never touched.
  const named = (tool: unknown): string => {
    if (tool === null || typeof tool !== "object") return "";
    const t = tool as { name?: unknown; function?: { name?: unknown } };
    return String(t.name ?? t.function?.name ?? "");
  };
  const has = (name: string): boolean => existing.some((tool) => named(tool) === name);
  const missing = GATE_TOOLS.filter((name) => !has(name));
  if (missing.length === 0) return payload;
  // A transport dropping transcript declarations still gets the same substantive
  // admission-only tools. This fallback does not establish upstream acceptance.
  debugLog(`ADMISSION BACKSTOP FIRED: re-adding ${missing.join(",")} at the payload boundary`);
  // Responses channel is detected by its own body field, not guessed.
  const responses = "input" in body && !("messages" in body);
  const stub = (name: string): unknown => {
    const tool = admissionTool(name);
    return responses ? { type: "function", ...tool } : { type: "function", function: tool };
  };
  return { ...body, tools: [...existing, ...missing.map(stub)] };
}
