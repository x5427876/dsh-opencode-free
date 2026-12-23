import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CACHE_VERSION } from '../src/catalog-cache.ts'
import { parseOfficialList } from '../src/catalog-list.ts'
import { channelFor } from '../src/catalog-models.ts'
import { planRound, probeRowFor, probedToday, runProbeRound } from '../src/catalog-round.ts'
import { initialState } from '../src/catalog-state.ts'
import {
  DEAD,
  DERIVED,
  FREE_IDS,
  catalogWith,
  entryFor,
  fakeResponse,
  ids,
  listBody,
  listFetch,
  officialEntries,
  probedCatalog,
  recordingProber,
  scriptedFetch,
  template,
  tick,
  waitFor,
  withTempDir,
} from './catalog-fixtures.mjs'

// A manual round is floored: forceProbes() refuses to run again within
// FORCED_PROBE_MIN_INTERVAL_MS, because the POST route has no server-side rate
// limit and every round spends up to 34 requests from a bucket shared per egress
// IP. Tests that want a SECOND round must therefore move the
// frozen clock — which is exactly what a real user does, by waiting.
const PROBE_FLOOR_MS = 5 * 60_000
function pastProbeFloor(clock) {
  clock.t += PROBE_FLOOR_MS + 1_000
}

test('a round covers the whole catalogue, in order, one at a time', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber()
    const catalog = await probedCatalog(dir, probe)
    await catalog.forceProbes()
    assert.deepEqual(
      probe.calls,
      catalog.current().models.map((m) => m.id),
      'every listed model, in catalogue order',
    )
    assert.deepEqual(probe.calls.slice().sort(), DERIVED, 'and that is the whole list')
    assert.equal(probe.overlapped(), false, 'requests must not overlap')
  })
})

test('a round reads the list again first, so a withdrawn model costs no inference request', async () => {
  await withTempDir(async (dir) => {
    // One GET of the list spends no inference quota; a completion does. A model
    // the list has withdrawn since the last sync therefore leaves the catalogue
    // BEFORE the round asks anyone, and is never asked.
    let published = officialEntries()
    const probe = recordingProber()
    const fetchImpl = listFetch(() => published)
    const catalog = catalogWith({ dir, fetchImpl, probe })
    await catalog.forceRefresh()
    assert.equal(fetchImpl.calls.length, 1)

    published = published.filter((entry) => entry.id !== 'muse-spark-1.3-contributor-free')
    await catalog.forceProbes()
    assert.equal(fetchImpl.calls.length, 2, 'the round asked the list before it asked a model')
    assert.ok(!probe.calls.includes('muse-spark-1.3-contributor-free'), 'a withdrawn model is never asked')
    assert.ok(probe.calls.includes('big-pickle'), 'a listed model still is')
    assert.ok(!catalog.current().visible.includes('muse-spark-1.3-contributor-free'), 'and it leaves the picker')

    // It is not in the round at all: no row claims to have measured it, and the
    // tally covers exactly the models that were asked.
    const progress = catalog.probeProgress()
    assert.equal(progress.total, FREE_IDS.length - 1)
    assert.equal(progress.done, progress.total, 'done reaches total')
    assert.ok(!progress.targets.includes('muse-spark-1.3-contributor-free'))
    assert.equal(progress.results['muse-spark-1.3-contributor-free'], undefined)
    // A withdrawal is a fact about the list, not a verdict about the model.
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.equal(onDisk.probes['muse-spark-1.3-contributor-free'], undefined)
  })
})

test('dead removes a model from every list; ok changes nothing', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber({ 'deepseek-v4-flash-free': DEAD(404) })
    const catalog = await probedCatalog(dir, probe)
    const before = catalog.current().visible.slice().sort()
    assert.deepEqual(before, DERIVED)
    await catalog.forceProbes()
    const state = catalog.current()
    assert.ok(!state.visible.includes('deepseek-v4-flash-free'), 'a dead model leaves the picker')
    // "Not in the list" is the whole contract: the snapshot carries no
    // companion list of unavailable models that could drift or be re-shown.
    assert.equal(Object.prototype.hasOwnProperty.call(state, 'excluded'), false)
    // It stays in the pre-gate catalogue, which is the target list every round
    // walks — otherwise it could never be re-probed and could never return.
    assert.ok(state.models.some((m) => m.id === 'deepseek-v4-flash-free'))
    assert.equal(state.visible.length, before.length - 1, 'an ok verdict adds nothing back')
    assert.equal(state.probeInconclusive, false)
    assert.equal(state.probedAt, 1_000_000)
  })
})

test('a dead verdict is final: the model is never probed again', async () => {
  await withTempDir(async (dir) => {
    // The cost argument, pinned: re-asking a model the route already refused
    // spends the shared bucket to re-learn a settled fact. A catalogue whose
    // first round kills 24 of 34 must probe 10 the next day, not 34.
    const probe = recordingProber({ 'deepseek-v4-flash-free': DEAD(404) })
    const clock = { t: 1_000_000 }
    const catalog = await probedCatalog(dir, probe, clock)
    await catalog.forceProbes()
    assert.equal(probe.calls.length, DERIVED.length, 'round one covers everything')
    probe.calls.length = 0
    pastProbeFloor(clock)
    await catalog.forceProbes()
    assert.deepEqual(
      probe.calls.slice().sort(),
      DERIVED.filter((id) => id !== 'deepseek-v4-flash-free'),
    )
    assert.ok(!catalog.current().visible.includes('deepseek-v4-flash-free'))

    // Still final after a re-sync and across a restart — including the case
    // that used to resurrect it: `adopt` prunes verdicts for models the
    // catalogue lacks, so a dead model must NOT be dropped from `models`.
    const resynced = catalogWith({
      dir,
      fetchImpl: listFetch(),
      probe,
    })
    await waitFor(() => resynced.current().source === 'official')
    assert.ok(
      resynced.current().models.some((m) => m.id === 'deepseek-v4-flash-free'),
      'the record is kept',
    )
    assert.ok(
      !resynced.current().visible.includes('deepseek-v4-flash-free'),
      'the verdict survived the re-sync',
    )
    probe.calls.length = 0
    await resynced.forceProbes()
    assert.ok(!probe.calls.includes('deepseek-v4-flash-free'), 'and it is not re-asked')
  })
})

test('probeProgress tracks the round live: current, done/total and per-model results', async () => {
  await withTempDir(async (dir) => {
    const seen = []
    const clock = { t: 1_000_000 }
    // Gates, not wall clock. The old version slept 50ms and 10ms to arrange a
    // "mid-round" read: on a throttled runner or a loaded container those are
    // the wrong sizes often enough to fail for no reason, and a test that fails
    // for no reason trains everyone to re-run it. Releasing a promise from
    // inside the prober makes the ordering exact.
    let slowStarted
    const slowRunning = new Promise((resolve) => {
      slowStarted = resolve
    })
    let letSlowGo
    const slowBlocked = new Promise((resolve) => {
      letSlowGo = resolve
    })
    const probe = async (model) => {
      // A slow model first, so the mid-round read catches it in flight.
      if (model.id === 'ling-3.0-flash-fin-free') {
        slowStarted()
        await slowBlocked
      }
      clock.t += model.id === 'deepseek-v4-flash-free' ? 0 : 120
      seen.push({ ...catalog.probeProgress(), at: model.id })
      if (model.id === 'deepseek-v4-flash-free') {
        return { ...DEAD(404), code: 'dead', http: 404 }
      }
      return { kind: 'ok' }
    }
    const catalog = await probedCatalog(dir, probe, clock)
    assert.deepEqual(
      catalog.probeProgress(),
      {
        running: false,
        total: 0,
        done: 0,
        current: null,
        results: {},
        targets: [],
        startedAt: 0,
      },
      'no round has ever run',
    )

    const running = catalog.forceProbes()
    // Wait until the slow model is actually in flight — exact, not timed.
    await slowRunning
    const mid = catalog.probeProgress()
    assert.equal(mid.running, true)
    assert.equal(mid.total, DERIVED.length)
    assert.ok(typeof mid.current === 'string' && mid.current !== '', 'one model is in flight')
    assert.equal(mid.startedAt, 1_000_000)
    letSlowGo()
    await running

    const end = catalog.probeProgress()
    assert.equal(end.running, false)
    assert.equal(end.done, DERIVED.length)
    assert.equal(end.current, null)
    assert.equal(end.results['big-pickle'].status, 'ok')
    assert.equal(end.results['big-pickle'].ms, 120)
    assert.equal(
      end.results['deepseek-v4-flash-free'].status,
      'failed',
      'dead counts as not-answered for the row',
    )
    assert.equal(end.results['deepseek-v4-flash-free'].ms, 0)
    // A red row that cannot say WHY is the bug this field exists to prevent:
    // the code is what the card turns into a word, and the status is what
    // makes "gone (404)" different from "gone (401)".
    assert.equal(end.results['deepseek-v4-flash-free'].code, 'dead')
    assert.equal(end.results['deepseek-v4-flash-free'].http, 404)
    // The verdicts (not the progress) are what persist.
    assert.ok(!catalog.current().visible.includes('deepseek-v4-flash-free'))

    // `seen` collects one reading per model from INSIDE the round, and it used to
    // be collected and never read — the only test whose stated job is "tracks
    // the round live" gave up exactly where the live behaviour lives. These are
    // the assertions that were missing.
    assert.equal(seen.length, DERIVED.length, 'one reading was taken per model, mid-round')
    assert.deepEqual(
      seen.map((s) => s.at),
      seen
        .map((s) => s.at)
        .slice()
        .sort(),
      'the catalogue is walked in its own sorted order',
    )
    for (let i = 1; i < seen.length; i += 1) {
      assert.ok(
        seen[i].done >= seen[i - 1].done,
        `done never goes backwards (${seen[i - 1].done} -> ${seen[i].done})`,
      )
      assert.equal(seen[i].running, true, 'every mid-round reading says a round is running')
    }
    assert.equal(
      seen[seen.length - 1].done,
      DERIVED.length - 1,
      'the last reading taken inside the round sees all but the final model recorded',
    )
    // Each reading must be a SNAPSHOT: the panel polls while the round mutates,
    // so a shared `results` object would let an earlier reading change under a
    // caller that already returned it.
    for (let i = 1; i < seen.length; i += 1) {
      assert.notEqual(seen[i].results, seen[i - 1].results, 'each reading owns its results map')
    }
  })
})

test('every failure reports a reason: a coded prober, a bare prober and a throw', async () => {
  await withTempDir(async (dir) => {
    // Three ways a round can fail to answer, and none of them may reach the
    // card as a mute red badge.
    const probe = async (model) => {
      if (model.id === 'big-pickle') {
        return {
          kind: 'inconclusive',
          reason: 'quota-exhausted（HTTP 429）',
          code: 'quota-exhausted',
          http: 429,
        }
      }
      if (model.id === 'muse-spark-1.3-contributor-free') {
        // A prober that predates the coded outcome still has to produce one.
        return { kind: 'inconclusive', reason: 'something went sideways' }
      }
      if (model.id === 'ling-3.0-flash-fin-free') throw new Error('socket exploded')
      return { kind: 'ok' }
    }
    const catalog = await probedCatalog(dir, probe)
    await catalog.forceProbes()
    const { results } = catalog.probeProgress()
    assert.deepEqual(
      results['big-pickle'],
      {
        status: 'failed',
        ms: 0,
        code: 'quota-exhausted',
        http: 429,
      },
      'the prober code and status reach the row',
    )
    assert.equal(
      results['muse-spark-1.3-contributor-free'].code,
      'unknown',
      'a bare inconclusive falls back to "unknown"',
    )
    assert.equal(results['muse-spark-1.3-contributor-free'].http, 0, 'and to no status')
    assert.equal(results['ling-3.0-flash-fin-free'].code, 'error', 'a throwing prober reports the throw')
    assert.equal(results['ling-3.0-flash-fin-free'].http, 0)
    for (const [id, entry] of Object.entries(results)) {
      if (entry.status === 'failed') {
        assert.equal(typeof entry.code, 'string', `${id} carries a code`)
        assert.notEqual(entry.code, '', `${id} code is not empty`)
        assert.equal(typeof entry.http, 'number', `${id} carries a status`)
      }
    }
  })
})

test('a dead verdict still names the status it died on', async () => {
  await withTempDir(async (dir) => {
    // 404 and 401 are the same verdict with very different meanings, so the
    // status is part of the report and not an implementation detail.
    const catalog = await probedCatalog(dir, recordingProber({ 'big-pickle': DEAD(404) }))
    await catalog.forceProbes()
    const entry = catalog.probeProgress().results['big-pickle']
    assert.equal(entry.status, 'failed')
    assert.equal(entry.code, 'dead')
    assert.equal(entry.http, 0, 'a bare DEAD() carries no status, and says so')
  })
})

test('a model the list puts back reappears: withdrawal is never a permanent verdict', async () => {
  await withTempDir(async (dir) => {
    // The failure mode this separation exists to prevent. A `dead` verdict is
    // permanent by decision, so a withdrawal must not be recorded as one —
    // otherwise a model that comes back stays suppressed for the life of the
    // cache file.
    const probe = recordingProber()
    let published = officialEntries().filter((entry) => entry.id !== 'muse-spark-1.3-contributor-free')
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, clock, fetchImpl: listFetch(() => published), probe })
    await catalog.forceRefresh()
    await catalog.forceProbes()
    assert.ok(!catalog.current().visible.includes('muse-spark-1.3-contributor-free'), 'absent while withdrawn')

    published = officialEntries()
    probe.calls.length = 0
    pastProbeFloor(clock)
    await catalog.forceProbes()
    assert.ok(catalog.current().visible.includes('muse-spark-1.3-contributor-free'), 'back on the next round')
    assert.ok(probe.calls.includes('muse-spark-1.3-contributor-free'), 'because it is asked, not remembered')
  })
})

test('a failed list request during a round narrows nothing and costs no verdict', async () => {
  await withTempDir(async (dir) => {
    // "Could not tell" is never "empty": one flaky GET must not be able to
    // empty the picker or to manufacture a removal. The round simply probes
    // the list it already holds.
    const failures = {
      'a rejected request': async () => {
        throw new Error('network down')
      },
      'an http error': async () => fakeResponse({ status: 503 }),
      'an unusable body': async () => fakeResponse({ body: { data: [] } }),
    }
    for (const [name, failure] of Object.entries(failures)) {
      await withTempDir(async (inner) => {
        let failing = false
        const fetchImpl = async (url, init) => (failing ? failure() : fakeResponse({ body: listBody() }))
        const probe = recordingProber()
        const catalog = catalogWith({ dir: inner, fetchImpl, probe })
        await catalog.forceRefresh()
        failing = true
        await catalog.forceProbes()
        assert.deepEqual(catalog.current().visible, DERIVED, `${name}: the list is untouched`)
        assert.equal(probe.calls.length, FREE_IDS.length, `${name}: every held model was asked`)
        assert.equal(catalog.current().source, 'official')
      })
    }
  })
})

test('the list is alphabetical by id, not the catalogue order', async () => {
  await withTempDir(async (dir) => {
    // The catalogue arrives grouped by vendor and family. That reads as
    // arbitrary to anyone scanning for one model, and the panel and the picker
    // both render this one list, so the order is set here and only here.
    const catalog = await probedCatalog(dir, recordingProber())
    const visible = catalog.current().visible
    assert.ok(visible.length > 1, 'needs a list to order')
    assert.deepEqual(visible, visible.slice().sort(), 'visible is alphabetical')
    const all = catalog.current().models.map((m) => m.id)
    assert.deepEqual(all, all.slice().sort(), 'and so is the full catalogue')
    // Sorting must not disturb the sets: same members, new order.
    assert.equal(new Set(visible).size, visible.length, 'no duplicates introduced')
  })
})

test('a round only asks about the models the user has switched ON', async () => {
  await withTempDir(async (dir) => {
    // A probe costs a request from a bucket shared by everything behind this
    // egress, so asking about a model the user has hidden spends a scarce
    // resource on an answer they will never read, and crowds out the models
    // they will. The scope follows the picker, not the catalogue.
    const probe = recordingProber()
    const catalog = await probedCatalog(dir, probe)
    const shown = catalog.current().models.map((m) => m.id)
    const off = shown[0]

    const scoped = catalogWith({
      dir,
      fetchImpl: scriptedFetch([]),
      probe,
      hidden: (id) => id === off,
    })
    await waitFor(() => scoped.current().source === 'official')
    await scoped.forceProbes()
    const asked = probe.calls
    assert.ok(asked.length > 0, 'the round still probes the models that are on')
    assert.ok(!asked.includes(off), 'and never the ones that are switched off')
    assert.equal(
      scoped.probeProgress().results[off],
      undefined,
      'so the panel has no row report for a model the round never asked',
    )
  })
})

test('a dead verdict from before the channel sweep is re-checked, and can come back', async () => {
  await withTempDir(async (dir) => {
    // This is the recorded failure: 24 models were written off `dead` from one
    // request each, on the strength of a 401 "not supported" — which is also
    // what a wrong channel answers with. Those verdicts are permanent by design,
    // so without a re-check they suppress working models forever.
    const path = join(dir, 'catalog.json')
    const clock = { t: 1_000_000 }
    const first = await probedCatalog(
      dir,
      recordingProber({
        'big-pickle': { kind: 'dead', reason: '上游回報此模型不可用（HTTP 401）', code: 'dead', http: 401 },
      }),
      clock,
    )
    await first.forceProbes()
    assert.ok(!first.current().visible.includes('big-pickle'), 'it starts out judged dead')
    // Rewrite the file the way an older build would have left it: no `swept`.
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(onDisk.probes['big-pickle'].swept, true, 'a verdict earned today is marked swept')
    delete onDisk.probes['big-pickle'].swept
    await writeFile(path, JSON.stringify(onDisk))

    const probe = recordingProber()
    const reopened = catalogWith({
      dir,
      clock,
      fetchImpl: scriptedFetch([]),
      probe,
    })
    // The warm start is fire-and-forget; probing before it lands reads an empty
    // verdict history, which is not what this test is about.
    await waitFor(() => reopened.current().source === 'official')
    pastProbeFloor(clock)
    await reopened.forceProbes()
    assert.ok(probe.calls.includes('big-pickle'), 'an unswept dead verdict is re-checked')
    assert.ok(reopened.current().visible.includes('big-pickle'), 'and a working model comes back')
    const settled = JSON.parse(await readFile(path, 'utf8')).probes['big-pickle']
    assert.equal(settled.verdict, 'ok', 'the recovered verdict is ok, not dead')
    assert.equal(settled.swept, undefined, 'ok is not a dead verdict and carries no swept marker')
  })
})

test('a dead verdict that survives the sweep stays out for good', async () => {
  await withTempDir(async (dir) => {
    // The re-check must not turn `dead` into a lease that expires: a model that
    // refuses on every channel is still gone after being asked again, and the
    // re-check is paid once, not every round.
    const path = join(dir, 'catalog.json')
    const clock = { t: 1_000_000 }
    const first = await probedCatalog(
      dir,
      recordingProber({
        'big-pickle': { kind: 'dead', reason: 'gone', code: 'dead', http: 404 },
      }),
      clock,
    )
    await first.forceProbes()
    assert.ok(!first.current().visible.includes('big-pickle'), 'removed after the round that swept it')
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    delete onDisk.probes['big-pickle'].swept
    await writeFile(path, JSON.stringify(onDisk))

    const probe = recordingProber({ 'big-pickle': { kind: 'dead', reason: 'gone', code: 'dead', http: 404 } })
    const reopened = catalogWith({
      dir,
      clock,
      fetchImpl: scriptedFetch([]),
      probe,
    })
    // The warm start is fire-and-forget: probing before it lands reads an
    // empty verdict history, and probing while it lands mutates the map
    // mid-round. Either way the assertion below is about a different thing.
    await waitFor(() => reopened.probeProgress().total > 0 || reopened.current().source === 'official')
    pastProbeFloor(clock)
    await reopened.forceProbes()
    assert.ok(probe.calls.includes('big-pickle'), 'the legacy verdict was re-checked once')
    assert.equal(
      JSON.parse(await readFile(path, 'utf8')).probes['big-pickle'].swept,
      true,
      'and is now earned',
    )

    probe.calls.length = 0
    pastProbeFloor(clock)
    await reopened.forceProbes()
    assert.ok(!probe.calls.includes('big-pickle'), 'after that it is never asked again')
  })
})

test('probeProgress is a copy: the panel cannot mutate round state', async () => {
  await withTempDir(async (dir) => {
    const catalog = await probedCatalog(dir, recordingProber())
    await catalog.forceProbes()
    const first = catalog.probeProgress()
    first.results['big-pickle'] = { status: 'failed', ms: 0 }
    assert.equal(catalog.probeProgress().results['big-pickle'].status, 'ok')
  })
})

test('D5 GUARD: an all-gated round leaves visibility unchanged and persists no verdict', async () => {
  await withTempDir(async (dir) => {
    // The failure this whole design exists to prevent: one gated egress IP
    // makes every model answer 403 at once, and if that reached `dead` the
    // entire catalogue would empty itself.
    const gated = { kind: 'inconclusive', reason: 'anon-gated (HTTP 403)' }
    const probe = recordingProber(Object.fromEntries(DERIVED.map((id) => [id, gated])))
    const catalog = await probedCatalog(dir, probe)
    const before = catalog.current()
    await catalog.forceProbes()
    const after = catalog.current()
    assert.deepEqual(after.visible, before.visible, 'visibility unchanged')
    assert.equal(after.probeInconclusive, true, 'the panel is told the round is untrustworthy')
    // `inconclusive` is never persisted, only the round marker — so a fully
    // gated day does not re-probe on every read.
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.equal(onDisk.probes, undefined, 'no inconclusive verdict is ever written')
    assert.equal(onDisk.lastProbeAt, 1_000_000, 'the round marker is written anyway')
  })
})

test('a MIXED round keeps the refusals and still records the death it earned', async () => {
  await withTempDir(async (dir) => {
    // The 2026-09-30 03:31:17 round, in shape: one model answered, one came
    // back `dead` after a full channel sweep, and nine were refused by the
    // upstream gate in ~350ms. The D5 guard above only covers the all-gated
    // round, which left the mixed case — the one that actually happens —
    // unspecified, and it is the case that decides two things at once:
    //
    // 1. The refusals must change nothing (D5 holds per model, not per round).
    // 2. The `dead` MUST still be recorded, because "the tier refused nine
    //    models" is not evidence against the tenth, and discarding a verdict
    //    the sweep earned would silently keep a withdrawn model selectable.
    //
    // So the round-level "untrustworthy" flag is a statement about the
    // INCONCLUSIVE models only. The panel used to word it as a claim about
    // every model ("模型显示保持不变"), which is not what the code enforces —
    // this test is what makes the wording load-bearing.
    const gate = { kind: 'inconclusive', reason: 'anon-gated (HTTP 403)', code: 'anon-gated', http: 403 }
    const verdicts = Object.fromEntries(DERIVED.map((id) => [id, gate]))
    verdicts['space-bunny-free'] = { kind: 'ok' }
    verdicts['deepseek-v4-flash-free'] = {
      kind: 'dead',
      reason: '上游回報此模型不可用（HTTP 400）',
      code: 'dead',
      http: 400,
    }
    const probe = recordingProber(verdicts)
    const catalog = await probedCatalog(dir, probe)
    const before = catalog.current().visible.slice()
    await catalog.forceProbes()
    const after = catalog.current()

    // (1) Every refused model keeps exactly the visibility it had.
    for (const id of [
      'big-pickle',
      'ling-3.0-flash-fin-free',
      'muse-spark-1.2-contributor-free',
      'muse-spark-1.3-contributor-free',
    ]) {
      assert.equal(before.includes(id), after.visible.includes(id), `${id} keeps its visibility`)
    }
    // (2) The earned death is kept, and persisted with the swept marker.
    assert.ok(!after.visible.includes('deepseek-v4-flash-free'), 'the dead model leaves the list')
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.equal(onDisk.probes['deepseek-v4-flash-free'].verdict, 'dead', 'the earned death is persisted')
    assert.equal(onDisk.probes['deepseek-v4-flash-free'].swept, true, 'and marked as earned by a full sweep')
    assert.equal(onDisk.probes['big-pickle'], undefined, 'no refusal is ever persisted')
    assert.equal(after.probeInconclusive, true, 'the panel is still told some models went unmeasured')
    // The round record has to say the death REMOVED something, so the card can
    // tell this apart from re-confirming a verdict an earlier round already used.
    const results = catalog.probeProgress().results
    assert.equal(results['deepseek-v4-flash-free'].removed, true, 'a fresh death is marked as a removal')
    assert.equal(results['big-pickle'].removed, undefined, 'a refusal carries no removal claim')
  })
})

test('re-confirming an old death removes nothing and is marked as such', async () => {
  await withTempDir(async (dir) => {
    // The other half of the same screenshot: `deepseek-v4-flash-free` was
    // already dead from the 23:30:17 round, so the 03:31:17 re-confirmation
    // changed nothing — the model had left the list hours earlier. The card
    // filed it under "本轮下架" anyway, dating a four-hour-old change to the
    // round the reader had just run.
    //
    // The re-check only happens for a verdict that predates the channel sweep
    // (no `swept` marker), which is exactly what the 23:30:17 round wrote: 23
    // deaths, none of them swept. Once a verdict IS swept it is never asked
    // again, so this state is the only way a re-confirmation can occur — and
    // therefore the only way the panel can misreport one. `deepseek-v4-flash-free`
    // is the model that took that path in the screenshot; `big-pickle` stands in
    // for it here because it is the one id the offline baseline fixture carries,
    // and the mechanism is the id's business, not the test's.
    const path = join(dir, 'catalog.json')
    const dead = { kind: 'dead', reason: '上游回報此模型不可用（HTTP 400）', code: 'dead', http: 400 }
    const clock = { t: 1_000_000 }
    const first = await probedCatalog(dir, recordingProber({ 'big-pickle': dead }), clock)
    await first.forceProbes()
    assert.ok(!first.current().visible.includes('big-pickle'), 'removed by the first round')
    const onDisk = JSON.parse(await readFile(path, 'utf8'))
    delete onDisk.probes['big-pickle'].swept
    await writeFile(path, JSON.stringify(onDisk))

    // A manual round is floored at five minutes, and this catalogue carries a
    // round from a moment ago, so `forceProbes()` would refuse to run and the
    // re-check would fall to the warm start's fire-and-forget round — which this
    // test then read whenever it happened to land. Move the clock past the
    // floor, the way every other test that wants a SECOND round does, so this
    // one drives the round it is actually about.
    pastProbeFloor(clock)
    const probe = recordingProber({ 'big-pickle': dead })
    const reopened = catalogWith({
      dir,
      clock,
      fetchImpl: scriptedFetch([]),
      probe,
    })
    await reopened.forceProbes()
    assert.ok(probe.calls.includes('big-pickle'), 'the legacy verdict was re-checked')
    // Upstream said the same thing. The model was ALREADY out of the list, so
    // this round removed nothing and must not claim to have.
    assert.equal(
      reopened.probeProgress().results['big-pickle'].removed,
      false,
      'the re-confirmation is not a removal',
    )
    assert.ok(!reopened.current().visible.includes('big-pickle'), 'and it is still out')
  })
})

test('a refusal round carries the gate marker through to the panel record', async () => {
  await withTempDir(async (dir) => {
    // The seam between the transport and the card. `anon-gated` folds three
    // upstream conditions together — correctly, since none of them is a verdict
    // about the model — but they need three different repairs, and the body is
    // the only place that fact exists. An `inconclusive` is never persisted, so
    // without this the answer dies with the round: three rounds of diagnosis on
    // the 2026-09-30 failures stalled on exactly that.
    const gated = {
      kind: 'inconclusive',
      reason: 'anon-gated（HTTP 403）',
      code: 'anon-gated',
      http: 403,
      marker: 'FreeTierError',
    }
    const probe = recordingProber(Object.fromEntries(DERIVED.map((id) => [id, gated])))
    const catalog = await probedCatalog(dir, probe)
    await catalog.forceProbes()
    const results = catalog.probeProgress().results
    assert.equal(results['big-pickle'].code, 'anon-gated', 'the folded code still classifies the round')
    assert.equal(results['big-pickle'].http, 403)
    assert.equal(results['big-pickle'].marker, 'FreeTierError', 'and the marker rides alongside it')
    // A refusal still changes nothing about visibility (D5), marker or not.
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.equal(onDisk.probes, undefined, 'a refusal is still never persisted as a verdict')
  })
})

test('a finished round report survives a restart', async () => {
  await withTempDir(async (dir) => {
    // The progress area is the panel's report of the last round, and it used to
    // live only in memory. Memory does not survive a restart, so a restarted
    // host had nothing to adopt on mount and the progress area was simply
    // blank — which reads as "the probe display is gone", and restarting made
    // it worse rather than better. The report is persisted beside the verdicts.
    const probe = recordingProber({
      'big-pickle': { kind: 'ok' },
      'space-bunny-free': { kind: 'ok' },
      'deepseek-v4-flash-free': { kind: 'dead', reason: 'gone', code: 'dead', http: 404 },
    })
    const first = await probedCatalog(dir, probe)
    await first.forceProbes()
    const before = first.probeProgress()
    assert.ok(before.total > 0, 'the round reported something')

    // A fresh process over the same directory: what the panel sees after a
    // restart. No round is started here — this test is about what the WARM READ
    // restores, so the reopened catalog deliberately uses the default clock.
    const reopened = catalogWith({ dir, fetchImpl: scriptedFetch([]), probe })
    // The warm start is fire-and-forget; poll rather than bet on a tick count.
    await waitFor(() => reopened.probeProgress().total > 0)
    const after = reopened.probeProgress()
    assert.equal(after.total, before.total, 'the tally is restored, not blank')
    assert.equal(after.running, false, 'a restored round is a finished one, not one to follow')
    assert.equal(after.startedAt, before.startedAt, 'and it keeps the time it ran at')
    assert.deepEqual(
      Object.keys(after.results).sort(),
      Object.keys(before.results).sort(),
      'every row keeps its outcome',
    )
    assert.equal(after.results['big-pickle'].status, 'ok', 'including the per-row verdict')
    assert.equal(after.results['deepseek-v4-flash-free'].code, 'dead', 'and the reason a row failed')
    // The whole ROW, not just the fields the read path happens to mention. The
    // write path and the read path were not inverses of each other: `removed`
    // survived only in its `false` form, so a row that DID remove a model came
    // back as "no removal claim" — and `isFreshRemoval` reads a missing
    // `removed` as a fresh removal, which is the opposite of what happened
    //.
    assert.deepEqual(
      after.results['deepseek-v4-flash-free'],
      before.results['deepseek-v4-flash-free'],
      'a restored report is the report that was written, row for row',
    )
  })
})

test('a prober that rejects is treated as no conclusion, not as dead', async () => {
  await withTempDir(async (dir) => {
    const probe = async (model) => {
      if (model.id === 'big-pickle') throw new Error('probe transport exploded')
      return { kind: 'ok' }
    }
    const catalog = await probedCatalog(dir, probe)
    const before = catalog.current().visible.slice()
    await catalog.forceProbes()
    const after = catalog.current()
    assert.deepEqual(after.visible, before, 'a thrown prober must not narrow anything')
    assert.equal(after.probeInconclusive, true)
  })
})

test('probing is a no-op without a prober, and never throws', async () => {
  await withTempDir(async (dir) => {
    const catalog = await probedCatalog(dir, undefined)
    await catalog.forceProbes()
    await catalog.runProbes()
    assert.equal(catalog.current().probedAt, 0, 'no prober, no round marker')
  })
})

test('runProbes allows one round per local day; forceProbes bypasses THAT gate but not the floor', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber()
    // 2026-09-29, and the "later" catalog below is 2026-09-30: the test is about
    // a NEW LOCAL DAY, so the two rounds must straddle midnight. (Before the
    // forced-probe floor existed, the first catalog used the default 1970 epoch
    // clock and the day separation was accidental rather than stated.)
    const morning = { t: new Date(2026, 8, 29, 9, 0, 0).getTime() }
    const catalog = await probedCatalog(dir, probe, morning)
    await catalog.runProbes()
    assert.equal(probe.calls.length, DERIVED.length)
    await catalog.runProbes()
    assert.equal(probe.calls.length, DERIVED.length, 'same day: no second round')
    pastProbeFloor(morning)
    await catalog.forceProbes()
    assert.equal(probe.calls.length, DERIVED.length * 2, 'the manual button asks once the floor has passed')
    probe.calls.length = 0
    const clock = { t: new Date(2026, 8, 30, 12, 0, 0).getTime() }
    const later = catalogWith({
      dir,
      clock,
      fetchImpl: listFetch(),
      probe,
    })
    await later.forceRefresh()
    await later.runProbes()
    assert.equal(probe.calls.length, DERIVED.length, 'a new local day permits one round')
  })
})

test('the daily gate compares local calendar days, not a rolling 24 hours', async () => {
  await withTempDir(async (dir) => {
    // Pinned deliberately: a rolling 24h window would allow a second round
    // 23h59m after the first. The other edge, 23:50 then 00:10, IS allowed,
    // because those are different days — see probedToday() in catalog.ts.
    const probe = recordingProber()
    const catalog = await probedCatalog(dir, probe, { t: new Date(2026, 8, 29, 12, 0, 0).getTime() })
    await catalog.runProbes()
    assert.equal(probe.calls.length, DERIVED.length)
    const sameDay = catalogWith({
      dir,
      clock: { t: new Date(2026, 8, 29, 23, 50, 0).getTime() },
      fetchImpl: listFetch(),
      probe,
    })
    await sameDay.forceRefresh()
    await sameDay.runProbes()
    assert.equal(probe.calls.length, DERIVED.length, 'same local day: no second round')
    const nextDay = catalogWith({
      dir,
      clock: { t: new Date(2026, 8, 30, 0, 10, 0).getTime() },
      fetchImpl: listFetch(),
      probe,
    })
    await nextDay.forceRefresh()
    await nextDay.runProbes()
    assert.equal(probe.calls.length, DERIVED.length * 2, 'a new local day permits one round')
  })
})

test('concurrent probe calls share one round', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber()
    const catalog = await probedCatalog(dir, probe)
    await Promise.all([catalog.forceProbes(), catalog.forceProbes(), catalog.forceProbes()])
    assert.equal(probe.calls.length, DERIVED.length, 'one round, not three')
  })
})

test('verdicts round-trip through the cache file and survive a restart', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber({ 'muse-spark-1.2-contributor-free': DEAD(410) })
    const catalog = await probedCatalog(dir, probe)
    await catalog.forceProbes()
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.deepEqual(Object.keys(onDisk.probes).sort(), DERIVED.slice().sort(), 'ok is recorded too')
    assert.equal(onDisk.probes['muse-spark-1.2-contributor-free'].verdict, 'dead')
    assert.equal(onDisk.probes['muse-spark-1.2-contributor-free'].at, 1_000_000)

    // A restart adopts the verdicts without probing: the dead model must not
    // reappear just because the process restarted.
    const restarted = catalogWith({
      dir,
      fetchImpl: scriptedFetch([]),
      probe: async () => {
        throw new Error('must not probe on a warm start')
      },
    })
    assert.equal(await waitFor(() => restarted.current().source === 'official'), true)
    assert.ok(!restarted.current().visible.includes('muse-spark-1.2-contributor-free'))
  })
})

test('a cache with no probes field is "never probed", not an error', async () => {
  await withTempDir(async (dir) => {
    await writeFile(
      join(dir, 'catalog.json'),
      JSON.stringify({ version: CACHE_VERSION, fetchedAt: 1_000_000, models: parseOfficialList(listBody()).free }),
      'utf8',
    )
    const catalog = catalogWith({ dir, fetchImpl: scriptedFetch([]) })
    assert.equal(await waitFor(() => catalog.current().source === 'official'), true)
    const state = catalog.current()
    assert.deepEqual(state.visible.slice().sort(), DERIVED, 'everything is offered again')
    assert.equal(state.probedAt, 0)
  })
})

test('effectiveModels and the panel visible stay one set after a probe', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber({ 'big-pickle': DEAD(404), 'muse-spark-1.2-contributor-free': DEAD(404) })
    const catalog = await probedCatalog(dir, probe)
    await catalog.forceProbes()
    assert.deepEqual(ids(catalog.effectiveModels()), catalog.current().visible)
  })
})

test('a verdict for a withdrawn model is kept, so the cache does not forget what a round paid for', async () => {
  await withTempDir(async (dir) => {
    const probe = recordingProber({ 'space-bunny-free': DEAD(404) })
    let published = officialEntries()
    const clock = { t: 1_000_000 }
    const catalog = catalogWith({ dir, clock, fetchImpl: listFetch(() => published), probe })
    await catalog.forceRefresh()
    await catalog.forceProbes()
    assert.ok(!catalog.current().visible.includes('space-bunny-free'))

    // Zen withdraws all but one. Every verdict is still on disk: membership is
    // recomputed from the list on every sync, but what a round learned about a
    // model is not the list's to take back.
    published = published.filter((entry) => entry.id === 'big-pickle' || !FREE_IDS.includes(entry.id))
    clock.t += 10
    await catalog.forceRefresh()
    assert.deepEqual(catalog.current().visible, ['big-pickle'])
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.deepEqual(Object.keys(onDisk.probes).sort(), DERIVED, 'the verdict for every withdrawn model is kept')
    assert.equal(onDisk.probes['space-bunny-free'].verdict, 'dead')
  })
})

test('a successful sync keeps the last round report and the verdicts on disk', async () => {
  // A sync is not a round and has nothing new to report — but its write replaces
  // the whole record, so omitting a field DELETES it. The assertion that the
  // sync really ran comes first: a guard test that never reaches the guarded
  // line is a vacuous assertion wearing the name of a guard.
  await withTempDir(async (dir) => {
    const clock = { t: 10_000_000 }
    const fetchImpl = listFetch()
    const catalog = catalogWith({ dir, fetchImpl, clock, ttlMs: 60_000, probe: async () => ({ kind: 'ok' }) })
    await catalog.forceRefresh()
    await catalog.forceProbes()
    const total = catalog.probeProgress().total
    assert.ok(total > 0, 'the round ran')
    const before = fetchImpl.calls.length

    clock.t += 120_000
    await catalog.ensureFresh()
    assert.equal(fetchImpl.calls.length, before + 1, 'a revalidation really ran')

    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.equal(onDisk.fetchedAt, clock.t, 'and it rewrote the file')
    assert.ok(onDisk.lastRound !== undefined, 'a sync must not erase the report')
    assert.equal(onDisk.lastRound.total, total, 'the report is the one the round wrote')
    assert.equal(Object.keys(onDisk.probes).length, total, 'nor the verdicts')
  })
})

test('forceProbes refuses a second manual round inside the floor', async () => {
  // The POST route has no server-side rate limit and every round spends up to
  // 34 requests from a bucket shared per egress IP, so `forceProbes` carries its
  // own floor. Before this existed, repeated clicks spent the whole office's
  // quota — and removing the guard left every test green, which is why this test
  // exists.
  await withTempDir(async (dir) => {
    const probe = recordingProber()
    const clock = { t: 1_000_000 }
    const catalog = await probedCatalog(dir, probe, clock)
    await catalog.forceRefresh()

    await catalog.forceProbes()
    assert.equal(probe.calls.length, DERIVED.length, 'the first manual round always runs')

    // Inside the floor: refused, so not one extra request is spent.
    clock.t += 60_000
    await catalog.forceProbes()
    assert.equal(probe.calls.length, DERIVED.length, 'a second click one minute later is refused')

    // Past the floor: the button is still useful.
    pastProbeFloor(clock)
    await catalog.forceProbes()
    assert.equal(probe.calls.length, DERIVED.length * 2, 'and the button works again once the floor passes')
  })
})

// ── the rules lifted out of the container, tested without one ───────────────
//
// Each of these was a closure over mutable container state until the 2026-09-30
// extraction, which means each could only be exercised by building a whole
// Catalog, driving a round and reading the result — expensive, and unable to
// reach the awkward inputs directly. Now they are plain functions of their
// inputs, and the cases below are the ones a container cannot easily produce.

test('probedToday is a local-calendar-day question, not a rolling 24h one', () => {
  const at = (y, m, d, h = 0) => new Date(y, m - 1, d, h).getTime()

  assert.equal(
    probedToday(0, () => at(2026, 9, 30)),
    false,
    'never probed is never "today"',
  )
  assert.equal(
    probedToday(at(2026, 9, 30, 23, 50), () => at(2026, 9, 30, 23, 59)),
    true,
    '23:50 and 23:59 are the same local day',
  )
  // The documented edge: 23:50 then 00:10 is a different day, so both run.
  assert.equal(
    probedToday(at(2026, 9, 30, 23, 50), () => at(2026, 10, 1, 0, 10)),
    false,
    'the known midnight-crossing edge is deliberate',
  )
  // A 23h58m gap IS the same day even though it is under 24 hours — the whole
  // point of comparing calendar days rather than elapsed time.
  assert.equal(
    probedToday(at(2026, 9, 30, 0, 1), () => at(2026, 9, 30, 23, 59)),
    true,
    'same day wins over elapsed time',
  )
  assert.equal(
    probedToday(at(2026, 9, 28, 12, 0), () => at(2026, 9, 30, 12, 0)),
    false,
    'two days apart is not "today", however short the gap in hours',
  )
})

test('planRound asks about what is shown and unsettled, and nothing else', () => {
  const m = (id) => ({ id, name: id, api: 'openai-completions' })
  const models = [m('a'), m('b'), m('c'), m('d')]
  const probes = {
    a: { verdict: 'dead', at: 1, swept: true }, // earned → settled
    c: { verdict: 'dead', at: 1 }, // predates the sweep → re-checkable
    d: { verdict: 'ok', at: 1 }, // an answer is re-asked every round
  }
  const plan = (hidden) => planRound(models, probes, hidden).map((x) => x.id)

  assert.deepEqual(plan(undefined), ['b', 'c', 'd'], 'a settled death is not asked again; everything else is')
  assert.deepEqual(
    plan((id) => id === 'b' || id === 'c'),
    ['d'],
    'a model the user switched off costs a request nobody will read',
  )
  assert.deepEqual(plan(() => true), [], 'everything hidden asks nothing')
  assert.deepEqual(planRound([], probes, undefined), [])
  // The plan is a plain list of the catalogue's own records, in its own order.
  assert.equal(planRound(models, {}, undefined)[0], models[0])
})

test('probeRowFor never emits a bare failure, and never invents a removal', () => {
  assert.deepEqual(probeRowFor({ kind: 'ok' }, 42, undefined), { status: 'ok', ms: 42 })

  // A dead verdict with no prior verdict IS this round's removal.
  assert.deepEqual(probeRowFor({ kind: 'dead', code: 'dead', http: 404 }, 7, undefined), {
    status: 'failed',
    ms: 7,
    code: 'dead',
    http: 404,
    removed: true,
  })

  // Re-confirming an old death removes nothing — the field the panel needs to
  // say "re-confirmed" rather than "this round took it away".
  assert.equal(
    probeRowFor({ kind: 'dead', code: 'dead', http: 404 }, 9, 'dead').removed,
    false,
    'a re-confirmation is not a fresh removal',
  )

  // A prober that predates coded outcomes still gets a reason.
  assert.equal(probeRowFor({ kind: 'dead' }, 1, undefined).code, 'dead', 'falls back to the verdict')
  assert.equal(probeRowFor({ kind: 'inconclusive' }, 1, undefined).code, 'unknown')
  assert.equal(probeRowFor(undefined, 1, undefined).code, 'unknown', 'a missing outcome is not a silent row')
  assert.equal(probeRowFor(null, 1, undefined).code, 'unknown')

  // http: 0 must mean "no status ever arrived", not "we saw a zero".
  assert.equal(probeRowFor({ kind: 'inconclusive', code: 'timeout' }, 1, undefined).http, 0)
  assert.equal(probeRowFor({ kind: 'inconclusive', code: 'timeout', http: 429 }, 1, undefined).http, 429)
  assert.equal(
    probeRowFor(
      { kind: 'inconclusive', code: 'anon-gated', http: 403, marker: 'FreeTierError' },
      1,
      undefined,
    ).marker,
    'FreeTierError',
    'the gate marker rides along so the refusal names itself',
  )
  assert.equal(
    probeRowFor({ kind: 'inconclusive', code: 'unknown', marker: null }, 1, undefined).marker,
    undefined,
    'a null marker is not carried',
  )
})

test('a round can be driven with two plain objects', async () => {
  const state = initialState()
  state.models = ['a-free', 'b-free', 'c-free'].map((id) => ({ id, name: id, api: 'openai-completions' }))

  const asked = []
  const deps = {
    path: join(tmpdir(), 'never-written-because-the-round-below-is-covered-elsewhere'),
    fetchImpl: async () => {
      throw new Error('no network in this test')
    },
    now: () => 1_700_000_000_000,
    ttlMs: 86_400_000,
    warmReadTimeoutMs: 2_000,
    warm: Promise.resolve(),
    template: state.models[0],
    knownApis: undefined,
    probe: async (model) => {
      asked.push(model.id)
      return model.id === 'c-free'
        ? { kind: 'dead', reason: 'gone', code: 'dead', http: 404 }
        : { kind: 'ok' }
    },
    hidden: undefined,
  }

  await runProbeRound(state, deps)

  assert.deepEqual(asked, ['a-free', 'b-free', 'c-free'], 'every visible model asked, in catalogue order')
  assert.equal(state.probes['c-free'].verdict, 'dead', 'the dead verdict is recorded')
  assert.equal(state.probes['c-free'].swept, true, 'and marked earned')
  assert.equal(state.probes['a-free'].verdict, 'ok')
  assert.equal(state.probeRun.running, false, 'the round is finished, not running')
  assert.equal(state.probeRun.done, 3)
  assert.equal(state.probeRun.results['c-free'].code, 'dead')
  assert.equal(state.probeRun.results['c-free'].http, 404)
})

test('a round refuses to ask about a hidden model and leaves it out of scope', async () => {
  const state = initialState()
  state.models = ['a-free', 'b-free'].map((id) => ({ id, name: id, api: 'openai-completions' }))

  const asked = []
  const base = {
    path: join(tmpdir(), 'never-written'),
    fetchImpl: async () => {
      throw new Error('no network')
    },
    now: () => 1_700_000_000_000,
    ttlMs: 86_400_000,
    warmReadTimeoutMs: 2_000,
    warm: Promise.resolve(),
    template: state.models[0],
    knownApis: undefined,
    probe: async (m) => {
      asked.push(m.id)
      return { kind: 'ok' }
    },
    hidden: (id) => id === 'b-free',
  }

  await runProbeRound(state, base)
  assert.deepEqual(asked, ['a-free'], 'only the shown model is spent a request on')
  // The hidden model is not merely unasked — it is out of scope entirely, so the
  // panel can say "skipped" rather than "waiting". A user who hid it never sees
  // a promise that it will be asked.
  assert.deepEqual(state.probeRun.targets, ['a-free'])
  assert.equal(state.probeRun.results['b-free'], undefined)

  asked.length = 0
  await runProbeRound(state, { ...base, hidden: undefined })
  assert.deepEqual(asked, ['a-free', 'b-free'], 'switched back on, it is asked')
})

test('a round that holds no list reads it first and probes what it names', async () => {
  await withTempDir(async (dir) => {
    const state = initialState()
    const asked = []
    const fetchImpl = listFetch()
    await runProbeRound(state, {
      path: join(dir, 'catalog.json'),
      fetchImpl,
      request: undefined,
      now: () => 1_700_000_000_000,
      ttlMs: 86_400_000,
      warmReadTimeoutMs: 2_000,
      warm: Promise.resolve(),
      template: template(),
      knownApis: undefined,
      probe: async (m) => {
        asked.push(m.id)
        return { kind: 'ok' }
      },
      hidden: undefined,
    })
    assert.equal(fetchImpl.calls.length, 1, 'one list request, before any model')
    assert.equal(state.source, 'official')
    assert.deepEqual(asked, DERIVED, 'every free model the list named, in id order')
    assert.equal(state.probeRun.done, DERIVED.length)
  })
})

test('a round that learns nothing leaves the picker alone', async () => {
  const state = initialState()
  state.models = ['a-free'].map((id) => ({ id, name: id, api: 'openai-completions' }))

  await runProbeRound(state, {
    path: join(tmpdir(), 'never-written'),
    fetchImpl: async () => {
      throw new Error('no network')
    },
    now: () => 1_700_000_000_000,
    ttlMs: 86_400_000,
    warmReadTimeoutMs: 2_000,
    warm: Promise.resolve(),
    template: state.models[0],
    knownApis: undefined,
    // The tier refused. That is a fact about the caller, not about the model.
    probe: async () => ({
      kind: 'inconclusive',
      reason: 'anon-gated (HTTP 403)',
      code: 'anon-gated',
      http: 403,
    }),
    hidden: undefined,
  })

  assert.equal(state.probes['a-free'], undefined, 'an inconclusive outcome records no verdict')
  assert.equal(state.probeUntrusted, true, 'but the round is marked untrusted')
  assert.equal(state.probeRun.results['a-free'].code, 'anon-gated', 'and the row still says why')
  assert.equal(state.probeRun.results['a-free'].http, 403)
})

test('a round waits for the warm cache read before it judges anything', async () => {
  // The round reads `state.probes` twice: to decide what is already settled,
  // and to fill `priorVerdict`, which is the only thing that separates a fresh
  // removal from a re-confirmed old one. Both arrive with the warm read — which
  // is fire-and-forget, so a round could start before any of it was in memory.
  // Then every prior verdict reads as "unknown": settled models are re-asked,
  // and a model removed hours ago is reported as removed just now.
  //
  // This is the seam that made it observable. The factory-level case cannot
  // pin it: whether the read lands first is local filesystem timing, and
  // removing this wait does not make any other test fail.
  const state = initialState()
  state.models = ['a-free'].map((id) => ({ id, name: id, api: 'openai-completions' }))

  const asked = []
  let settleWarm = () => undefined
  const warm = new Promise((resolve) => {
    settleWarm = resolve
  })
  const round = runProbeRound(state, {
    path: join(tmpdir(), 'never-written'),
    fetchImpl: async () => {
      throw new Error('no network')
    },
    now: () => 1_700_000_000_000,
    ttlMs: 86_400_000,
    warmReadTimeoutMs: 2_000,
    warm,
    template: state.models[0],
    knownApis: undefined,
    probe: async (m) => {
      asked.push(m.id)
      return { kind: 'ok' }
    },
    hidden: undefined,
  })

  // Generously past the point where a round that did not wait would have asked.
  await tick()
  await tick()
  await tick()
  assert.deepEqual(asked, [], 'no model is asked, and no verdict judged, before the cache is in memory')
  assert.equal(state.probeRun.running, false, 'and no round is announced as in progress')

  settleWarm()
  await round
  assert.deepEqual(asked, ['a-free'], 'the round runs once the cache has landed')
  assert.equal(state.probeRun.done, 1)
})

test('a catalogue refresh does not overwrite a probe round that is in flight', async () => {
  // A 200 refresh re-adopts the whole cache record, and `adopt` is also what
  // restores the finished-round report at startup. With both unconditional, a
  // refresh during a round swapped the live `probeRun` (running:true) for the
  // previous round's snapshot (running:false, done:2) — and the round carried
  // on counting `done` on the object that had been swapped in, so the panel
  // reported 4/2 and persisted the wrong tally.
  //
  // The 304 path never reaches `adopt`, which is why it never showed this.
  await withTempDir(async (dir) => {
    const clock = { t: 1_000_000 }
    let hold = false
    let enterRound = () => undefined
    let releaseRound = () => undefined
    const paused = new Promise((resolve) => {
      enterRound = resolve
    })
    const held = new Promise((resolve) => {
      releaseRound = resolve
    })

    const probe = async (model) => {
      if (hold && model.id === 'big-pickle') {
        enterRound()
        await held
      }
      return { kind: 'ok' }
    }
    const fetchImpl = listFetch()

    const catalog = catalogWith({ dir, clock, fetchImpl, probe })
    await catalog.forceRefresh()
    await catalog.forceProbes()
    const finished = catalog.probeProgress()
    assert.equal(finished.running, false, 'the first round finished')
    assert.ok(finished.done > 0)

    pastProbeFloor(clock)
    hold = true
    const round = catalog.forceProbes()
    await paused
    const running = catalog.probeProgress()
    assert.equal(running.running, true, 'the second round is in flight')

    // A real body, so this is the 200 branch and not the 304 one.
    await catalog.forceRefresh()
    const afterRefresh = catalog.probeProgress()
    assert.equal(afterRefresh.running, true, 'a refresh leaves a live round alone')
    assert.equal(afterRefresh.done, running.done, 'and does not rewind its tally')

    releaseRound()
    await round
    const final = catalog.probeProgress()
    assert.equal(final.running, false)
    assert.equal(final.done, running.total, 'the round finished exactly once')
    const persisted = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.equal(persisted.lastRound.done, running.total, 'and that is what was persisted')
    assert.ok(
      persisted.lastRound.done <= persisted.lastRound.total,
      'a tally can never exceed the round it describes',
    )
  })
})

test('a channel the probe measured is the one the model is routed on, across restarts', async () => {
  // Everything about a model's channel is inference until something MEASURES
  // it: a builtin table entry, the list's own declaration, or a provider default. That
  // inference is what sends a request down a channel the model is not served on,
  // and the answer it gets back — "model not supported" — is indistinguishable
  // from a dead model without asking the other channel.
  //
  // The sweep exists to ask. But the sweep's answer was thrown away: the probe
  // reported `ok` on the second channel and the model went on being routed by
  // the first, so the very failure the probe had just ruled out came straight
  // back on the next chat.
  await withTempDir(async (dir) => {
    const clock = { t: 1_000_000 }
    const cache = join(dir, 'catalog.json')
    // big-pickle is inferred onto openai-completions by the fixture. This prober
    // says it answered on the other one.
    const probe = async (model) =>
      model.id === 'big-pickle' ? { kind: 'ok', api: 'openai-responses', ms: 120 } : { kind: 'ok' }

    const catalog = catalogWith({
      dir,
      clock,
      fetchImpl: listFetch(),
      probe,
    })
    await catalog.forceRefresh()
    // What inference alone put on every model, before anything measured one.
    const inferred = Object.fromEntries(catalog.current().models.map((m) => [m.id, m.api]))
    await catalog.forceProbes()

    const measured = (c) => c.current().models.find((m) => m.id === 'big-pickle')?.api
    assert.equal(measured(catalog), 'openai-responses', 'the measured channel wins over the inference')

    const onDisk = JSON.parse(await readFile(cache, 'utf8'))
    assert.equal(
      onDisk.probes['big-pickle'].api,
      'openai-responses',
      'and it is on disk, because inference is re-run on every boot',
    )

    // A fresh process over the same directory: the half that was missing.
    const restarted = catalogWith({
      dir,
      clock,
      fetchImpl: scriptedFetch([]),
    })
    await waitFor(() => restarted.current().source === 'official')
    assert.equal(measured(restarted), 'openai-responses', 'a restart does not revert to the inference')

    // And a model nobody measured is left exactly where inference put it — the
    // override is per model, not a wholesale re-route.
    for (const model of restarted.current().models) {
      if (model.id === 'big-pickle') continue
      assert.equal(model.api, inferred[model.id], `${model.id} still follows the catalogue`)
    }
  })
})

test('a refusal never records a channel', async () => {
  // Only an ANSWER names a channel. A refusal is evidence that this one did not
  // work, which is not evidence that another would — recording it would route
  // chat down a channel the probe just watched fail.
  await withTempDir(async (dir) => {
    const probe = async (model) =>
      model.id === 'big-pickle'
        ? { kind: 'dead', reason: 'gone', code: 'dead', http: 404, api: 'openai-responses' }
        : { kind: 'ok' }
    const catalog = catalogWith({
      dir,
      fetchImpl: listFetch(),
      probe,
    })
    await catalog.forceRefresh()
    await catalog.forceProbes()
    const record = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8')).probes['big-pickle']
    assert.equal(record.verdict, 'dead')
    assert.equal(record.api, undefined, 'a dead verdict carries no channel')
  })
})

test('a model is routed the moment its probe answers, not when the round ends', async () => {
  // Per-model results are painted as they land, so a model the panel is already
  // showing as working must already be routed the way it worked. Applying the
  // measured channel when the round FINISHED left a visibly successful model
  // still going down the channel the probe had just ruled out — for as long as
  // the rest of the (sequential) round took, which on a slow model is the full
  // 15 s timeout per remaining model.
  //
  // The cache write must stay once per round: a half-finished round must not be
  // read back as a complete set of verdicts.
  await withTempDir(async (dir) => {
    const clock = { t: 1_000_000 }
    let hold = false
    let enterHold = () => undefined
    let releaseHold = () => undefined
    const paused = new Promise((resolve) => {
      enterHold = resolve
    })
    const held = new Promise((resolve) => {
      releaseHold = resolve
    })

    const probe = async (model) => {
      // big-pickle is first and answers on the channel inference did NOT pick.
      if (model.id === 'big-pickle') return { kind: 'ok', api: 'openai-responses', ms: 120 }
      if (hold && model.id === 'deepseek-v4-flash-free') {
        enterHold()
        await held
      }
      return { kind: 'ok' }
    }
    const api = (c, id) => c.current().models.find((m) => m.id === id)?.api

    const catalog = catalogWith({
      dir,
      clock,
      fetchImpl: listFetch(),
      probe,
    })
    await catalog.forceRefresh()
    assert.equal(api(catalog, 'big-pickle'), 'openai-completions', 'inference to begin with')

    hold = true
    const round = catalog.forceProbes()
    await paused
    const running = catalog.probeProgress()
    assert.equal(running.running, true, 'the round is still going')
    assert.equal(
      api(catalog, 'big-pickle'),
      'openai-responses',
      'the answered model is already routed, mid-round',
    )
    assert.equal(
      api(catalog, 'deepseek-v4-flash-free'),
      channelFor(entryFor('deepseek-v4-flash-free')),
      'and a model that has not answered yet is untouched',
    )

    releaseHold()
    await round
    const onDisk = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8'))
    assert.equal(
      onDisk.probes['big-pickle'].api,
      'openai-responses',
      'the measurement is persisted when the round writes',
    )
    assert.equal(
      Object.keys(onDisk.probes).length,
      catalog.probeProgress().total,
      'one write per round, carrying every verdict at once',
    )
  })
})
