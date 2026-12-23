// Answers whether the official OpenCode CLI's npm `latest` changed the request format
// the plugin follows. It captures the new release's main request on a local server
// (nothing goes to Zen and no anonymous quota is spent) and compares its fingerprint
// with the committed capture baseline.
//
//   node scripts/opencode-latest.mjs [--out <file>] [--timeout <seconds>]
//   node scripts/opencode-latest.mjs --rebaseline
//
// Prints `none`, `same <version>`, `changed <version>` or `rebaseline <version>`,
// followed by one line per difference. `--rebaseline` captures the version the plugin
// follows now and writes it as the baseline. Any failure exits 2 with nothing on
// stdout, so a broken check is never read as "no change". The daily live check runs
// this only after Zen refused the plugin while admitting the official CLI (ADR 0011).
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { DEFAULT_MODEL, isolatedCli, latestCli, officialBinary, officialFreeModels, unverified } from './opencode-cli.mjs'
import { compareFingerprints, fingerprintOf } from './opencode-fingerprint.mjs'
import { compare, parse } from './semver.mjs'

const VERSION_SOURCE = 'src/zen-identity.ts'
const VERSION_CONSTANT = /export const OPENCODE_CLI_VERSION = "([^"]+)";/
const BASELINE = 'docs/opencode-cli-baseline.json'
/** The provider path the capture config sets; the official one is read from the model list. */
const BASE_PATH = '/inference/v1'

function followedVersion() {
  const version = VERSION_CONSTANT.exec(readFileSync(VERSION_SOURCE, 'utf8'))?.[1]
  if (!parse(version)) unverified(`${VERSION_SOURCE} has no valid OPENCODE_CLI_VERSION`)
  return version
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
  const { dirs, env } = isolatedCli(root)
  mkdirSync(join(dirs.config, 'opencode'))
  writeFileSync(join(dirs.config, 'opencode', 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    provider: { opencode: { options: { baseURL: `http://127.0.0.1:${server.address().port}${BASE_PATH}` } } },
  }))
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
  const { values } = parseArgs({ options: { rebaseline: { type: 'boolean' }, out: { type: 'string' }, timeout: { type: 'string', default: '120' } } })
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
  console.log([`${result.kind} ${latest}`, ...result.lines].join('\n'))
}

try {
  await main()
} catch (error) {
  console.error(`${error.message}; the OpenCode CLI request format is unverified.`)
  process.exitCode = 2
}
