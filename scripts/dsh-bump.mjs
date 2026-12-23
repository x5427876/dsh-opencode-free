// Moves the exact DSH pin to <version> in every file that names it (standards C1)
// and sets every other peer the adapter also depends on (pi-ai, schemastery) to the
// adapter's range, so one copy of each is installed. Dated measurements elsewhere
// keep the version they ran on. Other peers and the release notes still need a
// reading (see docs/release.md).
//
//   node scripts/dsh-bump.mjs <version> [--adapter <manifest.json>]
//
// Without --adapter, the adapter manifest comes from the npm registry.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const PINNED = ['package.json', 'README.md', 'README.zh-TW.md', 'AGENTS.md', 'docs/compat-run.md', 'src/index.ts']
const ADAPTER = '@deepseek-ai/dsh-llm-pi-ai'
const VERSION = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i
const USAGE = 'Usage: node scripts/dsh-bump.mjs <exact DSH version> [--adapter <manifest.json>]'

const refuse = (message) => { throw Object.assign(new Error(message), { exitCode: 2 }) }

async function adapterManifest(version, file) {
  if (file !== undefined) return JSON.parse(readFileSync(file, 'utf8'))
  const response = await fetch(`https://registry.npmjs.org/${ADAPTER}/${version}`, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) refuse(`${ADAPTER}@${version} is not on npm (HTTP ${response.status}).`)
  return await response.json()
}

async function main() {
  let values, positionals
  try {
    ({ values, positionals } = parseArgs({ options: { adapter: { type: 'string' } }, allowPositionals: true }))
  } catch {
    refuse(USAGE)
  }
  const version = positionals[0] ?? ''
  if (positionals.length !== 1 || !VERSION.test(version)) refuse(USAGE)
  const pkgText = readFileSync('package.json', 'utf8')
  const pin = JSON.parse(pkgText).peerDependencies?.['@deepseek-ai/dsh-llm']
  if (typeof pin !== 'string' || !VERSION.test(pin)) refuse('package.json does not pin one exact DSH version.')
  if (pin === version) refuse(`DSH is already pinned to ${version}.`)

  const adapter = await adapterManifest(version, values.adapter)
  if (adapter?.version !== version) refuse(`The ${ADAPTER} manifest is not version ${version}.`)
  const adapterRanges = { ...adapter.peerDependencies, ...adapter.dependencies }

  const files = new Map(PINNED.map(name => [name, readFileSync(name, 'utf8')]))
  for (const [name, text] of files) {
    if (!text.includes(pin)) refuse(`${name} does not name the pinned DSH ${pin}.`)
    files.set(name, text.split(pin).join(version))
  }
  const pkg = JSON.parse(files.get('package.json'))
  const ranges = []
  for (const [name, range] of Object.entries(pkg.peerDependencies)) {
    const wanted = adapterRanges[name]
    if (name.startsWith('@deepseek-ai/dsh-') || typeof wanted !== 'string' || wanted === range) continue
    pkg.peerDependencies[name] = wanted
    ranges.push(`${name} ${range} -> ${wanted}`)
  }
  files.set('package.json', `${JSON.stringify(pkg, null, 2)}\n`)
  for (const [name, text] of files) writeFileSync(name, text)
  console.log(`DSH pin moved from ${pin} to ${version}.`)
  for (const line of ranges) console.log(`Peer range: ${line}`)
}

try {
  await main()
} catch (error) {
  console.error(error.exitCode ? error.message : `DSH bump failed: ${error.message}`)
  process.exitCode = 2
}
