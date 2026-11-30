// The capture baseline's fingerprint: what the anonymous gate reads from an official
// OpenCode CLI main request, with every per-run value replaced by a placeholder.
// Session and trace ids are dropped with the header values; only names are kept.

/** Headers the HTTP stack sets for any client; they say nothing about the CLI. */
const TRANSPORT_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding'])

/** Replaces each per-run literal in every string of `value` with its placeholder. */
function normalized(value, replacements) {
  if (typeof value === 'string') return replacements.reduce((text, [literal, placeholder]) => text.split(literal).join(placeholder), value)
  if (Array.isArray(value)) return value.map(item => normalized(item, replacements))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalized(item, replacements)]))
  return value
}

const textOf = content => (typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text ?? '').join('\n') : '')

function envLabels(body) {
  const system = [...(body.messages ?? []), ...(Array.isArray(body.input) ? body.input : [])]
    .filter(message => message?.role === 'system' || message?.role === 'developer')
    .map(message => textOf(message.content))
    .join('\n')
  const block = /<env>([\s\S]*?)<\/env>/.exec(`${system}\n${typeof body.instructions === 'string' ? body.instructions : ''}`)?.[1] ?? ''
  return block.split('\n').map(line => /^\s*([^:\n]+):/.exec(line)?.[1].trim()).filter(Boolean)
}

/** Chat Completions nests a tool under `function`; Responses keeps it flat. */
const toolOf = tool => {
  const spec = tool?.function ?? tool
  return { name: spec?.name, description: spec?.description, parameters: spec?.parameters }
}

/**
 * @param request `{ path, headers, body }` as the capture server recorded it.
 * @param context the CLI version and per-run paths to mask, the model, the host
 *   platform, the free model's official `base_url`, and the path prefix the
 *   capture config gave the provider.
 */
export function fingerprintOf(request, { cliVersion, platform, model, baseUrl, basePath, work, home }) {
  const replacements = [
    [work, '<workdir>'],
    [home, '<home>'],
    [cliVersion, '<version>'],
    [String(new Date().getFullYear()), '<year>'],
  ].filter(([literal]) => literal)
  const headers = Object.keys(request.headers).map(name => name.toLowerCase()).filter(name => !TRANSPORT_HEADERS.has(name)).sort()
  return {
    platform,
    model,
    endpoint: { baseUrl, path: request.path.startsWith(basePath) ? request.path.slice(basePath.length) : request.path },
    userAgent: normalized(String(request.headers['user-agent'] ?? ''), [[cliVersion, '<version>']]),
    headers,
    requestFields: Object.keys(request.body).sort(),
    env: envLabels(request.body),
    tools: normalized((request.body.tools ?? []).map(toolOf), replacements),
  }
}

function setDiff(label, before, after) {
  return [
    ...after.filter(item => !before.includes(item)).map(item => `${label} added: ${item}`),
    ...before.filter(item => !after.includes(item)).map(item => `${label} removed: ${item}`),
  ]
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** `same`, `changed` with one line per difference, or `rebaseline` when the models differ. */
export function compareFingerprints(baseline, current) {
  if (baseline.model !== current.model) {
    return { kind: 'rebaseline', lines: [`baseline model ${baseline.model} is not in the official free list; captured with ${current.model}`] }
  }
  const lines = []
  if (baseline.endpoint.baseUrl !== current.endpoint.baseUrl) lines.push(`endpoint base URL: ${baseline.endpoint.baseUrl} -> ${current.endpoint.baseUrl}`)
  if (baseline.endpoint.path !== current.endpoint.path) lines.push(`endpoint path: ${baseline.endpoint.path} -> ${current.endpoint.path}`)
  if (baseline.userAgent !== current.userAgent) lines.push(`User-Agent form: ${baseline.userAgent} -> ${current.userAgent}`)
  lines.push(...setDiff('header', baseline.headers, current.headers))
  lines.push(...setDiff('request field', baseline.requestFields, current.requestFields))
  lines.push(...setDiff('env field', baseline.env, current.env))
  const names = tools => tools.map(tool => tool.name)
  lines.push(...setDiff('tool', names(baseline.tools), names(current.tools)))
  for (const tool of current.tools) {
    const old = baseline.tools.find(candidate => candidate.name === tool.name)
    if (!old) continue
    if (old.description !== tool.description) lines.push(`tool ${tool.name}: description changed`)
    if (!same(old.parameters, tool.parameters)) lines.push(`tool ${tool.name}: parameters changed`)
  }
  const kept = names(current.tools).filter(name => names(baseline.tools).includes(name))
  if (!same(kept, names(baseline.tools).filter(name => kept.includes(name)))) lines.push(`tool order changed: ${kept.join(' ')}`)
  return { kind: lines.length ? 'changed' : 'same', lines }
}
