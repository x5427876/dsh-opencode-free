import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const repo = fileURLToPath(new URL('..', import.meta.url))
const script = join(repo, 'scripts/dsh-bump.mjs')
const PINNED = ['package.json', 'README.md', 'README.zh-TW.md', 'AGENTS.md', 'docs/compat-run.md', 'src/index.ts']
const HISTORY = 'docs/protocol-notes.md'
const pin = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')).peerDependencies['@deepseek-ai/dsh-llm']

// The adapter manifest the bump reads; the registry is replaced by this file.
const adapterOf = (version, dependencies = {}) => ({ name: '@deepseek-ai/dsh-llm-pi-ai', version, dependencies })

async function bump(t, version, adapter = adapterOf(version)) {
  const root = await mkdtemp(join(tmpdir(), 'opf-dsh-bump-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of [...PINNED, HISTORY]) await cp(join(repo, name), join(root, name))
  await writeFile(join(root, 'adapter.json'), JSON.stringify(adapter))
  const result = spawnSync(process.execPath, [script, version, '--adapter', 'adapter.json'], { cwd: root, encoding: 'utf8' })
  const read = (name) => readFile(join(root, name), 'utf8')
  return { ...result, read }
}

test('a bump moves every file that names the pin and keeps dated history', async (t) => {
  const result = await bump(t, '9.8.7-rc.1')
  assert.equal(result.status, 0, result.stderr)
  for (const name of PINNED) {
    const text = await result.read(name)
    assert.ok(!text.includes(pin), `${name} no longer names ${pin}`)
    assert.ok(text.includes('9.8.7-rc.1'), `${name} names the new DSH`)
  }
  const peers = JSON.parse(await result.read('package.json')).peerDependencies
  assert.equal(peers['@deepseek-ai/dsh-llm'], '9.8.7-rc.1')
  assert.equal(peers['@deepseek-ai/dsh-llm-pi-ai'], '9.8.7-rc.1')
  assert.equal(await result.read(HISTORY), await readFile(join(repo, HISTORY), 'utf8'), 'dated measurements keep the version they ran on')
})

test('a bump sets the peers the adapter also depends on to its ranges', async (t) => {
  const before = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')).peerDependencies
  const result = await bump(t, '9.8.7-rc.1', adapterOf('9.8.7-rc.1', {
    '@earendil-works/pi-ai': '^9.1.0',
    '@deepseek-ai/schemastery': '~9.2.0',
    '@deepseek-ai/dsh-brand': '9.8.7-rc.1',
    'left-pad': '^1.0.0',
  }))
  assert.equal(result.status, 0, result.stderr)
  const peers = JSON.parse(await result.read('package.json')).peerDependencies
  assert.equal(peers['@earendil-works/pi-ai'], '^9.1.0')
  assert.equal(peers['@deepseek-ai/schemastery'], '~9.2.0')
  assert.deepEqual(Object.keys(peers), Object.keys(before), 'no peer is added or removed')
  assert.match(result.stdout, /Peer range: @earendil-works\/pi-ai \S+ -> \^9\.1\.0/)
})

test('an adapter manifest for another version is refused and nothing changes', async (t) => {
  const result = await bump(t, '9.8.7-rc.1', adapterOf('9.8.7-rc.0'))
  assert.equal(result.status, 2)
  for (const name of PINNED) assert.equal(await result.read(name), await readFile(join(repo, name), 'utf8'))
})

for (const version of ['', 'latest', '9.8', '9.8.7; rm -rf /']) {
  test(`"${version}" is refused and nothing changes`, async (t) => {
    const result = await bump(t, version)
    assert.equal(result.status, 2)
    for (const name of PINNED) assert.equal(await result.read(name), await readFile(join(repo, name), 'utf8'))
  })
}
