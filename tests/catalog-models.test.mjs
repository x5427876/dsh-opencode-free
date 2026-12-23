import assert from 'node:assert/strict'
import test from 'node:test'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { fetchOfficialList, parseOfficialList } from '../src/catalog-list.ts'
import {
  channelFor,
  derive,
  modelCapability,
  thinkingLevelMapFor,
  topThinkingLevel,
} from '../src/catalog-models.ts'
import {
  DERIVED,
  FREE_IDS,
  chat,
  entryFor,
  fakeResponse,
  ids,
  listBody,
  officialEntries,
  price,
  scriptedFetch,
  template,
} from './catalog-fixtures.mjs'

// ── T1 derivation ───────────────────────────────────────────────────────────

test('derive offers the free chat entries, in id order, and nothing else', () => {
  const { candidates } = derive(officialEntries(), { template: template() })
  assert.deepEqual(ids(candidates), DERIVED, 'sorted here, at the one place the list is born')
  for (const id of ['gpt-6-astra', 'embed-free', 'unpriced-chat']) {
    assert.ok(!ids(candidates).includes(id), `${id} must not be offered`)
  }
})

test('derive skips malformed entries and repeated ids instead of throwing', () => {
  const { candidates } = derive([null, 7, 'x', [], { type: 'chat', cost: price() }, chat('a'), chat('a'), chat('b')], {
    template: template(),
  })
  assert.deepEqual(ids(candidates), ['a', 'b'])
  assert.equal(candidates[0].name, 'a', 'name falls back to the id')
})

test('GUARD: the list body itself never derives into a catalogue', () => {
  // `derive` takes ENTRIES. Handing it the answer — `{ data: [...] }` — must
  // produce nothing rather than a model named after a wrapper key.
  assert.deepEqual(derive([listBody()], { template: template() }).candidates, [])
  assert.equal(derive(parseOfficialList(listBody()).free, { template: template() }).candidates.length, FREE_IDS.length)
})

test('GUARD: fetchOfficialList output feeds derive directly from a real-shaped answer', async () => {
  const result = await fetchOfficialList({ fetchImpl: scriptedFetch([fakeResponse({ body: listBody() })]) })
  assert.equal(result.kind, 'ok')
  const { candidates } = derive(result.list.free, { template: template() })
  assert.deepEqual(ids(candidates), DERIVED)
})

test('channelFor reads the channel the entry itself declares', () => {
  assert.equal(channelFor({ id: 'x', api: { 'chat-completions': {} } }), 'openai-completions')
  assert.equal(channelFor({ id: 'x', api: { responses: {} } }), 'openai-responses')
})

test('channelFor prefers the entry, then the pi-ai builtin table, then completions', () => {
  const known = new Map([['big-pickle', 'openai-responses']])
  assert.equal(
    channelFor({ id: 'big-pickle', api: { 'chat-completions': {} } }, known),
    'openai-completions',
    "the upstream's own statement outranks the table",
  )
  assert.equal(channelFor({ id: 'big-pickle' }, known), 'openai-responses', 'no declaration: the table')
  assert.equal(channelFor({ id: 'unknown' }, known), 'openai-completions', 'nothing known: opencode is openai-compatible')
  assert.equal(channelFor({ id: 'x' }), 'openai-completions')
  assert.equal(channelFor({ id: 'x', api: [] }), 'openai-completions', 'an array is not an api object')
  assert.equal(channelFor({ id: 'x', api: 'nonsense' }), 'openai-completions')
})

test('channelFor agrees with the opencode models pi-ai actually lists', () => {
  // Ground truth is the pi-ai builtin table read from node_modules, so every id
  // is asserted present in it first: an id the table no longer has falls through
  // to the provider default, which could yield the same channel and keep this
  // passing while proving nothing.
  const table = new Map(getBuiltinModels('opencode').map((m) => [m.id, m.api]))
  const truth = {
    'big-pickle': 'openai-completions',
    'deepseek-v4.1-flash-free': 'openai-completions',
    'mimo-v2.6-flash-free': 'openai-completions',
    'hy4-flash-free': 'openai-completions',
    'nemotron-3.5-lightning-free': 'openai-completions',
    'muse-spark-1.3': 'openai-responses',
    'subq-savant-1.4-free': 'openai-responses',
  }
  for (const [id, expected] of Object.entries(truth)) {
    assert.equal(table.get(id), expected, `${id} is still in pi-ai's table with that channel`)
    assert.equal(channelFor({ id }, table), expected, `${id} through the table`)
  }
  // And the entries that DO declare it say the same thing the table does.
  const declared = {
    'big-pickle': 'openai-completions',
    'ling-3.0-flash-fin-free': 'openai-completions',
    'muse-spark-1.3-contributor-free': 'openai-responses',
  }
  for (const [id, expected] of Object.entries(declared)) {
    assert.equal(channelFor(entryFor(id)), expected, `${id} through its own declaration`)
  }
})

// ── capability alignment (the official list is the source for all four) ─────

/**
 * pi-ai's own reader, used as the oracle: these tests assert the LEVELS A HOST
 * WILL OFFER, not just the shape of the map we hand it. The two differ —
 * `xhigh`/`max` are opt-in (absent ⇒ not offered) while the lower levels are
 * offered unless explicitly nulled — and getting that backwards is exactly the
 * bug this alignment fixes.
 */
const { getSupportedThinkingLevels, clampThinkingLevel } = await import('@earendil-works/pi-ai')

const effort = (...values) => ({ capabilities: { reasoning: { effort: values } } })

test('thinkingLevelMapFor maps the published effort levels and nulls the rest', () => {
  // space-bunny-free. `off` stays absent (offered): the placeholder effort that
  // would otherwise reach the wire is stripped by the plugin's onPayload guard
  // instead (see the GUARD test in compatibility.test.mjs).
  assert.deepEqual(thinkingLevelMapFor(effort('low', 'medium', 'high', 'xhigh', 'max')), {
    minimal: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  })
  // muse-spark: no `max`, so it must not be offered.
  assert.deepEqual(thinkingLevelMapFor(effort('minimal', 'low', 'medium', 'high', 'xhigh')), {
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
  })
  assert.equal(Object.prototype.hasOwnProperty.call(thinkingLevelMapFor(effort('low')), 'off'), false)
})

test('thinkingLevelMapFor ignores a published `none`, which pi-ai has no level for', () => {
  const map = thinkingLevelMapFor(effort('none', 'low', 'high'))
  assert.deepEqual(map, { minimal: null, low: 'low', medium: null, high: 'high' })
  assert.equal(Object.prototype.hasOwnProperty.call(map, 'none'), false)
  assert.equal(thinkingLevelMapFor(effort('none')), undefined, '`none` alone is not a level list')
})

test('thinkingLevelMapFor claims nothing when the list publishes no levels', () => {
  // Guessing would offer levels upstream rejects, which the host reports as
  // UNSUPPORTED_REASONING_EFFORT rather than clamping.
  assert.equal(thinkingLevelMapFor({}), undefined)
  assert.equal(thinkingLevelMapFor({ capabilities: {} }), undefined)
  assert.equal(thinkingLevelMapFor({ capabilities: { reasoning: {} } }), undefined)
  assert.equal(thinkingLevelMapFor({ capabilities: { reasoning: { supported: true } } }), undefined)
  assert.equal(thinkingLevelMapFor(effort()), undefined)
  assert.equal(thinkingLevelMapFor({ capabilities: { reasoning: { effort: 'high' } } }), undefined)
  assert.equal(thinkingLevelMapFor(effort('turbo', 7, null)), undefined)
  // Levels pi-ai does not know cannot be expressed, so a list of only those
  // makes no claim rather than producing an empty map.
  assert.equal(thinkingLevelMapFor(effort('turbo')), undefined)
})

test('the levels a host offers follow the list, per model', () => {
  // The map each entry produces, read back through pi-ai's own filter.
  const of = (id) =>
    getSupportedThinkingLevels({
      id,
      reasoning: true,
      thinkingLevelMap: thinkingLevelMapFor(entryFor(id)),
    })
  assert.deepEqual(of('space-bunny-free'), ['off', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(of('muse-spark-1.3-contributor-free'), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
  // No published list: pi-ai's default set.
  assert.deepEqual(of('big-pickle'), ['off', 'minimal', 'low', 'medium', 'high'])
  assert.deepEqual(of('ling-3.0-flash-fin-free'), ['off', 'minimal', 'low', 'medium', 'high'])
  // The derived records themselves carry the same maps.
  const derived = derive(officialEntries(), { template: template(), knownApis: new Map() })
  const spark = derived.candidates.find((m) => m.id === 'muse-spark-1.3-contributor-free')
  assert.deepEqual(getSupportedThinkingLevels(spark), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
})

test('GUARD: "off" is offered but never reaches the wire', () => {
  // pi-ai's responses transport renders an unoffered default as
  // `reasoning: { effort: "none" }` and an explicit "off" as `effort: "off"` —
  // two values neither pi-ai's own builtin records nor OpenCode ever send.
  // Keeping "off" offered is only safe because the plugin's onPayload guard
  // strips exactly those placeholders (see compatibility.test.mjs); this pins
  // the precondition that makes the guard necessary.
  const spark = derive(officialEntries(), { template: template(), knownApis: new Map() }).candidates.find(
    (m) => m.id === 'muse-spark-1.3-contributor-free',
  )
  assert.equal(getSupportedThinkingLevels(spark).includes('off'), true, 'off is offered')
  assert.equal(Object.prototype.hasOwnProperty.call(spark.thinkingLevelMap ?? {}, 'off'), false)
})

test('GUARD: the muse-spark xhigh default is not silently clamped away', () => {
  // The plugin asks for `xhigh` on muse-spark (zen-provider streamSimple). With
  // no thinkingLevelMap, pi-ai's supported set tops out at `high` and the
  // request was quietly downgraded — the model never got the effort it was
  // asked for. Aligning the map from the list is what fixes it.
  const { candidates } = derive(officialEntries(), { template: template(), knownApis: new Map() })
  const spark = candidates.find((m) => m.id === 'muse-spark-1.3-contributor-free')
  assert.equal(clampThinkingLevel(spark, 'xhigh'), 'xhigh', 'the requested level survives')
  const bunny = candidates.find((m) => m.id === 'space-bunny-free')
  assert.equal(clampThinkingLevel(bunny, 'max'), 'max', 'a published opt-in level is reachable')
  // A level the model does not publish clamps DOWN rather than being offered.
  assert.equal(getSupportedThinkingLevels(bunny).includes('minimal'), false)
})

test('a derived record carries all four capabilities from the list', () => {
  const { candidates } = derive(officialEntries(), { template: template(), knownApis: new Map() })
  const bunny = candidates.find((m) => m.id === 'space-bunny-free')
  // modalities.input: pi-ai knows text/image only. `image/png` counts as image;
  // video is dropped rather than passed through as a capability the transport
  // cannot honour.
  assert.deepEqual(bunny.input, ['text', 'image'])
  assert.equal(bunny.contextWindow, 1048576, 'limit.context')
  assert.equal(bunny.maxTokens, 524288, 'limit.output')
  assert.equal(bunny.reasoning, true, 'capabilities.reasoning.supported')
  // A model with no image support must not inherit the template's.
  const pickle = candidates.find((m) => m.id === 'big-pickle')
  assert.deepEqual(pickle.input, ['text'], 'text-only stays text-only')
  assert.equal(pickle.contextWindow, 200000)
  assert.equal(pickle.maxTokens, 32000)
  // An entry that publishes nothing falls back to the template per field.
  const bare = derive([chat('bare-free')], { template: template() }).candidates[0]
  assert.equal(bare.contextWindow, template().contextWindow)
  assert.equal(bare.maxTokens, template().maxTokens)
  assert.deepEqual(bare.input, template().input)
  assert.equal(bare.reasoning, template().reasoning)
  // The template's level map is never inherited: it belongs to another model.
  assert.equal(bare.thinkingLevelMap, undefined)
})

test('derive reads reasoning support as declared, in both directions', () => {
  const entry = (supported) => chat('r', { capabilities: { reasoning: { supported } } })
  assert.equal(derive([entry(false)], { template: template() }).candidates[0].reasoning, false)
  assert.equal(derive([entry(true)], { template: template() }).candidates[0].reasoning, true)
  assert.equal(
    derive([entry('yes')], { template: template() }).candidates[0].reasoning,
    template().reasoning,
    'a non-boolean is not a declaration',
  )
})

// ── capability cards (what the detail-page panel renders per row) ──────────

test('topThinkingLevel reads the strongest published level, nothing else', () => {
  // The map's string entries ARE the published levels (identity values); null
  // entries and a missing map mean "no badge", not a default.
  assert.equal(
    topThinkingLevel({ id: 'x', thinkingLevelMap: { minimal: null, low: 'low', max: 'max' } }),
    'max',
  )
  assert.equal(topThinkingLevel({ id: 'x', thinkingLevelMap: { off: null, minimal: 'minimal' } }), 'minimal')
  assert.equal(topThinkingLevel({ id: 'x', thinkingLevelMap: { minimal: null, low: null } }), null)
  assert.equal(topThinkingLevel({ id: 'x', thinkingLevelMap: undefined }), null)
  assert.equal(topThinkingLevel({ id: 'x' }), null)
  assert.equal(topThinkingLevel({ id: 'x', thinkingLevelMap: { off: 'off' } }), null, 'off is never a badge')
})

test('modelCapability projects image and top level per record', () => {
  const { candidates } = derive(officialEntries(), { template: template(), knownApis: new Map() })
  const card = (id) => modelCapability(candidates.find((m) => m.id === id))
  assert.deepEqual(card('space-bunny-free'), { id: 'space-bunny-free', image: true, thinking: 'max' })
  assert.deepEqual(card('muse-spark-1.3-contributor-free'), {
    id: 'muse-spark-1.3-contributor-free',
    image: true,
    thinking: 'xhigh',
  })
  // `ling` publishes neither modalities nor levels, so it inherits the
  // template's text+image input. A badge rendered from that record is faithful
  // to the record; the record itself is a guess for undeclared fields, which is
  // what the template is for.
  assert.deepEqual(card('ling-3.0-flash-fin-free'), {
    id: 'ling-3.0-flash-fin-free',
    image: true,
    thinking: null,
  })
  assert.deepEqual(card('big-pickle'), { id: 'big-pickle', image: false, thinking: null })
})

test('derive maps published limits and falls back per missing field', () => {
  const { candidates } = derive(officialEntries(), { template: template() })
  const bunny = candidates.find((m) => m.id === 'space-bunny-free')
  assert.equal(bunny.contextWindow, 1048576)
  assert.equal(bunny.maxTokens, 524288)
  // ling publishes no limit at all -> template values
  const ling = candidates.find((m) => m.id === 'ling-3.0-flash-fin-free')
  assert.equal(ling.contextWindow, 200000)
  assert.equal(ling.maxTokens, 32000)
  assert.equal(ling.name, 'Ling 3.0 Flash Fin Free')
  // A non-positive or non-numeric limit is not a limit.
  const odd = derive([chat('odd', { limit: { context: 0, output: 'big' } })], { template: template() }).candidates[0]
  assert.equal(odd.contextWindow, template().contextWindow)
  assert.equal(odd.maxTokens, template().maxTokens)
})

test('derive keeps only text/image modalities and falls back when none survive', () => {
  const { candidates } = derive(officialEntries(), { template: template() })
  const bunny = candidates.find((m) => m.id === 'space-bunny-free')
  assert.deepEqual(bunny.input, ['text', 'image'], 'audio/video are not pi-ai input kinds')
  const ling = candidates.find((m) => m.id === 'ling-3.0-flash-fin-free')
  assert.deepEqual(ling.input, ['text', 'image'], 'no modalities -> template input')
  const onlyVideo = derive([chat('v', { modalities: { input: ['video/mp4'] } })], { template: template() })
  assert.deepEqual(onlyVideo.candidates[0].input, ['text', 'image'], 'nothing usable -> template input')
})

test('derive inherits identity and zeroes cost on every candidate', () => {
  const { candidates } = derive(officialEntries(), { template: template() })
  for (const model of candidates) {
    assert.equal(model.provider, 'opencode-zen-free')
    assert.equal(model.baseUrl, 'https://opencode.ai/zen/v1')
    assert.equal(model.headers['x-opencode-client'], 'cli')
    assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  }
})

test('derive drops transport-specific compat when the channel changes', () => {
  const { candidates } = derive(officialEntries(), { template: template() })
  const completions = candidates.find((m) => m.id === 'big-pickle')
  assert.ok(completions.compat, 'same channel keeps the known-good overrides')
  const responses = candidates.find((m) => m.id === 'muse-spark-1.3-contributor-free')
  assert.equal(responses.api, 'openai-responses')
  assert.equal(responses.compat, undefined, "the template's completions compat must not leak onto responses")
})

test('derive sets reasoning_content passback when the entry declares that field', () => {
  const { candidates } = derive(officialEntries(), { template: template() })
  for (const id of ['big-pickle', 'space-bunny-free']) {
    const model = candidates.find((m) => m.id === id)
    assert.equal(model.compat?.requiresReasoningContentOnAssistantMessages, true, `${id} requires passback`)
    assert.equal(model.compat.supportsStore, false, 'and keeps the known-good overrides')
  }
})

test('derive omits reasoning_content passback when the entry declares no such field', () => {
  const { candidates } = derive(officialEntries(), { template: template() })
  const plain = candidates.find((m) => m.id === 'ling-3.0-flash-fin-free')
  assert.deepEqual(plain.compat, template().compat, 'without the field the template compat is inherited unchanged')
})

test('derive ignores reasoning fields that are not reasoning_content', () => {
  const free = (id, api) => chat(id, { api })
  const entries = [
    // A different wire field: the reasoning_content passback would be the wrong instruction.
    free('foreign-field-free', { 'chat-completions': { compatibility: { reasoning_field: 'reasoning_details' } } }),
    // No field named at all.
    free('no-field-free', { 'chat-completions': { compatibility: {} } }),
    // Not an object where an object is expected.
    free('bare-flag-free', { 'chat-completions': true }),
    free('array-api-free', []),
  ]
  for (const model of derive(entries, { template: template() }).candidates) {
    assert.equal(model.api, 'openai-completions', `${model.id} stays on completions`)
    assert.equal(model.compat.requiresReasoningContentOnAssistantMessages, undefined, `${model.id} takes no passback`)
  }
})
