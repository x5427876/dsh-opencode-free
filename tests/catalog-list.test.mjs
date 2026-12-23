import assert from 'node:assert/strict'
import test from 'node:test'
import { costClassOf, fetchOfficialList, isFree, parseOfficialList } from '../src/catalog-list.ts'
import { BASE_URL, OPENCODE_USER_AGENT } from '../src/zen-identity.ts'
import { FREE_IDS, chat, fakeResponse, ids, listBody, price, scriptedFetch } from './catalog-fixtures.mjs'

// ── the free rule and the list parser ───────────────────────────────────────

test('isFree accepts only a conversational entry whose every declared price is zero', () => {
  assert.equal(isFree(chat('a')), true)
  assert.equal(isFree(chat('a', { cost: price(0, 1) })), false)
  assert.equal(isFree(chat('a', { cost: price(1, 0) })), false)
  assert.equal(isFree({ id: 'a', type: 'embedding', cost: price() }), false, 'only conversational entries')
  assert.equal(isFree({ id: 'a', type: 'chat' }), false, 'no cost proves nothing')
  assert.equal(isFree(chat('a', { cost: {} })), false)
  assert.equal(isFree(chat('a', { cost: null })), false)
})

test('costClassOf reads every declared dimension and never guesses an unreadable one', () => {
  const withCache = (inputCache, outputCache) => ({
    cost: {
      text: {
        input: { price: 0, ...(inputCache === undefined ? {} : { cache: inputCache }) },
        output: { price: 0, ...(outputCache === undefined ? {} : { cache: outputCache }) },
      },
    },
  })
  assert.equal(costClassOf(chat('a')), 'free')
  assert.equal(costClassOf(chat('a', { cost: price(0, 0.5) })), 'paid')
  // A declared cache price counts: free means EVERY declared dimension is zero.
  assert.equal(costClassOf(withCache({ read: 0, write: 0 })), 'free', 'declared and zero is still free')
  assert.equal(costClassOf(withCache({ read: 0.1, write: 0 })), 'paid', 'a paid cache read is a price')
  assert.equal(costClassOf(withCache(undefined, { write: 2 })), 'paid', 'on the output side too')
  // Anything that is not a readable non-negative number is unreadable, not zero.
  for (const bad of [
    {},
    { text: {} },
    { text: { input: { price: 0 } } },
    { text: { input: { price: 0 }, output: { price: '0' } } },
    { text: { input: { price: -1 }, output: { price: 0 } } },
    { text: { input: { price: Number.NaN }, output: { price: 0 } } },
    { text: { input: 0, output: 0 } },
  ]) {
    assert.equal(costClassOf({ cost: bad }), 'unparseable', JSON.stringify(bad))
  }
  assert.equal(costClassOf(withCache('free')), 'unparseable', 'a cache that is not an object')
  assert.equal(costClassOf(withCache({ read: 'free' })), 'unparseable', 'a cache price that is not a number')
  assert.equal(costClassOf({}), 'unparseable')
})

test('parseOfficialList keeps the free chat entries in published order and counts what it cannot read', () => {
  const list = parseOfficialList(listBody())
  assert.deepEqual(ids(list.free), FREE_IDS, 'published order, free chat entries only')
  assert.equal(list.unclassified, 1, 'one chat entry has no readable cost; it is counted, not offered')
  assert.ok(!ids(list.free).includes('unpriced-chat'), 'an unreadable cost is never guessed free')
  assert.ok(!ids(list.free).includes('gpt-6-astra'), 'a paid model is not offered')
  assert.ok(!ids(list.free).includes('embed-free'), 'a free embedding model is not a chat model')
})

test('parseOfficialList says "could not tell" for anything that is not a usable list', () => {
  for (const body of [null, undefined, 'text', 42, [], {}, { data: 'nope' }, { data: {} }, { models: [] }]) {
    assert.equal(parseOfficialList(body), null, JSON.stringify(body))
  }
  assert.equal(parseOfficialList({ data: [] }), null, 'an empty list is not an answer')
  assert.equal(parseOfficialList({ data: [null, 1, 'x', [], {}] }), null, 'nothing with an id is not a list')
  // A renamed price field makes every entry unreadable. That is a changed
  // shape, not a withdrawal of every model, so it must not empty the picker.
  assert.equal(
    parseOfficialList({
      data: [
        { id: 'a', type: 'chat', cost: { text: { input: { amount: 0 }, output: { amount: 0 } } } },
        { id: 'b', type: 'chat', cost: { text: { input: { amount: 0 }, output: { amount: 0 } } } },
      ],
    }),
    null,
    'not one entry has a readable cost',
  )
})

test('parseOfficialList accepts a well-formed list that names no free model', () => {
  const list = parseOfficialList({ data: [chat('paid-a', { cost: price(1, 2) }), chat('paid-b', { cost: price(3, 4) })] })
  assert.deepEqual(list, { free: [], unclassified: 0 }, 'zero free models is the answer, not a failure')
})

test('parseOfficialList skips malformed and duplicate entries instead of throwing', () => {
  const list = parseOfficialList({
    data: [null, 7, 'x', [], { type: 'chat', cost: price() }, { id: '', type: 'chat', cost: price() }, chat('a'), chat('a'), chat('b')],
  })
  assert.deepEqual(ids(list.free), ['a', 'b'], 'entries without an id are skipped and a repeated id counts once')
  assert.equal(list.unclassified, 0)
})

// ── fetch ───────────────────────────────────────────────────────────────────

test('fetchOfficialList returns the parsed list and sends the free tier request', async () => {
  const fetchImpl = scriptedFetch([fakeResponse({ body: listBody() })])
  const result = await fetchOfficialList({ fetchImpl })
  assert.equal(result.kind, 'ok')
  assert.deepEqual(ids(result.list.free), FREE_IDS)
  assert.equal(result.list.unclassified, 1)
  const [call] = fetchImpl.calls
  assert.equal(call.url, `${BASE_URL}/models`)
  assert.equal(call.headers.Authorization, 'Bearer public', 'the anonymous key the free tier requires')
  assert.equal(call.headers['User-Agent'], OPENCODE_USER_AGENT)
  assert.equal(call.headers['x-opencode-client'], 'cli')
})

test('fetchOfficialList uses the request it is given', async () => {
  const fetchImpl = scriptedFetch([fakeResponse({ body: listBody() })])
  await fetchOfficialList({
    fetchImpl,
    request: { url: 'https://example.test/models', headers: { Authorization: 'Bearer k' } },
  })
  assert.equal(fetchImpl.calls[0].url, 'https://example.test/models')
  assert.deepEqual(fetchImpl.calls[0].headers, { Authorization: 'Bearer k' })
})

test('fetchOfficialList reports http, malformed, unrecognised and oversize as failed', async () => {
  const cases = [
    [fakeResponse({ status: 500 }), 'http 500'],
    [fakeResponse({ status: 429 }), 'http 429'],
    [fakeResponse({ body: 'not json at all' }), 'malformed response body'],
    [fakeResponse({ body: '[]' }), 'unrecognised model list'],
    [fakeResponse({ body: { data: [] } }), 'unrecognised model list'],
    [fakeResponse({ body: { anthropic: {} } }), 'unrecognised model list'],
  ]
  for (const [response, reason] of cases) {
    const result = await fetchOfficialList({ fetchImpl: scriptedFetch([response]) })
    assert.equal(result.kind, 'failed', reason)
    assert.equal(result.reason, reason)
  }
  const oversize = await fetchOfficialList({
    fetchImpl: scriptedFetch([fakeResponse({ body: listBody() })]),
    maxBytes: 10,
  })
  assert.deepEqual(oversize, { kind: 'failed', reason: 'response too large' })
})

test('fetchOfficialList classifies a timeout and never throws', async () => {
  const aborted = () => {
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  }
  assert.deepEqual(await fetchOfficialList({ fetchImpl: scriptedFetch([aborted]) }), {
    kind: 'failed',
    reason: 'timeout',
  })
  const offline = await fetchOfficialList({
    fetchImpl: scriptedFetch([
      () => {
        throw new Error('getaddrinfo ENOTFOUND')
      },
    ]),
  })
  assert.deepEqual(offline, { kind: 'failed', reason: 'getaddrinfo ENOTFOUND' })
})
