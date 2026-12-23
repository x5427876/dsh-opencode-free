import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { judge, liveCheck, renderReport } from '../scripts/live-check.mjs'
import { issueBody, pullRequestBody, STEPS, verifiedMarker } from '../scripts/track-report.mjs'

const report = (exitCode, verdict, extra = {}) => ({
  exitCode,
  acceptance: { requiredLayers: ['L0', 'L1'] },
  catalogue: { error: null },
  warmup: { ok: true, error: null },
  models: [{ id: 'a-free', verdict, reason: `${verdict} reason` }],
  ...extra,
})

/** Runs the check with a scripted compat report and records which later steps ran. */
async function run(compatReport, { official = true } = {}) {
  const calls = []
  const result = await liveCheck({
    compat: async () => compatReport,
    control: async () => { calls.push('control'); return official },
    compare: async () => { calls.push('compare'); return 'changed 2.9.0' },
  })
  return { result, calls }
}

test('an answered plugin asks nothing else', async () => {
  const { result, calls } = await run(report(0, 'ok'))
  assert.equal(result.kind, 'ok')
  assert.deepEqual(calls, [])
})

for (const verdict of ['rate-limited', 'gate-refused']) {
  test(`${verdict} is a refusal only when the official CLI is answered from the same IP`, async () => {
    const refused = await run(report(2, verdict))
    assert.equal(refused.result.kind, 'refused')
    assert.equal(refused.result.comparison, 'changed 2.9.0')
    assert.deepEqual(refused.calls, ['control', 'compare'])

    const dry = await run(report(2, verdict), { official: false })
    assert.equal(dry.result.kind, 'incomplete')
    assert.deepEqual(dry.calls, ['control'], 'no comparison without an observed refusal')
  })
}

test('other failures never reach the official CLI', async () => {
  for (const [input, kind] of [
    [report(1, 'plugin-fault'), 'fault'],
    [report(1, 'unverified', { warmup: { ok: false, error: 'setup: installing DSH exited with code 1' } }), 'fault'],
    [report(2, 'upstream-down'), 'incomplete'],
    [report(2, undefined, { catalogue: { error: 'official model list unavailable' }, warmup: null, models: [] }), 'incomplete'],
    [undefined, 'incomplete'],
  ]) {
    const { result, calls } = await run(input)
    assert.equal(result.kind, kind)
    assert.deepEqual(calls, [])
  }
})

test('a report whose extra picker models fail the run is a fault, not a pass', () => {
  assert.equal(judge(report(1, 'ok')).kind, 'fault')
})

test('the report carries the comparison only for a refusal', () => {
  const context = { dsh: '1.0.0', model: 'a-free' }
  assert.match(renderReport({ kind: 'refused', reason: 'r', comparison: 'changed 2.9.0' }, context), /```\nchanged 2\.9\.0\n```/)
  assert.doesNotMatch(renderReport({ kind: 'ok', reason: 'r' }, context), /```/)
})

const links = { runUrl: 'https://run', repoUrl: 'https://repo', sha: 'abc' }
const allPassed = Object.fromEntries(Object.keys(STEPS).map(step => [step, 0]))

test('only a pull request that passed every step is marked verified', () => {
  const body = codes => pullRequestBody({ version: '1.0.1', plugin: '2.4.0', codes, logs: { check: 'boom', replay: 'fine' }, ...links })
  assert.ok(body(allPassed).includes(verifiedMarker('abc')))
  const failed = body({ install: 0, check: 1, replay: 0 })
  assert.ok(!failed.includes('verified on'))
  assert.match(failed, /pnpm run check \| 失敗（exit 1）/)
  assert.match(failed, /live:check.*\| 未執行/)
  assert.match(failed, /check\.log[\s\S]*boom/)
  assert.doesNotMatch(failed, /replay\.log/)
  assert.ok(!body({ ...allPassed, live: 2 }).includes('verified on'), 'an incomplete live check is not a pass')
})

test('the workflow runs every reported step and looks for the same verified marker', async () => {
  const workflow = await readFile(new URL('../.github/workflows/track.yml', import.meta.url), 'utf8')
  assert.ok(workflow.includes(verifiedMarker('$GITHUB_SHA')))
  assert.deepEqual([...workflow.matchAll(/^ +run ([\w-]+) pnpm /gm)].map(match => match[1]), Object.keys(STEPS))
})

test('the attention issue says when no live result exists', () => {
  assert.match(issueBody(links), /沒有產生結果/)
  assert.match(issueBody({ ...links, live: 'refused here' }), /refused here/)
})
