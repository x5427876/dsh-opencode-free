import assert from 'node:assert/strict'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CACHE_VERSION, cachePath, readCache, writeCacheAtomic } from '../src/catalog-cache.ts'
import { parseOfficialList } from '../src/catalog-list.ts'
import { FREE_IDS, chat, ids, listBody, withTempDir } from './catalog-fixtures.mjs'

// ── T2 cache ────────────────────────────────────────────────────────────────

test('cachePath honours DSH_HOME and falls back to ~/.dsh', () => {
  const expected = join(homedir(), '.dsh', 'dsh-opencode-free', 'catalog.json')
  assert.equal(cachePath({ DSH_HOME: '/custom/home' }), join('/custom/home', 'dsh-opencode-free', 'catalog.json'))
  assert.equal(cachePath({}), expected)
  assert.equal(cachePath({ DSH_HOME: '' }), expected, 'an empty DSH_HOME is not a home')
})

test('cache round-trips atomically and stores the free entries only', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'nested', 'catalog.json')
    const free = parseOfficialList(listBody()).free
    assert.equal(await writeCacheAtomic(path, { fetchedAt: 123, models: free }), true)
    const restored = await readCache(path)
    assert.equal(restored.version, CACHE_VERSION)
    assert.equal(restored.fetchedAt, 123)
    assert.deepEqual(ids(restored.models), FREE_IDS)
    assert.deepEqual(restored.probes, {})
    assert.equal(restored.lastProbeAt, 0)
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    assert.deepEqual(Object.keys(onDisk).sort(), ['fetchedAt', 'models', 'version'])
    assert.equal(onDisk.version, 2)
  })
})

test('readCache treats missing, corrupt and foreign-version files as no cache', async () => {
  await withTempDir(async (dir) => {
    assert.equal(await readCache(join(dir, 'absent.json')), null)
    const write = async (name, content) => {
      const path = join(dir, name)
      await writeFile(path, content, 'utf8')
      return path
    }
    assert.equal(await readCache(await write('corrupt.json', '{ truncated')), null)
    assert.equal(await readCache(await write('array.json', '[]')), null)
    assert.equal(await readCache(await write('future.json', JSON.stringify({ version: 99, models: [] }))), null)
    assert.equal(await readCache(await write('v0.json', JSON.stringify({ version: 0, models: [] }))), null)
    assert.equal(
      await readCache(await write('v2-shape.json', JSON.stringify({ version: 2, fetchedAt: 1, models: {} }))),
      null,
      'a version 2 file whose models are not an array',
    )
    assert.equal(
      await readCache(await write('v1-shape.json', JSON.stringify({ version: 1, models: 'nope' }))),
      null,
      'a version 1 file whose models are not a dictionary',
    )
  })
})

test('readCache gives a version 1 file its verdicts and nothing else', async () => {
  await withTempDir(async (dir) => {
    // Written before the list became the source: a models.dev dictionary and its
    // ETag belong to a source that no longer exists, but the verdicts and the
    // last round's report are the user's history and survive the upgrade.
    const path = join(dir, 'v1.json')
    const lastRound = { total: 2, done: 2, results: { 'big-pickle': { status: 'ok', ms: 5 } }, targets: ['big-pickle'] }
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        etag: '"v1"',
        fetchedAt: 900_000,
        models: { 'big-pickle': { id: 'big-pickle', cost: { input: 0, output: 0 } } },
        probes: { 'deepseek-v4-flash-free': { verdict: 'dead', at: 5, swept: true } },
        lastProbeAt: 7,
        lastRound,
      }),
      'utf8',
    )
    const restored = await readCache(path)
    assert.equal(restored.version, CACHE_VERSION, 'it reads as the current version')
    assert.equal(restored.fetchedAt, 0, 'no list was ever fetched from the official source')
    assert.deepEqual(restored.models, [], 'the old dictionary is not carried over')
    assert.equal(restored.probes['deepseek-v4-flash-free'].verdict, 'dead')
    assert.equal(restored.lastProbeAt, 7)
    assert.equal(restored.lastRound.total, 2)
  })
})

test('a torn write is never observable, and no temp file is left behind', async () => {
  // The suite had a test literally named `cache round-trips atomically …`, but
  // it only did a round-trip. Replacing temp-file+rename with a single
  // `writeFile(path, …)` left 88/88 green — so the one guarantee that keeps a
  // crash from producing a truncated catalog was untested, and a truncated file
  // is read back as "no cache" (silently), losing every verdict.
  await withTempDir(async (dir) => {
    const path = join(dir, 'catalog.json')
    const payload = {
      fetchedAt: 1,
      models: [chat('big-pickle', { name: 'Big Pickle' })],
      probes: { 'big-pickle': { verdict: 'dead', at: 2 } },
      lastProbeAt: 2,
      lastRound: { total: 1, done: 1, results: {}, targets: [] },
    }

    // A staged file must never be mistaken for a cache. This is the property
    // that actually matters, and it is deterministic — a mid-flight readdir of
    // the real name is a race, because a small payload finishes before the read
    // lands (and an assertion that only sometimes sees the temp file is worse
    // than none: it looks like coverage).
    const staged = join(dir, '.catalog.staged.tmp')
    await writeFile(staged, JSON.stringify(payload), 'utf8')
    assert.equal(await readCache(path), null, 'a lone staged file reads as "no cache", never as a prefix')
    await rm(staged, { force: true })
    await writeCacheAtomic(path, payload)

    const settled = await readCache(path)
    assert.notEqual(settled, null, 'the completed write is visible')
    assert.equal(settled.probes['big-pickle'].verdict, 'dead', 'and carries the verdict')
    assert.equal(settled.lastRound.total, 1, 'and the round report too')

    // No debris, or a crash loop fills the directory with partials.
    const entries = await readdir(dir)
    assert.deepEqual(
      entries.filter((f) => f.endsWith('.tmp')),
      [],
      'the temp file is renamed away, not left behind',
    )

    // The staging name must be unpredictable: it used to be the target path plus
    // the pid, which another local user could pre-create as a symlink and have
    // `writeFile` follow. Asserted as BEHAVIOUR — two concurrent writes must not
    // collide on one name — not by reading the source, which legitimately
    // mentions the old form in the comment explaining its removal.
    const debrisBefore = (await readdir(dir)).filter((f) => f.endsWith('.tmp'))
    await Promise.all([
      writeCacheAtomic(path, { ...payload, fetchedAt: 2 }),
      writeCacheAtomic(path, { ...payload, fetchedAt: 3 }),
    ])
    const leftovers = (await readdir(dir)).filter((f) => f.endsWith('.tmp'))
    assert.deepEqual(leftovers, debrisBefore, 'concurrent writes leave no debris behind either')
    assert.notEqual(await readCache(path), null, 'and one complete record survives')
  })
})

test('readCache repairs a damaged probe map and round report', async () => {
  // Both parsers are pure defensive code, and neither had a case. A `probes`
  // entry with a valid verdict but no `at` is DROPPED — which revives a model
  // already judged dead and sends it to be probed again, for money. A
  // `lastRound` of `{total: 0}` reads back as "never probed", indistinguishable
  // from the truth.
  await withTempDir(async (dir) => {
    const path = join(dir, 'catalog.json')
    const base = {
      version: CACHE_VERSION,
      fetchedAt: 1,
      models: [chat('big-pickle', { name: 'Big Pickle' })],
    }
    const write = async (over) => writeFile(path, JSON.stringify({ ...base, ...over }), 'utf8')

    await write({
      probes: {
        good: { verdict: 'dead', at: 5 },
        badVerdict: { verdict: 'maybe', at: 5 },
        missingAt: { verdict: 'dead' },
        badAt: { verdict: 'dead', at: 'yesterday' },
        sweptString: { verdict: 'dead', at: 5, swept: 'yes' },
      },
      lastProbeAt: 5,
    })
    const withProbes = await readCache(path)
    assert.deepEqual(
      Object.keys(withProbes.probes).sort(),
      ['good', 'sweptString'],
      'only well-formed verdicts survive; a missing/invalid `at` entry is dropped, `swept: "yes"` is not accepted as a marker',
    )
    assert.equal(withProbes.probes.sweptString.swept, undefined, 'a non-boolean swept is not believed')

    // `{ total: 0 }` alone does NOT pin the total check: the `done` validation
    // rejects it too, so removing `total` entirely leaves the suite green — a case
    // that looks like coverage while covering nothing.
    // `{ total: 0, done: 1 }` is well-formed on every other axis, so only the total
    // check can reject it. `-3` is there for the same reason: `isFinite` alone is
    // not enough either.
    for (const bad of [
      { total: 0 },
      { total: 0, done: 1 },
      { total: -3, done: 2 },
      { total: 'three' },
      { done: 'x' },
      { results: 'nope' },
      { targets: [1, null, 'x'] },
      'not an object',
      42,
    ]) {
      await write({ lastRound: bad })
      const repaired = await readCache(path)
      assert.equal(
        repaired.lastRound,
        undefined,
        `lastRound ${JSON.stringify(bad)} degrades to "no report", not to a half-truth`,
      )
    }
  })
})
