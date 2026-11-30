import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const script = fileURLToPath(new URL('../scripts/opencode-latest.mjs', import.meta.url))
const platform = `${process.platform}-${process.arch}`
const asset = { 'linux-x64': 'opencode-linux-x64.tar.gz', 'linux-arm64': 'opencode-linux-arm64.tar.gz', 'darwin-arm64': 'opencode-darwin-arm64.zip', 'darwin-x64': 'opencode-darwin-x64.zip' }[platform]
const skip = asset ? false : `no OpenCode release asset for ${platform}`

const READ = { name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } } } }

// A stand-in for the official CLI: it reads the capture config and sends a title
// request and then (unless told otherwise) a main request built from the run's paths.
function fakeCli(mode, tools) {
  return `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const mode = ${JSON.stringify(mode)}
if (mode === 'hang') setInterval(() => {}, 1000)
else (async () => {
  const config = JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8'))
  const url = config.provider.opencode.options.baseURL + '/chat/completions'
  const model = process.argv[process.argv.indexOf('-m') + 1].replace('opencode/', '')
  const headers = { 'content-type': 'application/json', 'user-agent': 'opencode/latest/' + fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8') + '/cli', 'x-opencode-session': 'ses_' + Date.now() }
  const send = body => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) }).then(r => r.text())
  await send({ model, stream: true, messages: [{ role: 'user', content: 'title' }] })
  if (mode === 'title-only') return
  const tools = ${JSON.stringify(tools)}.map(t => ({ type: 'function', function: { ...t, description: t.description + ' Work in ' + process.cwd() + '.' } }))
  const env = '<env>\\n  Working directory: ' + process.cwd() + '\\n  Platform: ' + process.platform + '\\n</env>'
  await send({ model, stream: true, messages: [{ role: 'system', content: env }, { role: 'user', content: 'say hi' }], tools })
})()
`
}

/**
 * Runs the script in a fresh repository copy whose followed CLI version is
 * `followed`. `upstream` sets npm's latest, the official free models, the CLI the
 * release ships and whether SHA256SUMS matches it.
 */
async function check(t, { followed = '2.4.2', baseline, latest = '2.4.3', free = ['deepseek-v4.1-flash-free'], mode = 'normal', tools = [READ], badSum = false, args = [] }) {
  const root = await mkdtemp(join(tmpdir(), 'opf-opencode-latest-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'src'))
  await mkdir(join(root, 'scripts'))
  await mkdir(join(root, 'docs'))
  await writeFile(join(root, 'src', 'zen-provider.ts'), `export const OPENCODE_CLI_VERSION = "${followed}";\n`)
  await writeFile(join(root, 'scripts', 'reverify.sh'), `UA="opencode/latest/${followed}/cli dsh-opencode-free/0.7.0"\n`)
  if (baseline) await writeFile(join(root, 'docs', 'opencode-cli-baseline.json'), JSON.stringify(baseline))

  const release = join(root, 'release')
  await mkdir(join(release, 'pkg'), { recursive: true })
  await writeFile(join(release, 'pkg', 'opencode'), fakeCli(mode, tools), { mode: 0o755 })
  await writeFile(join(release, 'pkg', 'VERSION'), latest)
  const archive = join(release, asset)
  const packed = asset.endsWith('.zip')
    ? spawnSync('zip', ['-qr', archive, 'opencode', 'VERSION'], { cwd: join(release, 'pkg') })
    : spawnSync('tar', ['-czf', archive, 'opencode', 'VERSION'], { cwd: join(release, 'pkg') })
  assert.equal(packed.status, 0, String(packed.stderr))
  const sum = badSum ? '0'.repeat(64) : createHash('sha256').update(await readFile(archive)).digest('hex')

  const routes = {
    'https://registry.npmjs.org/-/package/@opencode/cli/dist-tags': { json: { latest, dev: '0.0.0-dev-9' } },
    'https://opencode.ai/inference/openai/v1/models': {
      json: { data: [...free.map(id => ({ id, type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } }, api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/openai/v1' } } })), { id: 'paid', type: 'chat', cost: { text: { input: { price: 1 }, output: { price: 1 } } } }] },
    },
    [`https://github.com/anomalyco/opencode/releases/download/v${latest}/SHA256SUMS`]: { text: `${sum}  ${asset}\n${'1'.repeat(64)}  other.zip\n` },
    [`https://github.com/anomalyco/opencode/releases/download/v${followed}/SHA256SUMS`]: { text: `${sum}  ${asset}\n` },
    [`https://github.com/anomalyco/opencode/releases/download/v${latest}/${asset}`]: { file: archive },
    [`https://github.com/anomalyco/opencode/releases/download/v${followed}/${asset}`]: { file: archive },
  }
  await writeFile(join(root, 'routes.json'), JSON.stringify(routes))
  const preload = join(root, 'offline.mjs')
  await writeFile(preload, `
    import { readFileSync } from 'node:fs'
    const routes = JSON.parse(readFileSync(new URL('./routes.json', import.meta.url)))
    globalThis.fetch = async (url, options = {}) => {
      if ((options.method ?? 'GET') !== 'GET') throw new Error('Writes forbidden')
      const route = routes[String(url)]
      if (!route) throw new Error('network down: ' + url)
      if (route.file) return new Response(readFileSync(route.file))
      return new Response(route.text ?? JSON.stringify(route.json))
    }
  `)
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script, '--timeout', '5', ...args], { cwd: root, encoding: 'utf8' })
  const read = async file => readFile(join(root, file), 'utf8').catch(() => undefined)
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr, read }
}

/** Records the followed version's capture as the baseline, as the maintainer does once. */
async function recordedBaseline(t, options = {}) {
  const result = await check(t, { ...options, latest: '2.4.2', args: ['--rebaseline'] })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'baseline 2.4.2 deepseek-v4.1-flash-free')
  return JSON.parse(await result.read('docs/opencode-cli-baseline.json'))
}

test('--rebaseline records the followed version without any Zen request', { skip }, async (t) => {
  const baseline = await recordedBaseline(t)
  assert.equal(baseline.cliVersion, '2.4.2')
  assert.equal(baseline.platform, platform)
  assert.equal(baseline.tools[0].description, 'Read a file. Work in <workdir>.')
  assert.deepEqual(baseline.env, ['Working directory', 'Platform'])
})

test('a latest that is not newer is a no-op', { skip }, async (t) => {
  const result = await check(t, { baseline: await recordedBaseline(t), latest: '2.4.2' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'none')
})

test('an unchanged request format reports same and --apply moves the followed version', { skip }, async (t) => {
  const baseline = await recordedBaseline(t)
  assert.equal((await check(t, { baseline })).stdout, 'same 2.4.3')
  const applied = await check(t, { baseline, args: ['--apply'] })
  assert.equal(applied.status, 0, applied.stderr)
  assert.equal(applied.stdout, 'same 2.4.3')
  assert.match(await applied.read('src/zen-provider.ts'), /OPENCODE_CLI_VERSION = "2\.4\.3"/)
  assert.match(await applied.read('scripts/reverify.sh'), /opencode\/latest\/2\.4\.3\/cli/)
  assert.equal(JSON.parse(await applied.read('docs/opencode-cli-baseline.json')).cliVersion, '2.4.3')
})

test('a changed tool reports changed, writes the capture with --out and leaves the baseline', { skip }, async (t) => {
  const baseline = await recordedBaseline(t)
  const result = await check(t, { baseline, tools: [{ ...READ, description: 'Read any file.' }], args: ['--apply', '--out', 'capture.json'] })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'changed 2.4.3\ntool read: description changed')
  assert.equal(JSON.parse(await result.read('capture.json')).tools[0].description, 'Read any file. Work in <workdir>.')
  assert.equal(JSON.parse(await result.read('docs/opencode-cli-baseline.json')).cliVersion, '2.4.2')
  assert.match(await result.read('src/zen-provider.ts'), /"2\.4\.2"/)
})

test('a baseline model gone from the free list is captured with another model and not compared', { skip }, async (t) => {
  const baseline = await recordedBaseline(t)
  const result = await check(t, { baseline, free: ['b-free', 'a-free'], args: ['--apply'] })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'rebaseline 2.4.3\nbaseline model deepseek-v4.1-flash-free is not in the official free list; captured with a-free')
  assert.equal(JSON.parse(await result.read('docs/opencode-cli-baseline.json')).model, 'deepseek-v4.1-flash-free')
})

for (const [name, options, reason] of [
  ['a release that does not match SHA256SUMS', { badSum: true }, /does not match SHA256SUMS/],
  ['a CLI that sends only the title request', { mode: 'title-only' }, /no main request/],
  ['a CLI that never finishes', { mode: 'hang' }, /did not finish within 5s/],
  ['a missing baseline', { baseline: null }, /baseline\.json is missing/],
]) {
  test(`${name} exits 2 with nothing on stdout`, { skip }, async (t) => {
    const baseline = options.baseline === null ? undefined : await recordedBaseline(t)
    const result = await check(t, { ...options, baseline })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, reason)
    assert.match(result.stderr, /unverified/)
  })
}

test('a baseline captured on another platform exits 2 before any download', { skip }, async (t) => {
  const baseline = { ...(await recordedBaseline(t)), platform: 'windows-x64' }
  const result = await check(t, { baseline })
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /captured on windows-x64/)
})
