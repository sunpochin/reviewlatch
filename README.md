<!-- 檔案用途：公開專案入口與快速開始；所在層：根目錄；主要關聯：README.zh-TW.md、CONTRIBUTING.md、AGENTS.md、TECHNICAL.md、docs/。 -->
# ReviewLatch

**A strictly read-only, deterministic, agent-first PR delivery latch — plus a 30-second X-ray of your merged PRs.**

[![CI](https://img.shields.io/github/actions/workflow/status/sunpochin/reviewlatch/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/sunpochin/reviewlatch/actions)
[![npm](https://img.shields.io/npm/v/reviewlatch?style=flat-square&color=cb3837)](https://www.npmjs.com/package/reviewlatch)
![Runtime](https://img.shields.io/badge/node%20%3E%3D18%20%7C%20bun%20%3E%3D1.4.2-zero%20deps-0ea5e9?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square)

[繁體中文](README.zh-TW.md) · [Contributing](CONTRIBUTING.md) · [Constitution](AGENTS.md) · [Configuration](docs/configuration.md) · [Agent workflow](docs/agent-workflow.md) · [Security model](docs/security.md) · [Empirical OSS audit (150 repos)](docs/empirical-150-audit.md)

## 30-Second Read-Only X-Ray: Audit Your Last 20 Merged PRs

With [GitHub CLI](https://cli.github.com/) authenticated, inspect your repository's last 20 merged pull requests **without modifying anything on GitHub**:

<p align="center">
  <img src="assets/audit-history-demo.gif" alt="ReviewLatch audit-history 30-second read-only terminal demo" width="100%" />
</p>

```sh
# Zero-install via Node.js >=18 (or bunx):
npx reviewlatch audit-history --repo OWNER/REPO --limit 20

# Policy-aware audit against your trusted reviewlatch.json rules:
npx reviewlatch audit-history --repo OWNER/REPO --config /trusted/reviewlatch.json --limit 20 --json

# Or run directly from a local clone with Bun >=1.4.2:
bun src/cli.ts audit-history --repo OWNER/REPO --limit 20
```

Baseline mode (no `--config`) flags unreviewed heads, stale approvals, unresolved threads, and any non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, and `PENDING`), while reporting classic commit statuses without a pinned GitHub App ID (`unpinned-checks`).

> **Why this matters — anonymized read-only audit of 149 distinct OSS orgs (2,980 merged PRs):**
> - **57.7%** (1,720 / 2,980) still had human review or discussion gaps **even excluding CI checks**.
> - **10.0%** (298 / 2,980) merged with unresolved review threads — and **42.3%** (126 / 298) of those already carried a fresh formal `APPROVED` review on the exact merged `head`.
> - GitHub `APPROVED` alone does not stop unresolved conversations or stale reviews. *(Strict baseline without `--config` cannot distinguish intentional maintainer direct merges from bypassed reviews; see the [full report](docs/empirical-150-audit.md).)*

## Where ReviewLatch Fits

ReviewLatch is **not** a replacement for GitHub Branch Protection or another AI reviewer. It is the **fail-closed, read-only deterministic latch** that checks whether the exact commit has fresh review evidence, green required checks, and zero unresolved threads before you merge:

| Layer | Examples | What they solve | What slips past without ReviewLatch |
| --- | --- | --- | --- |
| **AI Reviewers** | Gemini Code Assist, OpenAI Codex, Claude Code Review, CodeRabbit | Probabilistic code review and suggestions | Agent pushes a quick commit *after* review; CI turns green and PR merges on a stale review. |
| **GitHub Rulesets** | Branch Protection, Dismiss stale reviews, Required checks | Server-side branch authority | Cannot audit already-merged history; no local read-only pre-merge check that reports exact gaps for coding agents. |
| **Enterprise Merge Queues** | Palantir Policy-Bot, Mergify, Aviator, Graphite | Heavy org approval matrices & merge queues | Requires SaaS/self-hosted GitHub Apps and write permissions; overkill for solo devs and small teams. |
| **ReviewLatch** | `reviewlatch` (zero-dep, read-only CLI + Action) | Deterministic read-only delivery latch + 30s history X-ray | Runs locally or in CI via `gh`, verifies exact `HEAD == reviewed commit`, threads, pinned App IDs, and prints English/JSON diagnostics with exit `0`/`1`/`2`. |

<p align="center">
  <img src="assets/hero-latch-flow.svg" alt="ReviewLatch delivery gate and last-mile risk overview" width="100%" />
</p>

## Try the Offline Demo in 30 Seconds

No GitHub credentials or network access are required for the synthetic fixtures:

```sh
git clone https://github.com/sunpochin/reviewlatch.git
cd reviewlatch
bun run demo
bun src/cli.ts check --config examples/reviewlatch.json --snapshot examples/stale.json
bun run demo:audit
bun run test
```

The ready example exits `0`; the stale-review and sample history-audit examples exit `1`. Invalid input or API failures exit `2`. Add `--json` for machine-readable English output.

## What It Checks

| Condition | Behavior |
| --- | --- |
| Reviewed revision | In team mode (`review.minimum >= 1`), trusted non-author formal `APPROVED` reviews must cover the exact current head; retargeting invalidates earlier reviews. In solo-maintainer mode (`review.minimum: 0`, `review.logins: []`), approval count is skipped while all other latches remain enforced. |
| Review feedback | Unresolved threads and outstanding changes-requested reviews block readiness. |
| Required CI | Every configured check must succeed; checks can be pinned to a GitHub App ID. Missing, skipped, neutral, or unknown results block. |
| Execution evidence | `evidence` deterministically binds local test/build runs to exact current `HEAD` + clean working tree (`git status --porcelain === ""`), or verifies GitHub Check Runs on PR `HEAD`, failing closed (`exit 1`) with the exact trusted policy command(s) to re-run. |
| Merge readiness | PR must be open, ready for review, on an allowed base, conflict-free, and reported `CLEAN` by GitHub. |
| Release boundary | Configured release branches require an explicit `--release` declaration of prior authorization. |
| Dependent PRs | Open PRs targeting this PR's branch block readiness. ReviewLatch never retargets or deletes branches. |
| Revision stability | Collection reads the PR revision before and after evidence collection and fails closed (`changed`) on drift. |

ReviewLatch is strictly read-only and is an additional guard for cooperating agents and humans — not an access-control boundary. Keep GitHub Branch Protection and Rulesets enabled. See [limitations](docs/security.md) and the [anti-bloat constitution](AGENTS.md).

## Drop Into `CLAUDE.md` / `AGENTS.md` / `.cursorrules`

Copy this snippet into your coding agent instructions so it can never merge on stale reviews or unresolved threads:

```markdown
Before merging any PR:
1. Run `reviewlatch status <PR> --repo OWNER/REPO --config /trusted/reviewlatch.json --json`.
2. Stop immediately if exit code is non-zero or `decision.ready !== true`, and follow `remediation.safeNextAction` / `remediation.suggestedCommand` (pass `--release` only when targeting a configured release branch with explicit authorization).
3. Only with explicit user merge authorization, run the suggested native `gh` command:
   `gh pr merge <PR> --repo OWNER/REPO --match-head-commit <FULL_40_CHAR_SHA>`
```

`--json` output for `check`, `status`, `gate`, `threads`, and exit-`2` errors includes a deterministic `remediation` object (`code`, `retryable`, `evidenceStatus`, `safeNextAction`, `suggestedCommand`, `failingChecks`, `unresolvedThreadIds`). See [agent workflow](docs/agent-workflow.md#portable-thin-hook-templates-510-lines) for 5–10 line portable thin hook templates (Git `pre-push`, Claude Code `Stop` hook, Codex workflow, and read-only GitHub Actions).

## Use It With a Real PR

Install [GitHub CLI](https://cli.github.com/) and authenticate with read permissions (`contents: read`, `pull-requests: read`, `checks: read`, `statuses: read`). ReviewLatch currently supports **github.com only**.

Copy `examples/reviewlatch.json` for team approvals (`review.minimum >= 1`), or copy this repository's own dogfooding [reviewlatch.json](reviewlatch.json) for solo-maintainer + AI workflows (`review.minimum: 0`, `review.logins: []`, enforcing pinned CI checks, zero unresolved threads, zero `CHANGES_REQUESTED`, and `MERGEABLE` / `CLEAN`).

> **Why waiting + a one-shot latch both matter (anonymized):** In a solo-maintainer + AI workflow, an agent pushed a fix and merged 39 seconds later as soon as CI turned green — missing 3 new review threads that arrived 24 seconds after merge. ReviewLatch is a one-shot snapshot verifier: `status` deterministically blocks unresolved threads, `CHANGES_REQUESTED`, and revision drift **already present in the collected snapshot**, and cannot catch feedback that arrives after collection or merge (see [race limitations](docs/security.md#remaining-race-window)). Keep waiting for review completion distinct from running the latch, and use `audit-history` to surface merged PRs with unresolved threads afterward.

```sh
# Substitute your repository and PR number (all commands are strictly read-only).
bun src/cli.ts status 42 --repo OWNER/REPO --config /trusted/reviewlatch.json
bun src/cli.ts threads 42 --repo OWNER/REPO --config /trusted/reviewlatch.json
bun src/cli.ts gate 42 --repo OWNER/REPO --config /trusted/reviewlatch.json
bun src/cli.ts evidence 42 --repo OWNER/REPO --config /trusted/reviewlatch.json --json
bun src/cli.ts evidence --evidence /tmp/evidence.json --config /trusted/reviewlatch.json --json

# Only after status exits 0 and explicit user authorization:
gh pr merge 42 --repo OWNER/REPO --match-head-commit FULL_40_CHARACTER_HEAD_SHA
```

`gate` checks review freshness and feedback only. It deliberately does not wait for CI or mergeability, so a review check does not depend on itself. ReviewLatch **never** writes comments, resolves threads, publishes commit statuses, or executes merges.

## GitHub Actions

Use the read-only [composite action](action.yml) with a trusted checkout and pinned commit SHA; a [manual workflow example](examples/review-gate.yml) is included. Do not execute untrusted PR code in privileged workflows.

See [agent workflow](docs/agent-workflow.md) for the portable delivery workflow and [library integration](docs/library.md) for the pure Node/Bun ESM API.

## Companion Ecosystem

| Layer | Repository | Focus |
| --- | --- | --- |
| 1. Behavioral Methodology | [`sunpochin/agent-verification-skills`](https://github.com/sunpochin/agent-verification-skills) | Portable verification playbooks (`awm-*`) for onboarding, debugging, review evidence, frontend checks, and skill safety |
| 2. Session Continuity | [`sunpochin/antigravity-session-radar`](https://github.com/sunpochin/antigravity-session-radar) | Sub-second session discovery, safety-gated parallel resume, and `O(1)` auto-archiving |
| 3. Delivery Enforcement | [`sunpochin/reviewlatch`](https://github.com/sunpochin/reviewlatch) | Strictly read-only, deterministic PR delivery latch and `audit-history` X-ray (this repo) |

## Contributing & Status

Read [AGENTS.md](AGENTS.md) (our anti-bloat constitution) and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR — tests run in Bun with zero dependencies and zero GitHub tokens.

Read [TECHNICAL.md](TECHNICAL.md) before editing code. MIT © 2026 sunpochin. See [NOTICE.md](NOTICE.md) for provenance.
