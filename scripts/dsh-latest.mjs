// Answers whether DSH's npm `latest` is newer than this package's exact peer pin.
// Prints `none` or `bump <version>`; any failure exits 2 with nothing on stdout,
// so a broken query is never read as "no new version".
import { readFileSync } from 'node:fs'
import { compare, parse } from './semver.mjs'

const DIST_TAGS = 'https://registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags'

function unverified(message) {
  const error = new Error(`${message}; DSH latest is unverified.`)
  error.exitCode = 2
  throw error
}

async function latest() {
  let response
  try {
    response = await fetch(DIST_TAGS, { signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json' } })
  } catch {
    unverified('npm query failed (network or timeout)')
  }
  if (!response.ok) unverified(`npm answered HTTP ${response.status}`)
  let tags
  try {
    tags = await response.json()
  } catch {
    unverified('npm returned invalid metadata')
  }
  const version = tags?.latest
  if (typeof version !== 'string' || !parse(version)) unverified('npm metadata has no valid latest version')
  return version
}

async function main() {
  const pin = JSON.parse(readFileSync('package.json', 'utf8')).peerDependencies?.['@deepseek-ai/dsh-llm']
  if (typeof pin !== 'string' || !parse(pin)) unverified('package.json does not pin one exact DSH version')
  const version = await latest()
  console.log(compare(parse(version), parse(pin)) > 0 ? `bump ${version}` : 'none')
}

try {
  await main()
} catch (error) {
  console.error(error.exitCode ? error.message : 'DSH latest check could not finish; DSH latest is unverified.')
  process.exitCode = 2
}
