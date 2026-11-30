// Answers whether the official OpenCode CLI's npm `latest` changed the request format
// the plugin follows. It captures the new release's main request on a local server
// (nothing goes to Zen and no anonymous quota is spent) and compares its fingerprint
// with the committed capture baseline.
//
//   node scripts/opencode-latest.mjs [--apply] [--out <file>] [--timeout <seconds>]
//   node scripts/opencode-latest.mjs --rebaseline
//
// Prints `none`, `same <version>`, `changed <version>` or `rebaseline <version>`,
// followed by one line per difference. `--apply` records a `same` release as the
// new baseline and moves the plugin's CLI version to it. `--rebaseline` captures the
// version the plugin follows now and writes it as the baseline. Any failure exits 2
// with nothing on stdout, so a broken check is never read as "no change".
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { compareFingerprints, fingerprintOf } from './opencode-fingerprint.mjs'
import { compare, parse } from './semver.mjs'

const DIST_TAGS = 'https://registry.npmjs.org/-/package/@opencode/cli/dist-tags'
const RELEASES = 'https://github.com/anomalyco/opencode/releases/download'
const OFFICIAL_MODELS = 'https://opencode.ai/inference/openai/v1/models'
const VERSION_SOURCE = 'src/zen-provider.ts'
const VERSION_CONSTANT = /export const OPENCODE_CLI_VERSION = "([^"]+)";/
const REVERIFY = 'scripts/reverify.sh'
const BASELINE = 'docs/opencode-cli-baseline.json'
const DEFAULT_MODEL = 'deepseek-v4.1-flash-free'
/** The provider path the capture config sets; the official one is read from the model list. */
const BASE_PATH = '/inference/v1'

const ASSETS = {
  'linux-x64': 'opencode-linux-x64.tar.gz',
  'linux-arm64': 'opencode-linux-arm64.tar.gz',
  'darwin-arm64': 'opencode-darwin-arm64.zip',
  'darwin-x64': 'opencode-darwin-x64.zip',
}

function unverified(message) {
  const error = new Error(`${message}; the OpenCode CLI request format is unverified.`)
  error.exitCode = 2
  throw error
}

async function fetchOk(url, what, options = {}) {
  let response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(options.timeout ?? 15_000), headers: options.headers })
  } catch {
    unverified(`${what} failed (network or timeout)`)
  }
  if (!response.ok) unverified(`${what} answered HTTP ${response.status}`)
  return response
}

async function jsonOf(response, what) {
  try {
    return await response.json()
  } catch {
    unverified(`${what} returned invalid JSON`)
  }
}

async function latestCli() {
  const tags = await jsonOf(await fetchOk(DIST_TAGS, 'npm query'), 'npm query')
  if (!parse(tags?.latest)) unverified('npm metadata has no valid latest version')
  return tags.latest
}

function followedVersion() {
  const version = VERSION_CONSTANT.exec(readFileSync(VERSION_SOURCE, 'utf8'))?.[1]
  if (!parse(version)) unverified(`${VERSION_SOURCE} has no valid OPENCODE_CLI_VERSION`)
  return version
}

/** Free conversational models in the official list, with their Chat Completions `base_url`. */
async function officialFreeModels(cliVersion) {
  const body = await jsonOf(
    await fetchOk(OFFICIAL_MODELS, 'official model list', { headers: { Authorization: 'Bearer public', 'User-Agent': `opencode/latest/${cliVersion}/cli`, 'x-opencode-client': 'cli' } }),
    'official model list',
  )
  if (!Array.isArray(body?.data)) unverified('official model list schema changed')
  const zero = value => value === undefined || value === 0
  return body.data
    .filter(entry => typeof entry?.id === 'string' && entry.type === 'chat')
    .filter(({ cost }) => cost?.text?.input?.price === 0 && cost?.text?.output?.price === 0 && zero(cost.text.input.cache?.read) && zero(cost.text.input.cache?.write))
    .map(entry => ({ id: entry.id, baseUrl: entry.api?.['chat-completions']?.base_url ?? entry.api?.responses?.base_url ?? null }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** Downloads the release asset for this host, checks it against SHA256SUMS and unpacks it. */
async function officialBinary(version, platform, root) {
  const asset = ASSETS[platform]
  if (!asset) unverified(`no OpenCode CLI release asset for ${platform}`)
  const sums = await (await fetchOk(`${RELEASES}/v${version}/SHA256SUMS`, 'SHA256SUMS download')).text()
  const expected = sums.split('\n').map(line => line.trim().split(/\s+/)).find(([, name]) => name?.replace(/^\*/, '') === asset)?.[0]
  if (!/^[\da-f]{64}$/i.test(expected ?? '')) unverified(`SHA256SUMS has no entry for ${asset}`)
  const bytes = Buffer.from(await (await fetchOk(`${RELEASES}/v${version}/${asset}`, `${asset} download`, { timeout: 300_000 })).arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== expected.toLowerCase()) unverified(`${asset} does not match SHA256SUMS`)
  const archive = join(root, asset)
  const unpacked = join(root, 'cli')
  mkdirSync(unpacked)
  writeFileSync(archive, bytes)
  const result = asset.endsWith('.zip')
    ? spawnSync('unzip', ['-q', archive, '-d', unpacked])
    : spawnSync('tar', ['-xzf', archive, '-C', unpacked])
  if (result.status !== 0) unverified(`${asset} could not be unpacked`)
  const find = dir => readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? find(path) : name === 'opencode' ? [path] : []
  })
  const binary = find(unpacked)[0]
  if (!binary) unverified(`${asset} has no opencode binary`)
  chmodSync(binary, 0o755)
  return binary
}

function respond(request, response) {
  if (request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: [] }))
    return
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  if (request.url.includes('/responses')) {
    const message = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hi', annotations: [] }] }
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    event('response.created', { response: { id: 'resp_1', object: 'response', created_at: 0, model: 'm', status: 'in_progress', output: [] } })
    event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } })
    event('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'hi' })
    event('response.output_item.done', { output_index: 0, item: message })
    event('response.completed', { response: { id: 'resp_1', object: 'response', created_at: 0, model: 'm', status: 'completed', output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
  } else {
    const chunk = data => response.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', ...data })}\n\n`)
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] })
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
    response.write('data: [DONE]\n\n')
  }
  response.end()
}

/** Runs the official CLI once against a local capture server and returns its main request. */
async function captureMainRequest(binary, model, root, timeoutSeconds) {
  const requests = []
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        body = undefined
      }
      requests.push({ method: request.method, path: request.url, headers: request.headers, body })
      respond(request, response)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const dirs = Object.fromEntries(['work', 'home', 'config', 'data', 'cache', 'state'].map(name => [name, join(root, name)]))
  for (const dir of Object.values(dirs)) mkdirSync(dir)
  mkdirSync(join(dirs.config, 'opencode'))
  writeFileSync(join(dirs.config, 'opencode', 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    provider: { opencode: { options: { baseURL: `http://127.0.0.1:${server.address().port}${BASE_PATH}` } } },
  }))
  // Only these variables reach the CLI, so no key or user configuration leaks into the capture.
  const env = {
    PATH: process.env.PATH,
    HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache,
    XDG_STATE_HOME: dirs.state,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  }
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(binary, ['run', '--standalone', '--auto', '-m', `opencode/${model}`, 'say hi'], { cwd: dirs.work, env, stdio: 'ignore' })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(Object.assign(new Error(`the CLI did not finish within ${timeoutSeconds}s`), { exitCode: 2 }))
      }, timeoutSeconds * 1000)
      child.on('error', () => {
        clearTimeout(timer)
        reject(Object.assign(new Error('the CLI could not start'), { exitCode: 2 }))
      })
      child.on('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  } catch (error) {
    unverified(error.message)
  } finally {
    server.close()
  }
  const main = requests.find(request => request.method === 'POST' && Array.isArray(request.body?.tools) && request.body.tools.length > 0)
  if (!main) unverified('the CLI sent no main request (a request with tools)')
  return { request: main, work: realpathSync(dirs.work), home: realpathSync(dirs.home) }
}

function readBaseline() {
  try {
    return JSON.parse(readFileSync(BASELINE, 'utf8'))
  } catch {
    return undefined
  }
}

function writeBaseline(version, print) {
  writeFileSync(BASELINE, `${JSON.stringify({ cliVersion: version, ...print }, null, 2)}\n`)
}

function moveFollowedVersion(version) {
  const source = readFileSync(VERSION_SOURCE, 'utf8')
  writeFileSync(VERSION_SOURCE, source.replace(VERSION_CONSTANT, `export const OPENCODE_CLI_VERSION = "${version}";`))
  const reverify = readFileSync(REVERIFY, 'utf8')
  writeFileSync(REVERIFY, reverify.replace(/opencode\/latest\/[^/]+\/cli/, `opencode/latest/${version}/cli`))
}

async function fingerprintRelease(version, preferredModel, timeoutSeconds) {
  const platform = `${process.platform}-${process.arch}`
  const free = await officialFreeModels(version)
  if (!free.length) unverified('the official list has no free model')
  const chosen = free.find(model => model.id === preferredModel) ?? free[0]
  const root = mkdtempSync(join(tmpdir(), 'opf-opencode-'))
  try {
    const binary = await officialBinary(version, platform, root)
    const { request, work, home } = await captureMainRequest(binary, chosen.id, root, timeoutSeconds)
    return fingerprintOf(request, { cliVersion: version, platform, model: chosen.id, baseUrl: chosen.baseUrl, basePath: BASE_PATH, work, home })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function main() {
  const { values } = parseArgs({ options: { apply: { type: 'boolean' }, rebaseline: { type: 'boolean' }, out: { type: 'string' }, timeout: { type: 'string', default: '120' } } })
  const timeoutSeconds = Number(values.timeout)
  if (!(timeoutSeconds > 0)) unverified('--timeout must be a positive number of seconds')
  const followed = followedVersion()
  const baseline = readBaseline()

  if (values.rebaseline) {
    const print = await fingerprintRelease(followed, baseline?.model ?? DEFAULT_MODEL, timeoutSeconds)
    writeBaseline(followed, print)
    console.log(`baseline ${followed} ${print.model}`)
    return
  }

  if (!baseline) unverified(`${BASELINE} is missing; record one with --rebaseline`)
  const platform = `${process.platform}-${process.arch}`
  if (baseline.platform !== platform) unverified(`the baseline was captured on ${baseline.platform}, this host is ${platform}`)
  const latest = await latestCli()
  if (compare(parse(latest), parse(followed)) <= 0) {
    console.log('none')
    return
  }
  const print = await fingerprintRelease(latest, baseline.model, timeoutSeconds)
  if (values.out) writeFileSync(values.out, `${JSON.stringify({ cliVersion: latest, ...print }, null, 2)}\n`)
  const result = compareFingerprints(baseline, print)
  if (result.kind === 'same' && values.apply) {
    writeBaseline(latest, print)
    moveFollowedVersion(latest)
  }
  console.log([`${result.kind} ${latest}`, ...result.lines].join('\n'))
}

try {
  await main()
} catch (error) {
  console.error(error.exitCode ? error.message : `OpenCode CLI check could not finish (${error.message}); the OpenCode CLI request format is unverified.`)
  process.exitCode = 2
}
