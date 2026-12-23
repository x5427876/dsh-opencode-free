# DSH upgrade

The one procedure for moving the plugin to a new DeepSeek Harness (DSH) version. Each
plugin release supports exactly one ([C1, C3](standards.md#3-compatibility-and-dependencies),
[ADR-0010](adr/0010-exact-pin-tracks-latest.md)). It does not authorize a release; that is
the [release checklist](release.md).

Report only what a command showed. If a step cannot finish, say so and stop rather than
guess.

## Who does what

The **Daily upstream check** workflow ([ADR-0011](adr/0011-daily-live-check.md)) runs
`pnpm dsh:latest`. On a new version it opens or updates one pull request that moves the
pin, raises the plugin's minor version, and reports `pnpm run check`, the offline replay
and the live checks. It needs the repository setting "Allow GitHub Actions to create and
approve pull requests".

That pull request is a candidate. A person still reads [what changed](#2-read-what-changed)
and merges, which prepares a release. Do not repeat a check it already passed as long as
the packaged source has not changed since. Steps 1, 3 and 4 are for an upgrade by hand.

The same workflow asks Zen daily whether it still answers the plugin and keeps one issue
open while anything did not succeed.

## 1. Find the target

```sh
git fetch --tags origin && git status -sb          # start from an up-to-date main
pnpm dsh:latest                                    # none, or bump <version>
```

`none` means no upgrade is needed: stop. The target is npm's `latest` of
`@deepseek-ai/dsh` itself, whatever its track; other DSH packages move `latest`
separately. Newer `next`, `alpha` or GitHub releases are not targets and not pending work.

If the newest tag or GitHub Release is behind `package.json`, the previous release is
incomplete; report that first.

## 2. Read what changed

Read the notes of **every** release between the pinned version and the target:

```sh
gh release view dsh-v<version> -R deepseek-ai/deepseek-harness
```

Then compare the published contents of the packages the plugin calls, because release
notes alone can omit a change:

```sh
S=$(mktemp -d)   # unpack each tarball in its own empty directory
for p in dsh-llm dsh-llm-pi-ai dsh-fs dsh-attachment dsh-credentials \
         dsh-authorization dsh-launch-environment dsh-timeout dsh-brand \
         dsh-util-values dsh-util-crypto dsh-typert-protocol; do
  for v in <pinned> <target>; do
    mkdir -p "$S/$p-$v" && (cd "$S/$p-$v" && npm pack "@deepseek-ai/$p@$v" --silent >/dev/null && tar xzf ./*.tgz)
  done
  echo "== $p"; diff -rq "$S/$p-<pinned>/package" "$S/$p-<target>/package" | grep -v 'package.json differ'
done
npm view @deepseek-ai/dsh-llm-pi-ai@<target> peerDependencies dependencies --json
```

| Finding | Class | Meaning |
|---|---|---|
| Only version fields in `package.json` differ | **Pins and docs** | Provider-facing contracts are unchanged. |
| Release notes touch only UI, ACP or other areas the plugin does not use | **Pins and docs** | Still needs the live compat run. |
| Peer or dependency ranges changed (`cordis`, `schemastery`, `pi-ai`, loader) | **Pins and docs plus peer ranges** | Update `package.json` and the lockfile together. |
| Any file in the packages above differs, or the notes mention providers, request context, tools, credentials or reasoning | **Code change likely** | Read the diff; find affected code in `src/` and `tests/`; see [protocol notes](protocol-notes.md). |
| A version-scoped behavior the plugin relies on (see the `AGENTS.md` rc.1/rc.2 note) | **Code change likely** | Check how the context reaches the provider before assuming compatibility. |

"Pins and docs" is a hypothesis until step 4 passes.

## 3. Move the pin

On a branch:

```sh
node scripts/dsh-bump.mjs <version>
pnpm install
```

The script moves every file that names the pin and sets each non-DSH peer the adapter
depends on (pi-ai, schemastery) to the adapter's range. Check the remaining peers and the
compatibility prose by hand.

## 4. Verify

```sh
pnpm run check
pnpm replay --dsh <version>
```

Both are free of live requests. A failure is a compatibility signal: report it with the
test or scenario name.

The live compat run is required before release: L0 on every free model, then L1 and L2 on
one, in the [default verification mode](compat-run.md#default-verification-mode). It
consumes shared anonymous quota, so an Agent runs it only when the user has asked for it.
Read each [exit code](compat-run.md#verdicts-and-exit-codes): only `0` is a pass, `1` must
be fixed before release, and `2` is incomplete, neither a pass nor a plugin fault. Before
calling a `rate-limited` model quota, follow [resolving a 429](compat-run.md#resolving-a-429).

## 5. Report

One message with:

1. **State:** commit, plugin version, pinned DSH, target and its date.
2. **Assessment:** the class from step 2, the packages compared and notes read, and what
   remains unproven.
3. **Verification:** the result of each check with its exit code, what was not run, and
   the last daily live check. The default mode proves L1 and L2 on one model only.
4. **Plan:** the files to change, the proposed plugin version, and which remaining steps
   need the maintainer's approval.

When asked only to evaluate, do not commit, tag, push or publish.

## Check the official CLI payload

Only after an observed admission refusal: `pnpm live:check` reports `refused`, or the daily
issue says so. A newer CLI release alone needs no work.

The anonymous gate admits a request by its content, not by version
([protocol notes](protocol-notes.md)). The plugin matches the official CLI in the five
signals tabled below.

The plugin follows the **v2 line** (GitHub releases, npm `@opencode/cli`)
([ADR-0008](adr/0008-opencode-v2-as-payload-reference.md)). The v1 line no longer serves
free models and is not captured.

```sh
npm view @opencode/cli dist-tags.latest            # v2 line
gh release list -R anomalyco/opencode --limit 15   # v2 releases ship here
gh release view <tag> -R anomalyco/opencode        # read every release since the measured one
```

Read the notes for tool renames or additions, system prompt or header changes, and
provider, endpoint or auth changes.

Then check whether the newest v2 CLI changed what it sends:

```sh
pnpm opencode:check
```

It reads npm `latest`, downloads the release asset for the host from GitHub,
checks it against `SHA256SUMS`, and runs
`opencode run --standalone --auto -m opencode/<model> "say hi"` with an isolated
`HOME`, `XDG_*` and `OPENCODE_DISABLE_AUTOUPDATE=1` against a local capture server.
No request goes to Zen. The main request (the one with tools) is reduced to a
fingerprint and compared with the capture baseline in
`docs/opencode-cli-baseline.json`: tool names, descriptions
and parameter schemas, the `<env>` field labels, header names, the User-Agent form
and the endpoint. Per-run values (paths, session and trace ids, the year, the CLI
version) are masked. The model is the baseline's model while the official free list
still has it, otherwise the first free model by id.

| Output | Meaning |
|---|---|
| `none` | npm `latest` is not newer than `OPENCODE_CLI_VERSION`. |
| `same <version>` | Same fingerprint: the refusal has another cause, such as the TLS cipher list. |
| `changed <version>` | One line per difference follows; `--out <file>` writes the new fingerprint. |
| `rebaseline <version>` | The baseline's model left the free list, so the capture is not comparable. |
| exit `2`, empty stdout | Not verified: a query, download, checksum, start, timeout or missing main request failed. |

The baseline is captured on `linux-x64`; the official `shell` description names the
host OS, so on another platform the check exits `2`. On a refusal the daily workflow
runs the comparison and keeps the new capture as `opencode-cli-capture.json` in the
run's `track` artifact. That file has the baseline's format: after aligning the
plugin, commit it as `docs/opencode-cli-baseline.json` (on Linux,
`pnpm opencode:check --rebaseline` writes it). A matching fingerprint does not prove
the gate admits the request.

The check leaves out the TLS cipher list. To read it, point the provider at
`https://127.0.0.1:<port>` with a raw TCP listener and parse the ClientHello.

Compare with the plugin:

| Signal | Plugin source | Compare |
|---|---|---|
| Tool names and count in the main request | `GATE_TOOL_ALIASES`, the host tool set | New, renamed or removed tools |
| `<env>` block with `Working directory:` in the system prompt | `ENVIRONMENT_BLOCK` | Wording and fields |
| TLS cipher list and order | `OPENCODE_TLS_CIPHERS` | The 17 ids in order, ignoring GREASE |
| Endpoint | `BASE_URL` | The free models' `base_url` in the official list |
| Identity headers | `OPENCODE_CLI_VERSION`, `ZEN_IDENTITY_HEADERS`, `sessionIdentity()` | New or dropped headers and the User-Agent version |

Then replay the captured tool set through the plugin's transport
(`zenHttpsFetch` from `lib/zen-tls.js`) against the live endpoint. The replay sends
real anonymous requests, so it needs the user's authorization like any live run; keep it to
a few requests, since an exhausted IP also refuses official clients. Classify each line:

- **Unchanged:** same signals, replay admitted. Record the observation and stop.
- **Changed:** align the plugin with the new capture in `src/zen-admission.ts`,
  `src/zen-identity.ts` or `src/zen-tls.ts`, raise `OPENCODE_CLI_VERSION`, and record the
  observation in the protocol notes.
