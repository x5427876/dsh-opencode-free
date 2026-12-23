import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { releaseNotes } from '../scripts/release-notes.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const NAMED = ['package.json', 'README.md', 'README.zh-TW.md', 'AGENTS.md']
const read = (root, name) => readFile(join(root, name), 'utf8')
const current = JSON.parse(await read(repo, 'package.json')).version
const [major, minor, patch] = current.split('.').map(Number)

async function setVersion(t, wanted, prepare = () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'opf-version-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of NAMED) await cp(join(repo, name), join(root, name))
  await prepare(root)
  const before = await Promise.all(NAMED.map(name => read(root, name)))
  const result = spawnSync(process.execPath, [join(repo, 'scripts/plugin-version.mjs'), ...wanted], { cwd: root, encoding: 'utf8' })
  return { ...result, before, after: await Promise.all(NAMED.map(name => read(root, name))) }
}

for (const [wanted, version] of [
  ['patch', `${major}.${minor}.${patch + 1}`],
  ['minor', `${major}.${minor + 1}.0`],
  ['major', `${major + 1}.0.0`],
  ['99.1.2', '99.1.2'],
]) {
  test(`setting the version to ${wanted} changes only the plugin version`, async (t) => {
    const { status, stderr, before, after } = await setVersion(t, [wanted])
    assert.equal(status, 0, stderr)
    assert.equal(JSON.parse(after[0]).version, version)
    assert.deepEqual(after, before.map(text => text.split(current).join(version)))
  })
}

test('a version that is not newer, a prerelease or a wrong call changes nothing', async (t) => {
  for (const wanted of [[current], ['0.0.1'], ['99.0.0-rc.1'], ['next'], [], ['patch', 'minor']]) {
    const { status, before, after } = await setVersion(t, wanted)
    assert.equal(status, 2, wanted.join(' '))
    assert.deepEqual(after, before)
  }
})

test('a file that lost its version stops the change before anything is written', async (t) => {
  const { status, stderr, before, after } = await setVersion(t, ['patch'], root => writeFile(join(root, 'AGENTS.md'), 'no version here'))
  assert.equal(status, 2)
  assert.match(stderr, /AGENTS\.md does not contain/)
  assert.deepEqual(after, before)
})

const notes = (extra) => releaseNotes({
  version: '2.4.0', dsh: '1.0.1', previous: { version: '2.3.0', dsh: '1.0.0' },
  changes: ['fix: one (#1)'], runUrl: 'https://run', repoUrl: 'https://repo', node: 'v24.0.0', ...extra,
})

test('release notes name the exact DSH, the changes and what was not verified', () => {
  const text = notes()
  assert.match(text, /^\*\*Supports DeepSeek Harness 1\.0\.1\*\* \(exact\)\. .*stay on 2\.3\.0 for DSH 1\.0\.0\./)
  assert.match(text, /- fix: one \(#1\)/)
  assert.match(text, /Not verified by this run: live requests/)
  assert.match(text, /add dsh-opencode-free@2\.4\.0/)
})

test('release notes only mention an older DSH when the supported one moved', () => {
  const text = notes({ previous: { version: '2.3.0', dsh: '1.0.1' }, changes: [] })
  assert.doesNotMatch(text, /stay on/)
  assert.match(text, /No change to the plugin's own code/)
})

test('only the staging job holds the npm identity, and it runs no repository code', async () => {
  const workflow = await read(repo, '.github/workflows/release.yml')
  const [, stage] = workflow.split(/^  stage:$/m)
  assert.equal(workflow.match(/id-token: write/g).length, 1)
  assert.match(stage, /id-token: write/)
  assert.doesNotMatch(stage, /actions\/checkout|pnpm|contents: write|scripts\//)
  assert.doesNotMatch(workflow, /npm publish|npm stage approve/)
})
