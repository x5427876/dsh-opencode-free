import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCatalog } from '../src/catalog.ts'

/**
 * Fixtures reproduce the shape of Zen's official model list
 * (`GET /inference/v1/models`, read 2026-10-30): `{ data: [...] }` whose entries
 * carry `type`, `cost.text.{input,output}.price`, `limit`, `modalities`,
 * `capabilities.reasoning` and an `api` object keyed by the endpoint the model
 * is served on. The real list has 78 entries, 8 of them free chat models; the
 * set below keeps one of every case the plugin has to tell apart.
 */
export const price = (input = 0, output = 0) => ({ text: { input: { price: input }, output: { price: output } } })

export const chat = (id, over = {}) => ({ id, name: id, type: 'chat', cost: price(), ...over })

export const officialEntries = () => [
  // free, completions, reasoning_content passback, text only
  chat('big-pickle', {
    name: 'Big Pickle',
    limit: { context: 200000, output: 32000 },
    modalities: { input: ['text'], output: ['text'] },
    capabilities: { reasoning: { supported: true } },
    api: { 'chat-completions': { compatibility: { reasoning_field: 'reasoning_content' } } },
  }),
  // free, completions, publishes nothing else
  chat('ling-3.0-flash-fin-free', { name: 'Ling 3.0 Flash Fin Free', api: { 'chat-completions': {} } }),
  // free, responses, effort levels including the `none` pi-ai has no name for
  chat('muse-spark-1.3-contributor-free', {
    name: 'Muse Spark 1.3 Free',
    limit: { context: 1048576, output: 32768 },
    capabilities: {
      reasoning: { supported: true, effort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
    },
    api: { responses: {} },
  }),
  chat('muse-spark-1.2-contributor-free', {
    name: 'Muse Spark 1.2 Free',
    capabilities: { reasoning: { supported: true, effort: ['minimal', 'low', 'medium', 'high', 'xhigh'] } },
    api: { responses: {} },
  }),
  chat('deepseek-v4-flash-free', {
    name: 'DeepSeek V4 Flash Free',
    limit: { context: 200000, output: 128000 },
    api: { 'chat-completions': {} },
  }),
  // free, image MIME and a video type pi-ai cannot carry, top level `max`
  chat('space-bunny-free', {
    name: 'Space Bunny Free',
    limit: { context: 1048576, input: 524288, output: 524288 },
    modalities: { input: ['text', 'image/png', 'video/mp4'], output: ['text'] },
    capabilities: { reasoning: { supported: true, effort: ['low', 'medium', 'high', 'xhigh', 'max'] } },
    api: { 'chat-completions': { compatibility: { reasoning_field: 'reasoning_content' } } },
  }),
  // never offered: paid, not conversational, cost unreadable
  chat('gpt-6-astra', { name: 'GPT 6 Astra', cost: price(1.25, 10) }),
  { id: 'embed-free', name: 'Embed Free', type: 'embedding', cost: price() },
  { id: 'unpriced-chat', name: 'Unpriced Chat', type: 'chat' },
]

export const FREE_IDS = [
  'big-pickle',
  'ling-3.0-flash-fin-free',
  'muse-spark-1.3-contributor-free',
  'muse-spark-1.2-contributor-free',
  'deepseek-v4-flash-free',
  'space-bunny-free',
]

export const DERIVED = FREE_IDS.slice().sort()

export const entryFor = (id) => officialEntries().find((entry) => entry.id === id)

export const listBody = (entries = officialEntries()) => ({ object: 'list', data: entries })

/** The identity-mapped pi-ai record every derived model inherits from. */
export const template = () => ({
  id: 'template-model',
  name: 'Template',
  api: 'openai-completions',
  provider: 'opencode-zen-free',
  baseUrl: 'https://opencode.ai/zen/v1',
  reasoning: true,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000,
  maxTokens: 32000,
  headers: { 'User-Agent': 'opencode/1.18.31', 'x-opencode-client': 'cli' },
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsStrictMode: true,
    maxTokensField: 'max_tokens',
  },
})

export const ids = (models) => models.map((m) => m.id)
export const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * The warm start is deliberately fire-and-forget (a container must answer
 * synchronously), so how many turns a `readFile` takes is not a contract.
 * Poll for the condition instead of betting on a tick count.
 */
export async function waitFor(predicate, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (predicate()) return true
    await tick()
  }
  return false
}

export function fakeResponse({ status = 200, body = {} } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }
}

/** One scripted answer per call, in order; a call past the script throws. */
export function scriptedFetch(responses) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, headers: init.headers })
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra fetch')
    if (typeof next === 'function') return next(init)
    return next
  }
  impl.calls = calls
  return impl
}

/**
 * Answers every call with the list `source()` returns right now, so a test can
 * change what Zen publishes between two reads without scripting each one.
 */
export function listFetch(source = officialEntries) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, headers: init.headers })
    return fakeResponse({ body: listBody(source()) })
  }
  impl.calls = calls
  return impl
}

export async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-test-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── T3 state container ──────────────────────────────────────────────────────

export function catalogWith({ dir, fetchImpl, clock = { t: 1_000_000 }, ttlMs, probe, hidden } = {}) {
  return createCatalog({
    template: template(),
    knownApis: new Map(),
    cachePath: join(dir, 'catalog.json'),
    fetchImpl,
    now: () => clock.t,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(probe === undefined ? {} : { probe }),
    ...(hidden === undefined ? {} : { hidden }),
  })
}

// ── T4 availability probe (model-probe D2–D6) ───────────────────────────────

/** The verdict text `probeModel` produces, kept out of the assertions below. */
export const DEAD = (status) => ({ kind: 'dead', reason: `probe says gone (HTTP ${status})` })

/**
 * A prober that records call order and never overlaps. The round spends a
 * shared anonymous-quota bucket, so "sequential" is a cost property rather
 * than a style choice — which is why it is asserted and not assumed.
 */
export function recordingProber(verdicts = {}) {
  const calls = []
  let inFlight = 0
  let overlapped = false
  const probe = async (model) => {
    calls.push(model.id)
    inFlight += 1
    if (inFlight > 1) overlapped = true
    await tick()
    inFlight -= 1
    return verdicts[model.id] ?? { kind: 'ok' }
  }
  probe.calls = calls
  probe.overlapped = () => overlapped
  return probe
}

/** A catalogue carrying the real derived set, ready to probe. */
export async function probedCatalog(dir, probe, clock = { t: 1_000_000 }) {
  const catalog = catalogWith({
    dir,
    clock,
    fetchImpl: listFetch(),
    probe,
  })
  await catalog.forceRefresh()
  return catalog
}
