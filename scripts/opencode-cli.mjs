// The official OpenCode CLI as the maintainer scripts use it: npm's latest version, the
// official free model list, and the checksum-verified release binary run in isolation.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from './semver.mjs'

const DIST_TAGS = 'https://registry.npmjs.org/-/package/@opencode/cli/dist-tags'
const RELEASES = 'https://github.com/anomalyco/opencode/releases/download'
const OFFICIAL_MODELS = 'https://opencode.ai/inference/openai/v1/models'
export const DEFAULT_MODEL = 'deepseek-v4.1-flash-free'

const ASSETS = {
  'linux-x64': 'opencode-linux-x64.tar.gz',
  'linux-arm64': 'opencode-linux-arm64.tar.gz',
  'darwin-arm64': 'opencode-darwin-arm64.zip',
  'darwin-x64': 'opencode-darwin-x64.zip',
}

/** Fails a check without an answer: exit 2, never read as "no change". */
export function unverified(message) {
  const error = new Error(message)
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

export async function latestCli() {
  const tags = await jsonOf(await fetchOk(DIST_TAGS, 'npm query'), 'npm query')
  if (!parse(tags?.latest)) unverified('npm metadata has no valid latest version')
  return tags.latest
}

/** Free conversational models in the official list, with their Chat Completions `base_url`. */
export async function officialFreeModels(cliVersion) {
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
export async function officialBinary(version, platform, root) {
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

/**
 * Creates empty directories under `root` and the only environment the CLI gets, so no
 * key or user configuration reaches it.
 */
export function isolatedCli(root) {
  const dirs = Object.fromEntries(['work', 'home', 'config', 'data', 'cache', 'state'].map(name => [name, join(root, name)]))
  for (const dir of Object.values(dirs)) mkdirSync(dir)
  return {
    dirs,
    env: {
      PATH: process.env.PATH,
      HOME: dirs.home,
      XDG_CONFIG_HOME: dirs.config,
      XDG_DATA_HOME: dirs.data,
      XDG_CACHE_HOME: dirs.cache,
      XDG_STATE_HOME: dirs.state,
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    },
  }
}
