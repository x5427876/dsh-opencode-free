// Drafts the GitHub Release notes for the checked-out commit. The release workflow runs
// it after every check passed; the maintainer may edit the draft before approving.
//
//   RUN_URL=<workflow run> node scripts/release-notes.mjs
//
// Needs full git history with tags.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const pinOf = pkg => pkg.peerDependencies['@deepseek-ai/dsh-llm']

export function releaseNotes({ version, dsh, previous, changes, runUrl, repoUrl, node }) {
  return [
    `**Supports DeepSeek Harness ${dsh}** (exact).${previous.dsh === dsh ? '' : ` Older DSH versions are not supported by this release; stay on ${previous.version} for DSH ${previous.dsh}.`}`,
    '',
    '## Highlights',
    '',
    ...(changes.length ? changes.map(subject => `- ${subject}`) : ['- No change to the plugin\'s own code.']),
    '',
    `[All changes since ${previous.version}](${repoUrl}/compare/v${previous.version}...v${version})`,
    '',
    '## Compatibility and limitations',
    '',
    `- Requires DeepSeek Harness \`${dsh}\` exactly.`,
    '- Anonymous access is best effort: the free tier is a shared per-IP bucket that upstream can gate without notice. See the usage guide for the optional Zen key.',
    '',
    '## Validation',
    '',
    `[GitHub Actions](${runUrl}), \`ubuntu-latest\`, Node ${node}, before the tarball was attached:`,
    '',
    '- `pnpm run check`: pass.',
    `- \`pnpm replay --dsh ${dsh}\`: pass (offline, isolated headless profile).`,
    '- Not verified by this run: live requests, Web and Desktop UI, macOS and Windows.',
    '',
    '## Install',
    '',
    '```sh',
    `dsh plugin --profile web add dsh-opencode-free@${version}`,
    '```',
  ].join('\n')
}

function main() {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const tag = git('describe', '--tags', '--abbrev=0', '--match', 'v*')
  const before = JSON.parse(git('show', `${tag}:package.json`))
  return releaseNotes({
    version: pkg.version,
    dsh: pinOf(pkg),
    previous: { version: before.version, dsh: pinOf(before) },
    changes: git('log', '--reverse', '--format=%s', `${tag}..HEAD`, '--', 'src', 'cordis.patch.yml').split('\n').filter(Boolean),
    runUrl: process.env.RUN_URL,
    repoUrl: pkg.homepage,
    node: process.version,
  })
}

if (process.argv[1]?.endsWith('release-notes.mjs')) console.log(main())
