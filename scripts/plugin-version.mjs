// Sets the plugin version in every file that names it. Merging that change to main
// prepares the release (docs/release.md).
//
//   node scripts/plugin-version.mjs patch|minor|major|<x.y.z>
import { readFileSync, writeFileSync } from 'node:fs'
import { compare, parse } from './semver.mjs'

const NAME = 'dsh-opencode-free'
/** How each file names the version; every form listed must be present. */
const FORMS = {
  'package.json': [v => `"version": "${v}"`],
  'README.md': [v => `${NAME}@${v}`],
  'README.zh-TW.md': [v => `${NAME}@${v}`],
  'AGENTS.md': [v => `\`v${v}\``, v => `${NAME}@${v}`, v => `${NAME}-${v}.tgz`],
}
const USAGE = 'Usage: node scripts/plugin-version.mjs patch|minor|major|<x.y.z>'

const refuse = (message) => { throw Object.assign(new Error(message), { exitCode: 2 }) }

function nextVersion(current, wanted) {
  const [major, minor, patch] = parse(current).core
  if (wanted === 'major') return `${major + 1}.0.0`
  if (wanted === 'minor') return `${major}.${minor + 1}.0`
  if (wanted === 'patch') return `${major}.${minor}.${patch + 1}`
  // The release workflow publishes to npm's `latest`, so prereleases are not accepted.
  if (!/^\d+\.\d+\.\d+$/.test(wanted ?? '')) refuse(USAGE)
  if (compare(parse(wanted), parse(current)) <= 0) refuse(`${wanted} is not newer than ${current}.`)
  return wanted
}

try {
  if (process.argv.length !== 3) refuse(USAGE)
  const current = JSON.parse(readFileSync('package.json', 'utf8')).version
  const version = nextVersion(current, process.argv[2])
  const files = Object.entries(FORMS).map(([file, forms]) => {
    let text = readFileSync(file, 'utf8')
    for (const form of forms) {
      if (!text.includes(form(current))) refuse(`${file} does not contain ${form(current)}.`)
      text = text.split(form(current)).join(form(version))
    }
    return [file, text]
  })
  for (const [file, text] of files) writeFileSync(file, text)
  console.log(`Plugin version moved from ${current} to ${version}.`)
} catch (error) {
  console.error(error.exitCode ? error.message : `Version change failed: ${error.message}`)
  process.exitCode = 2
}
