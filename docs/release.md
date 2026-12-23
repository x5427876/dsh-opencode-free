# Release checklist

Use this for **every plugin release**, including patch releases without a DSH
upgrade. Required policy: [R1–R5](standards.md#8-versioning-and-releases); why it works
this way: [ADR-0012](adr/0012-staged-release.md).

| Step | Who |
| --- | --- |
| 1. Merge a change that raises the plugin version | Maintainer |
| 2. Check, pack, draft the GitHub Release, stage on npm | **Release** workflow |
| 3. Review the draft and approve on npm with 2FA | Maintainer |
| 4. Tag, publish the GitHub Release, verify | **Finish release** workflow |

Nothing is public before step 3. An Agent never runs `npm publish`, `npm stage publish`
or `npm stage approve`, and merges a version change only when the maintainer asks.
Replacing an existing tag or asset requires explicit permission.

## One-time npm setup

On npmjs.com, open the package's **Settings → Trusted publishing** and add a GitHub
Actions publisher: user `x5427876`, repository `dsh-opencode-free`, workflow filename
`release.yml`, no environment. Allow `npm stage publish` only. npm does not check these
values until the workflow uses them.

A new publisher expires unless its first publish succeeds **within 2 days**, so add it
right before the first release and approve that release within the 2 days. If it
expired, delete it, add it again, and re-run the failed `stage` job.

## 1. Raise the version

`pnpm release:version patch|minor|major` updates `package.json`, both READMEs and
`AGENTS.md`; R3 decides which one. The daily DSH pull request already includes a minor
version. Merge only when CI is green and the user-facing documentation is current.

### Only when DSH compatibility changes

`pnpm dsh:latest` prints `none` or `bump <version>` for npm's DSH `latest`
([ADR-0010](adr/0010-exact-pin-tracks-latest.md)). The **Daily upstream check** workflow
runs it and, on a new version, opens or updates one pull request that moves the pin
with `scripts/dsh-bump.mjs`, raises the plugin's minor version, and reports
`pnpm run check`, the offline replay and the live checks ([ADR-0011](adr/0011-daily-live-check.md)). The bump also sets each non-DSH
peer the adapter depends on (pi-ai, schemastery) to the adapter's range. It needs the
repository setting "Allow GitHub Actions to create and approve pull requests". That
pull request is a candidate: the reading below and the remaining peers still need a
person, and merging it prepares a release. When it reports every step passed, its live
results count for step 2.2 below as long as the packaged source has not changed since.

The same workflow asks Zen daily whether it still answers the plugin, and keeps one
issue open while anything did not succeed. A new OpenCode CLI release is not a reason
to change or release the plugin; an observed admission refusal is.

Inspect the target's release notes and exact package manifests, not moving master:

```sh
gh release view dsh-v<dsh-version> -R deepseek-ai/deepseek-harness
npm view @deepseek-ai/dsh-llm-pi-ai@<dsh-version> peerDependencies dependencies --json
```

To move the pin by hand, run `node scripts/dsh-bump.mjs <dsh-version>` and
`pnpm install`, then check the remaining peers and current compatibility prose. Each
plugin release still supports exactly one DSH version; a plugin patch does not itself
justify a host upgrade.

## 2. What the Release workflow does

It starts when `package.json` changes on main and stops if npm, a GitHub Release or a
draft already has that version.

1. Runs `pnpm run check` and the offline replay, and packs the tarball once.
2. Sends no live request. For a DSH upgrade, use the pull request's results, or follow
   the [compat run guide](compat-run.md) with explicit live-request authorization in its
   [default verification mode](compat-run.md#default-verification-mode).
3. Drafts the GitHub Release with that tarball and generated notes.
4. Stages the same tarball on npm.

If `stage` fails, fix the cause and choose **Re-run failed jobs**.

## 3. Review and approve

- Edit the draft on the [releases page](https://github.com/x5427876/dsh-opencode-free/releases).
  Highlights come from commit titles. Keep the line `Supports DeepSeek Harness <version>`;
  the verification needs it. Add live results and limits that the generated text lacks.
  Leave out internal handoffs and publication-status reminders.
- Approve the version in npm's **Staged Packages** tab, or with `npm stage list` and
  `npm stage approve <stage-id>`.

To withdraw a version instead, reject it on npm and delete the draft. Do the same before
preparing a newer version while an older one still waits. The same version can be
prepared again by running **Release** by hand.

If staging is unavailable, the maintainer can download the tarball from the draft and
run `npm publish <tarball>`; step 4 then works the same way.

## 4. Completion gate

**Finish release** checks once an hour, or when run by hand; a green run that published
nothing means the version still waits. The release is complete when the run that
published it is green, which proves:

- The annotated `v<plugin-version>` tag resolves to the commit that was checked.
- The GitHub Release is published with the exact supported DSH in its notes.
- npm serves the same tarball as the GitHub Release.

**Finish release** runs this read-only command. To repeat it, download the tarball from
the GitHub Release; a rebuilt one is not proof:

```sh
pnpm verify:release --version <plugin-version> --commit <full-release-sha> \
  --asset .artifacts/dsh-opencode-free-<plugin-version>.tgz
```

Requires Node and `tar`. The command reads the tarball's version and exact DSH pin,
then queries public GitHub and npm metadata using GET requests, anonymous unless
`GH_TOKEN` is set. It checks the annotated tag's commit, published Release and
stable/prerelease status, explicit
`Supports DeepSeek Harness <version>` or `Requires DeepSeek Harness <version>` notes
(Markdown emphasis accepted), and both the attached tarball's SHA-256 and npm's recorded
SHA-512 against the local file. It does not install the package or validate CI.

Exit codes: `0` means these checks passed; `1` means a mismatch or a missing public
tag, Release, asset, or npm version; `2` means verification could not finish (invalid
inputs, unavailable digest, malformed metadata, network errors or API rate limits).
It publishes nothing, writes nothing remotely, and starts no DSH or inference request.
This command is intentionally separate from `pnpm run check` and default CI.

`pnpm check:docs` checks local Markdown destinations and heading anchors, including
reference links and duplicate headings; it ignores fenced/inline code and external
URLs. It is included in `pnpm run check`, which the existing CI already runs.

Return the release URL and commit. If a required step failed, report the release
as incomplete and name the remaining step in the maintainer handoff. An npm lookup
failure is not proof that a version is unpublished; distinguish registry absence
from authentication/network failures. Report only verified state, without adding
process commentary to public release text.
