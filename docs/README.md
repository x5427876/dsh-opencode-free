# Documentation

**English** | [繁體中文](README.zh-TW.md)

Choose the document for your task; reading the whole directory is not required.
Installation and quick start live in the [project README](../README.md).

## Users

| Task | Read |
|---|---|
| Model list, probes, cache recovery, API key | [Usage guide](usage.md) |
| Report a problem | [Troubleshooting](../README.md#troubleshooting) |

## Contributors and maintainers

| Task | Read |
|---|---|
| Change or review code | [Engineering standards](standards.md), relevant [known gaps](standards-gap.md) |
| Understand what the free tier checks (cite or reproduce) | [Free-tier gate note](free-tier-gate.md) |
| Understand request adaptation | [Protocol notes](protocol-notes.md) |
| Change catalogue, identity, or acceptance policy | The relevant [ADR](#decisions) |
| Verify real DSH compatibility | [Compat run](compat-run.md); live requests require authorization |
| Evaluate a new DSH release | [Upgrade evaluation](upgrade-evaluation.md) |
| Upgrade DSH or release | [Release checklist](release.md) |
| Work on an issue | [GitHub workflow](agents/issue-tracker.md) |

## Decisions

- [0001: Session identity](adr/0001-hashed-session-ids.md)
- [0002: Runtime catalogue and visibility](adr/0002-catalogue-source-of-truth.md)
- [0003: Live compatibility stays outside CI](adr/0003-compat-run-not-in-ci.md) (partly superseded by 0011)
- [0004: Official dynamic acceptance targets](adr/0004-official-dynamic-compat-targets.md)
- [0005: Official model list as the free-model source](adr/0005-official-model-list-as-free-model-source.md)
- [0006: OpenCode CLI v1 as the payload reference](adr/0006-opencode-v1-as-payload-reference.md) (superseded by 0008)
- [0007: Offline replay runs in CI](adr/0007-offline-replay-in-ci.md)
- [0008: OpenCode CLI v2 as the payload reference](adr/0008-opencode-v2-as-payload-reference.md)
- [0009: The anonymous path is best effort; a key is the stable paid alternative](adr/0009-anonymous-path-best-effort.md)
- [0010: Exact DSH pin, tracking npm `latest` with an automated pull request](adr/0010-exact-pin-tracks-latest.md)
- [0011: A daily live check on GitHub; the official CLI is compared only after a refusal](adr/0011-daily-live-check.md)
- [0012: Merging a version change prepares the release; the maintainer approves it on npm](adr/0012-staged-release.md)

## Scope

The docs describe the current release only. Compat run output is not kept in the
repository: it varies with environment, version and time.

Issues and specs are maintained in [GitHub Issues](https://github.com/x5427876/dsh-opencode-free/issues),
not local ticket files. Agent installation safety remains in [AGENTS.md](../AGENTS.md),
and domain terms in [CONTEXT.md](../CONTEXT.md).
