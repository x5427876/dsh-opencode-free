# Release checklist

Use this for **every plugin release**, including patch releases without a DSH
upgrade. Required policy: [R1–R5](standards.md#8-versioning-and-releases).
A release is not complete when only the commit or tag has been pushed.

A user request to publish a release covers the routine checklist below. Preparing
files or updating these instructions alone does not authorize remote publication.
Confirm the plugin version and release branch/commit first. Replacing an existing
tag or asset requires explicit permission. The maintainer publishes to npm by
hand; an Agent never runs `npm publish`.

## 1. Update version and prepare release notes

- Choose the new plugin version under the project's versioning policy.
- Update `package.json` `version`, both README install commands and the pinned DSH
  in the requirements table, and the version/package/tarball pins in `AGENTS.md`.
  Refresh the lockfile if affected; preserve unrelated work.
- Prepare notes for the GitHub Release, the sole version-change record. Name the
  plugin version and exact supported DSH version; summarize changes, verification,
  and limits. Keep the notes in an ignored temporary file until publication,
  rather than maintaining a second tracked changelog.

### Only when DSH compatibility changes

`pnpm dsh:latest` prints `none` or `bump <version>` for npm's DSH `latest`
([ADR-0010](adr/0010-exact-pin-tracks-latest.md)). The daily **Track DSH latest**
workflow runs it and, on a new version, opens or updates one pull request that
moves the pin with `scripts/dsh-bump.mjs` and reports `pnpm run check` and the
offline replay. The bump also sets each non-DSH peer the adapter depends on
(pi-ai, schemastery) to the adapter's range. It needs the repository setting
"Allow GitHub Actions to create and approve pull requests". That pull request is
a candidate: the steps below, the remaining peers, and the compat run still apply.

The daily **Track OpenCode CLI** workflow does the same for the official CLI with
`pnpm opencode:check` ([upgrade evaluation, step 4](upgrade-evaluation.md#4-check-the-official-cli-payload)):
an unchanged request format opens a pull request that moves `OPENCODE_CLI_VERSION`,
and a changed one opens an issue. Merge an unchanged-format pull request without a
release: it only moves the version in the User-Agent, which the gate does not
admit on ([protocol notes](protocol-notes.md)), and the next release carries it. A
CLI change needs its own release only when the plugin's request content changes.

Inspect the target's release notes and exact package manifests, not moving master:

```sh
gh release view dsh-v<dsh-version> -R deepseek-ai/deepseek-harness
npm view @deepseek-ai/dsh-llm-pi-ai@<dsh-version> peerDependencies dependencies --json
```

Update both exact DSH peer pins, the adapter's pi-ai peer range, affected peers
and lockfile, and the host version in `src/index.ts`. Synchronize both READMEs,
`AGENTS.md`, the example in `docs/compat-run.md`, and current compatibility prose. Each plugin release still
supports exactly one DSH version; a plugin patch does not itself justify a host upgrade.

## 2. Verify the release candidate

1. Run `pnpm run check` and `pnpm pack --dry-run`. Version-sync tests must pass.
2. Check the actual `.artifacts/dsh-opencode-free-<plugin-version>.tgz`: expected
   exports, declarations, client and patch files; no credentials or scratch data.
   Verify it matches the release source and perform artifact-consumer checks
   required by R2. A passing source build alone is not package verification.
3. For a DSH upgrade, follow the [compat run guide](compat-run.md) with explicit
   live-request authorization, in its
   [default verification mode](compat-run.md#default-verification-mode) (L0 on every
   free model, L1 and L2 on one model) unless the maintainer asks for full acceptance.
   Do not commit run output (it is ignored): record the
   exit code, per-layer outcome and official-list snapshot digest of each run in the release
   notes. Report incomplete results honestly; release preparation does not authorize
   quota consumption or turn an unfinished run into a pass.
4. Commit the release changes and push the approved release branch. Confirm CI
   passed for the exact release commit. Rebuild/recheck if packaged source changes.

## 3. Push the annotated tag and publish GitHub Release

Use the verified release commit, not an implicit current branch tip:

```sh
git tag -a v<plugin-version> <release-sha> -m v<plugin-version>
git push origin refs/tags/v<plugin-version>
gh release create v<plugin-version> .artifacts/dsh-opencode-free-<plugin-version>.tgz \
  --repo x5427876/dsh-opencode-free --title v<plugin-version> \
  --verify-tag --latest --notes-file <notes.md>
```

For a prerelease, use `--prerelease` instead of `--latest`. If the tag or release
already exists, inspect it and resume missing steps rather than force-overwriting
or creating duplicates. Tag replacement requires separate approval.

Write release notes with Highlights, Compatibility and limitations, Validation
(commands, OS/profile, unverified scope), and Install.
Attach the verified tarball and disclose incomplete live evidence. Keep README
and GitHub Release text focused on shipped behavior, compatibility, and installation.
Keep internal publication handoffs and temporary registry-status reminders in
maintainer communications, not public release content. Check npm's actual state before describing availability; never infer it from a tag or assume
it is pending. Review the result on the
[releases page](https://github.com/x5427876/dsh-opencode-free/releases).

## 4. Completion gate

Every item is required before reporting a release complete:

- [ ] Version declarations, install pins and compatibility documentation agree.
- [ ] GitHub Release notes describe this version and its exact supported DSH;
      release-history links point to GitHub Releases, not a separate local changelog.
- [ ] Checks passed for the release source; limitations are stated in release notes.
- [ ] The remote annotated `v<plugin-version>` tag resolves to the verified commit.
- [ ] A published, non-draft GitHub Release exists for that tag with the intended
      stable/prerelease status, notes, and uploaded tarball matching the local asset.
- [ ] Actual npm availability was checked; installation instructions agree with it.
      Public text contains no internal handoff or stale publication-status reminders.

Verify remote state with the read-only command, using the exact tarball verified
for publication (not a newly rebuilt candidate):

```sh
pnpm verify:release --version <plugin-version> --commit <full-release-sha> \
  --asset .artifacts/dsh-opencode-free-<plugin-version>.tgz
```

Requires Node and `tar`. The command reads the tarball's version and exact DSH pin,
then queries public GitHub and npm metadata using anonymous GET requests. It checks
the annotated tag's commit, published Release and stable/prerelease status, explicit
`Supports DeepSeek Harness <version>` or `Requires DeepSeek Harness <version>` notes
(Markdown emphasis accepted), and the attached tarball's SHA-256 against the local
file. npm verification checks package/version metadata, not registry tarball content
or installation. It does not validate CI or replace the artifact-consumer checks.

Exit codes: `0` means these checks passed; `1` means a mismatch or a missing public
tag, Release, asset, or npm version; `2` means verification could not finish (invalid
inputs, unavailable digest, malformed metadata, network errors or API rate limits).
No credentials, publishing, remote writes, DSH launches or inference requests are used.
This command is intentionally separate from `pnpm run check` and default CI.

`pnpm check:docs` checks local Markdown destinations and heading anchors, including
reference links and duplicate headings; it ignores fenced/inline code and external
URLs. It is included in `pnpm run check`, which the existing CI already runs.

Return the release URL and commit. If a required step failed, report the release
as incomplete and name the remaining step in the maintainer handoff. An npm lookup
failure is not proof that a version is unpublished; distinguish registry absence
from authentication/network failures. Report only verified state, without adding
process commentary to public release text.
