import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { CACHE_VERSION, writeCacheAtomic } from '../src/catalog-cache.ts'
import { parseOfficialList } from '../src/catalog-list.ts'
import { catalogueIsStale, effectiveList } from '../src/catalog-state.ts'
import { CATALOG_TTL_MS } from '../src/catalog.ts'
import { BASE_URL } from '../src/zen-identity.ts'
import {
  DEAD,
  DERIVED,
  FREE_IDS,
  catalogWith,
  chat,
  fakeResponse,
  ids,
  listBody,
  listFetch,
  officialEntries,
  price,
  probedCatalog,
  recordingProber,
  scriptedFetch,
  template,
  tick,
  waitFor,
  withTempDir,
} from './catalog-fixtures.mjs'

test('capabilities ride alongside visible, same ids in the same order', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber({ 'deepseek-v4-flash-free': DEAD(404) })
    const catalog = await probedCatalog(dir, probe)
    await catalog.forceProbes()
    const state = catalog.current()
    assert.deepEqual(
      state.capabilities.map((c) => c.id),
      state.visible,
      'every visible id has exactly one card, in order',
    )
    const bunny = state.capabilities.find((c) => c.id === 'space-bunny-free')
    assert.equal(bunny.image, true)
    assert.equal(bunny.thinking, 'max')
    // Cards carry names and booleans only — never the full records.
    for (const card of state.capabilities) {
      assert.deepEqual(Object.keys(card).sort(), ['id', 'image', 'thinking'])
    }
  })
})

test('a cold container is empty: there is no offline floor to show instead', async () => {
  await withTempDir(async (dir) => {
    const catalog = catalogWith({ dir, fetchImpl: scriptedFetch([]) })
    const state = catalog.current()
    assert.equal(state.source, 'none')
    assert.deepEqual(state.models, [])
    assert.deepEqual(state.visible, [])
    assert.deepEqual(state.capabilities, [])
    assert.equal(state.updatedAt, 0)
    assert.equal(state.unclassified, 0)
    assert.equal(state.refreshing, false)
    assert.deepEqual(catalog.effectiveModels(), [])
  })
})

test('forceRefresh adopts the free entries and reports where they came from', async () => {
  await withTempDir(async (dir) => {
    const fetchImpl = listFetch()
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, fetchImpl, clock })
    await catalog.forceRefresh()
    const state = catalog.current()
    assert.equal(state.source, 'official')
    assert.deepEqual(state.visible, DERIVED)
    assert.deepEqual(ids(state.models), DERIVED)
    assert.equal(state.updatedAt, clock.t)
    assert.equal(state.unclassified, 1, 'the chat entry with no readable cost is counted')
    assert.equal(fetchImpl.calls.length, 1)
    assert.equal(fetchImpl.calls[0].url, `${BASE_URL}/models`)
  })
})

test('the default freshness window is thirty minutes, and one axis', async () => {
  assert.equal(CATALOG_TTL_MS, 30 * 60_000)
  await withTempDir(async (dir) => {
    const fetchImpl = listFetch()
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, fetchImpl, clock })
    await catalog.forceRefresh()
    clock.t += CATALOG_TTL_MS - 1_000
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 1, 'inside the window: no request')
    clock.t += 2_000
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 2, 'past the window: exactly one request')
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 2, 'and the window starts over')
  })
})

test('ensureFresh honours an explicit ttl', async () => {
  await withTempDir(async (dir) => {
    const fetchImpl = listFetch()
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, fetchImpl, clock, ttlMs: 60_000 })
    await catalog.forceRefresh()
    clock.t += 30_000
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 1, 'still fresh')
    clock.t += 60_000
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 2)
  })
})

test('a cold container is stale by definition, however small the clock', async () => {
  await withTempDir(async (dir) => {
    const fetchImpl = listFetch()
    const catalog = catalogWith({ dir, fetchImpl, clock: { t: 5 } })
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 1, 'never fetched is not "fresh because now is small"')
    assert.equal(catalog.current().source, 'official')
  })
})

test('concurrent ensureFresh and forceRefresh calls share a single in-flight request', async () => {
  await withTempDir(async (dir) => {
    let release
    const held = new Promise((resolve) => {
      release = resolve
    })
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      await held
      return fakeResponse({ body: listBody() })
    }
    const catalog = catalogWith({ dir, fetchImpl })
    const all = Promise.all([
      catalog.ensureFresh(),
      catalog.ensureFresh(),
      catalog.forceRefresh(),
      catalog.forceRefresh(),
    ])
    await tick()
    assert.equal(catalog.current().refreshing, true, 'the snapshot says a refresh is running')
    release()
    await all
    assert.equal(calls, 1, 'one request, not four')
    assert.equal(catalog.current().refreshing, false)
  })
})

test('a failed refresh keeps the held list and does not pretend to be fresh', async () => {
  await withTempDir(async (dir) => {
    const fetchImpl = scriptedFetch([fakeResponse({ body: listBody() }), fakeResponse({ status: 503 })])
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, fetchImpl, clock, ttlMs: 10 })
    await catalog.forceRefresh()
    const before = catalog.current()
    clock.t += 100
    await catalog.ensureFresh()
    const after = catalog.current()
    assert.deepEqual(after.visible, before.visible)
    assert.equal(after.source, 'official')
    assert.equal(after.updatedAt, before.updatedAt, 'a failure does not advance freshness')
    assert.equal(after.unclassified, before.unclassified)
  })
})

test('an answer that is not a usable list is a failure, and leaves list and cache alone', async () => {
  await withTempDir(async (dir) => {
    const unreadable = chat('x', { cost: { text: { input: { amount: 0 }, output: { amount: 0 } } } })
    const answers = [
      fakeResponse({ body: 'not json' }),
      fakeResponse({ body: {} }),
      fakeResponse({ body: { data: [] } }),
      fakeResponse({ body: { data: [unreadable, { ...unreadable, id: 'y' }] } }),
      () => {
        throw new Error('offline')
      },
    ]
    const fetchImpl = scriptedFetch([fakeResponse({ body: listBody() }), ...answers])
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, fetchImpl, clock })
    await catalog.forceRefresh()
    const path = join(dir, 'catalog.json')
    const written = await readFile(path, 'utf8')
    for (let i = 0; i < answers.length; i += 1) {
      clock.t += 1_000
      await catalog.forceRefresh()
      assert.deepEqual(catalog.current().visible, DERIVED, `answer ${i} narrows nothing`)
      assert.equal(catalog.current().updatedAt, 1_000_000, `answer ${i} is not a refresh`)
    }
    assert.equal(await readFile(path, 'utf8'), written, 'and nothing is rewritten to disk')
  })
})

test('a failed first refresh leaves the catalogue empty rather than guessed', async () => {
  await withTempDir(async (dir) => {
    const fetchImpl = scriptedFetch([
      () => {
        throw new Error('offline')
      },
    ])
    const catalog = catalogWith({ dir, fetchImpl })
    await catalog.ensureFresh()
    const state = catalog.current()
    assert.equal(state.source, 'none', 'no list was ever adopted')
    assert.deepEqual(state.models, [])
    assert.deepEqual(state.visible, [])
    assert.equal(state.updatedAt, 0)
  })
})

test('a well-formed answer that names no free model is the answer: the picker empties', async () => {
  await withTempDir(async (dir) => {
    const paidOnly = [chat('paid-a', { cost: price(1, 2) }), chat('paid-b', { cost: price(3, 4) })]
    const fetchImpl = scriptedFetch([
      fakeResponse({ body: listBody() }),
      fakeResponse({ body: { data: paidOnly } }),
    ])
    const catalog = catalogWith({ dir, fetchImpl })
    await catalog.forceRefresh()
    assert.equal(catalog.current().visible.length, FREE_IDS.length)
    await catalog.forceRefresh()
    const state = catalog.current()
    assert.equal(state.source, 'official')
    assert.deepEqual(state.visible, [], 'Zen withdrew every free model; the list says so')
    assert.equal(state.unclassified, 0)
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.deepEqual(onDisk.models, [], 'and that is what is cached')
  })
})

test('unclassified follows the last adopted answer', async () => {
  await withTempDir(async (dir) => {
    const withoutUnpriced = officialEntries().filter((entry) => entry.id !== 'unpriced-chat')
    const fetchImpl = scriptedFetch([
      fakeResponse({ body: listBody() }),
      fakeResponse({ body: listBody(withoutUnpriced) }),
    ])
    const catalog = catalogWith({ dir, fetchImpl })
    await catalog.forceRefresh()
    assert.equal(catalog.current().unclassified, 1)
    await catalog.forceRefresh()
    assert.equal(catalog.current().unclassified, 0, 'a shape that reads again clears the count')
  })
})

test('a sync writes only the free entries, stamped with its own time', async () => {
  await withTempDir(async (dir) => {
    const clock = { t: 1_234_567 }
    const catalog = catalogWith({ dir, fetchImpl: listFetch(), clock })
    await catalog.forceRefresh()
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.deepEqual(Object.keys(onDisk).sort(), ['fetchedAt', 'models', 'version'], 'no verdicts yet, no etag')
    assert.equal(onDisk.version, CACHE_VERSION)
    assert.equal(onDisk.fetchedAt, clock.t)
    assert.deepEqual(ids(onDisk.models), FREE_IDS, 'as published, in published order')
    assert.ok(!JSON.stringify(onDisk).includes('gpt-6-astra'), 'no paid entry is stored')
  })
})

test('a warm cache is adopted on start without touching the network', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'catalog.json')
    await writeCacheAtomic(path, { fetchedAt: 900_000, models: parseOfficialList(listBody()).free })
    const fetchImpl = scriptedFetch([])
    const catalog = catalogWith({ dir, fetchImpl, clock: { t: 1_000_000 }, ttlMs: 600_000 })
    assert.equal(await waitFor(() => catalog.current().source === 'official'), true, 'the warm cache was adopted')
    const state = catalog.current()
    assert.equal(state.updatedAt, 900_000, 'it keeps the time the list was actually fetched')
    assert.deepEqual(state.visible, DERIVED)
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 0, 'a cache inside the window answers without a request')
  })
})

test('a stale warm cache is served at once and revalidated by the first read', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'catalog.json')
    await writeCacheAtomic(path, { fetchedAt: 1, models: parseOfficialList(listBody()).free })
    const withdrawn = officialEntries().filter((entry) => entry.id !== 'space-bunny-free')
    const fetchImpl = scriptedFetch([fakeResponse({ body: listBody(withdrawn) })])
    const catalog = catalogWith({ dir, fetchImpl, clock: { t: 10 * CATALOG_TTL_MS } })
    assert.equal(await waitFor(() => catalog.current().source === 'official'), true)
    assert.ok(catalog.current().visible.includes('space-bunny-free'), 'stale, but better than an empty picker')
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, 1)
    assert.ok(!catalog.current().visible.includes('space-bunny-free'), 'and then the list wins')
  })
})

test('a cache that holds no fetched list is not a catalogue, but keeps its verdicts', async () => {
  await withTempDir(async (dir) => {
    // Two ways to arrive here: a version 1 file, and a version 2 file written
    // by a round whose very first list request failed (fetchedAt 0, models []).
    // Adopting either would empty the picker for the sake of the verdicts.
    const path = join(dir, 'catalog.json')
    const v1 = {
      version: 1,
      etag: '"v1"',
      fetchedAt: 900_000,
      models: { 'big-pickle': { id: 'big-pickle', cost: { input: 0, output: 0 } } },
      probes: { 'big-pickle': { verdict: 'dead', at: 5, swept: true } },
      lastProbeAt: 5,
    }
    const v2 = {
      version: 2,
      fetchedAt: 0,
      models: [],
      probes: { 'big-pickle': { verdict: 'dead', at: 5, swept: true } },
      lastProbeAt: 5,
    }
    for (const [name, record] of [['version 1', v1], ['verdicts only', v2]]) {
      await writeFile(path, JSON.stringify(record), 'utf8')
      const fetchImpl = scriptedFetch([fakeResponse({ body: listBody() })])
      const catalog = catalogWith({ dir, fetchImpl })
      assert.equal(await waitFor(() => catalog.current().probedAt === 5), true, `${name}: the verdicts were read`)
      assert.equal(catalog.current().source, 'none', `${name}: no list yet`)
      assert.deepEqual(catalog.current().visible, [], `${name}: the old dictionary is not offered`)
      await catalog.forceRefresh()
      assert.equal(catalog.current().source, 'official', `${name}: the first refresh fetches`)
      assert.ok(!catalog.current().visible.includes('big-pickle'), `${name}: and the dead verdict still applies`)
      assert.equal(catalog.current().visible.length, FREE_IDS.length - 1)
    }
  })
})

test('a model the list withdraws leaves the picker and returns with its verdict when listed again', async () => {
  await withTempDir(async (dir) => {
    let published = officialEntries()
    const clock = { t: 1_000_000 }
    const probe = recordingProber({ 'deepseek-v4-flash-free': DEAD(404) })
    const catalog = catalogWith({ dir, fetchImpl: listFetch(() => published), clock, probe })
    await catalog.forceRefresh()
    await catalog.forceProbes()
    assert.ok(!catalog.current().visible.includes('deepseek-v4-flash-free'), 'judged dead')
    assert.ok(catalog.current().visible.includes('big-pickle'), 'judged ok')

    // Zen withdraws both from the list.
    published = published.filter((e) => e.id !== 'deepseek-v4-flash-free' && e.id !== 'big-pickle')
    clock.t += 10
    await catalog.forceRefresh()
    const withdrawn = catalog.current()
    assert.ok(!withdrawn.visible.includes('big-pickle'), 'a model the list no longer names is not offered')
    assert.ok(!withdrawn.models.some((m) => m.id === 'big-pickle'), 'nor kept as a candidate')
    const kept = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8')).probes
    assert.equal(kept['deepseek-v4-flash-free'].verdict, 'dead', 'a verdict for a withdrawn model is kept')
    assert.equal(kept['big-pickle'].verdict, 'ok')

    // And back again: no cache deletion, no manual recovery, no new probe.
    published = officialEntries()
    clock.t += 10
    await catalog.forceRefresh()
    const relisted = catalog.current()
    assert.ok(relisted.visible.includes('big-pickle'), 'it reappears')
    assert.ok(!relisted.visible.includes('deepseek-v4-flash-free'), 'and the dead one is still dead')
    assert.equal(probe.calls.filter((id) => id === 'big-pickle').length, 1, 'without being asked again')
  })
})

test('effectiveModels and visible stay the same set after a re-sync', async () => {
  await withTempDir(async (dir) => {
    let published = officialEntries()
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, fetchImpl: listFetch(() => published), clock, ttlMs: 10 })
    await catalog.forceRefresh()
    published = published.filter((e) => e.id === 'big-pickle' || !FREE_IDS.includes(e.id))
    clock.t += 100
    await catalog.ensureFresh()
    const state = catalog.current()
    assert.deepEqual(state.visible, ['big-pickle'])
    assert.deepEqual(ids(catalog.effectiveModels()), state.visible, 'picker and panel read one set')
    assert.ok(!state.models.some((m) => m.id === 'space-bunny-free'), 'a withdrawn model is simply gone')
  })
})

test('the snapshot is a copy, so callers cannot mutate catalogue state', async () => {
  await withTempDir(async (dir) => {
    const catalog = catalogWith({ dir, fetchImpl: listFetch() })
    await catalog.forceRefresh()
    const state = catalog.current()
    state.models.push({ ...template(), id: 'injected' })
    state.visible.push('injected')
    assert.ok(!catalog.current().visible.includes('injected'))
    assert.ok(!catalog.current().models.some((m) => m.id === 'injected'))
  })
})

test('the snapshot names exactly the facts the panel renders', async () => {
  await withTempDir(async (dir) => {
    const catalog = catalogWith({ dir, fetchImpl: listFetch() })
    await catalog.forceRefresh()
    assert.deepEqual(Object.keys(catalog.current()).sort(), [
      'capabilities',
      'models',
      'probeInconclusive',
      'probedAt',
      'refreshing',
      'source',
      'unclassified',
      'updatedAt',
      'visible',
    ])
  })
})

test('GUARD: a warm start landing after a sync cannot resurrect the older list', async () => {
  await withTempDir(async (dir) => {
    // The container must answer synchronously, so the warm start reads the
    // cache in the background while the first refresh downloads. If the warm
    // start then adopts, the OLDER list replaces the fresher one and the picker
    // keeps offering a model upstream has withdrawn. The download below yields,
    // which is exactly the window: the warm start lands second.
    const path = join(dir, 'catalog.json')
    await writeCacheAtomic(path, { fetchedAt: 1, models: parseOfficialList(listBody()).free })
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const fetchImpl = scriptedFetch([
      async () => {
        await gate
        return fakeResponse({ body: listBody(officialEntries().filter((e) => e.id === 'big-pickle')) })
      },
    ])
    const catalog = catalogWith({ dir, fetchImpl })
    const syncing = catalog.forceRefresh()
    await tick()
    release()
    await syncing
    assert.deepEqual(catalog.current().visible, ['big-pickle'], 'the sync won, not the warm start')
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    assert.deepEqual(ids(onDisk.models), ['big-pickle'], 'and the file holds the newer list')
  })
})

// ── concurrency, atomicity and defensive parsing ───────────────────────────
//
// Each test below was written because deleting the corresponding line of
// production code left every existing test green (mutation
// pass). The defect they cover is not hypothetical: the
// `runSingle` guard are the only things stopping a panel poll, a picker read
// and a probe round from each spending their own request, and the atomic write
// is the only thing standing between a crash and a silently truncated cache.

test('a poll and a probe round share ONE list request', async () => {
  // `ensureFresh()` and `runProbeRound()` reach the list at the same time
  // whenever the user opens the panel while a round starts. Without the
  // single-flight guard that is two `GET /models`, and the slower answer
  // overwrites the fresher one.
  await withTempDir(async (dir) => {
    let release
    const held = new Promise((resolve) => {
      release = resolve
    })
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      await held
      return fakeResponse({ body: listBody() })
    }
    const probe = recordingProber()
    const catalog = catalogWith({ dir, fetchImpl, clock: { t: 10_000_000 }, probe })

    // Both paths reach the list before either is allowed to finish.
    const polling = catalog.ensureFresh()
    const round = catalog.forceProbes()
    await waitFor(() => calls >= 1)
    await tick()
    await tick()
    release()
    await Promise.all([polling, round])

    assert.equal(calls, 1, 'one GET /models answers both callers')
    assert.equal(probe.calls.length, FREE_IDS.length, 'and the round probed what that answer named')
  })
})

test('concurrent runProbes share one round', async () => {
  // `runProbes()` is the path production actually takes (`getModels`); the only
  // concurrency test used `forceProbes()`, so the production path had none.
  await withTempDir(async (dir) => {
    const probe = recordingProber()
    const catalog = catalogWith({
      dir,
      clock: { t: new Date(2026, 8, 30, 9, 0, 0).getTime() },
      fetchImpl: listFetch(),
      probe,
    })
    await catalog.forceRefresh()

    await Promise.all([catalog.runProbes(), catalog.runProbes(), catalog.runProbes()])
    assert.equal(probe.calls.length, DERIVED.length, 'three callers, one round')

    await catalog.runProbes()
    assert.equal(probe.calls.length, DERIVED.length, 'the daily gate still holds')
  })
})

test('the freshness rule is a plain function of its inputs', () => {
  const now = () => 1_000
  assert.equal(catalogueIsStale(500, now, 600), false)
  assert.equal(catalogueIsStale(500, now, 400), true)
  assert.equal(catalogueIsStale(1_000, now, 0), false, 'an answer from this instant is not older than itself')
  assert.equal(catalogueIsStale(0, now, 10_000_000), true, '"never fetched" is stale by definition, not by arithmetic')
  assert.equal(catalogueIsStale(now() - CATALOG_TTL_MS - 1, () => now(), CATALOG_TTL_MS), true)
})

test('the shared list is the catalogue minus settled deaths', () => {
  const m = (id) => ({ id, name: id, api: 'openai-completions' })
  const models = [m('a-free'), m('b'), m('c-free')]
  const list = (probes) => effectiveList(models, probes).map((x) => x.id)

  assert.deepEqual(list({}), ['a-free', 'b', 'c-free'], 'no verdicts, no narrowing')
  assert.deepEqual(list({ 'a-free': { verdict: 'dead', at: 1, swept: true } }), ['b', 'c-free'])
  assert.deepEqual(
    list({ b: { verdict: 'dead', at: 1 } }),
    ['a-free', 'c-free'],
    'a death drops out whether or not it has been swept; the sweep only decides whether it is asked again',
  )
  assert.deepEqual(list({ b: { verdict: 'ok', at: 1 } }), ['a-free', 'b', 'c-free'], 'an answer changes nothing')
  assert.deepEqual(list({ elsewhere: { verdict: 'dead', at: 1 } }), ['a-free', 'b', 'c-free'])
  assert.equal(models.length, 3, 'the catalogue itself is not narrowed')
})
