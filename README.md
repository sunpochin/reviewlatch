<!-- 檔案用途：公開專案入口與快速開始；所在層：根目錄；主要關聯：README.zh-TW.md、TECHNICAL.md、docs/。 -->
# ReviewLatch

**Keep AI-assisted pull requests tied to the revision that was actually reviewed.**

[![CI](https://img.shields.io/github/actions/workflow/status/sunpochin/reviewlatch/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/sunpochin/reviewlatch/actions)
![Bun](https://img.shields.io/badge/bun-%3E%3D1.4.2%20zero%20deps-0ea5e9?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square)

[繁體中文](README.zh-TW.md) · [Configuration](docs/configuration.md) · [Adversarial Benchmark](docs/adversarial-benchmark.md) · [Contributing](CONTRIBUTING.md) · [Security model](docs/security.md)

<p align="center">
  <img src="assets/hero-latch-flow.svg" alt="ReviewLatch delivery gate and last-mile risk overview" width="100%" />
</p>

ReviewLatch is a small, dependency-free Bun toolkit for the last mile of an AI coding workflow: inspect a PR, verify current review evidence, list unresolved feedback, audit merged history, and deliberately merge the expected commit.

It grew out of a working care-management application, where an old review, a green CI badge, and a completed task were too easy to mistake for permission to ship. The reusable part is the delivery discipline; application data and product rules stay outside this repository.

## Audit your own repo's merged PR history in 30 seconds (read-only)

With [GitHub CLI](https://cli.github.com/) authenticated, inspect your last 20 merged pull requests without changing anything on GitHub:

```sh
# Baseline audit (no config needed): flags unreviewed heads, stale approvals, unresolved threads, and any non-SUCCESS checks (including SKIPPED/NEUTRAL/PENDING)
bun src/cli.ts audit-history --repo OWNER/REPO --limit 20

# Policy-aware audit against your trusted reviewlatch.json rules (recommended when repos use optional conditional workflows)
bun src/cli.ts audit-history --repo OWNER/REPO --config /trusted/reviewlatch.json --limit 20 --json
```

Hardened against a **326-case red-blue adversarial suite** (**326/326 recall, 0% false positives** across pagination, identity spoofing, TOCTOU races, Markdown/Unicode spoofing, severity laundering, thread line-fallback, and policy boundaries) — see the [Adversarial Benchmark & Hardening Report](docs/adversarial-benchmark.md).

## Try the offline demos (zero credentials, zero dependencies)

Requires [Bun](https://bun.sh/) 1.4.2 or newer. No GitHub credentials are needed for the examples.

```sh
git clone https://github.com/sunpochin/reviewlatch.git
cd reviewlatch
bun run demo
bun src/cli.ts check --config examples/reviewlatch.json --snapshot examples/stale.json
bun run demo:audit
bun run test
```

The ready example exits `0`; the stale-review and sample history-audit examples exit `1`. Invalid input or API failures exit `2`. Add `--json` for machine-readable output, or `--locale en`, `zh`, or `id` for human-readable output. There are no dependencies to install and no npm package has been published.

## What it checks

| Condition | Behavior |
| --- | --- |
| Reviewed revision | A trusted, non-author reviewer must have reviewed the exact current head. Retargeting invalidates earlier reviews. |
| Review feedback | Unresolved threads and outstanding changes-requested reviews block merging. |
| Required CI | Every configured check must succeed; checks can be pinned to a GitHub App ID. Missing, skipped, neutral, or unknown results block. |
| Merge readiness | PR must be open, ready for review, on an allowed base, conflict-free, and reported `CLEAN` by GitHub. |
| Release boundary | Configured release branches require an explicit `--release` declaration of prior authorization. |
| Dependent PRs | Open PRs targeting this PR's branch block merging. No automatic retargeting or branch deletion. |
| Last-minute changes | Merge reads all evidence twice and sends GitHub the expected head SHA. |

This is an additional guard for cooperating agents and humans, not an access-control boundary. Keep GitHub branch protection and rulesets enabled. See [limitations and the remaining race window](docs/security.md).

## Use it with a real PR

Install [GitHub CLI](https://cli.github.com/) and authenticate with the appropriate repository permissions. ReviewLatch currently supports **github.com only**.

Copy `examples/reviewlatch.json` into a trusted policy location and set your allowed base branches, actual check names/App IDs, and trusted reviewer logins. The example reviewer is fictitious and will not match your repository.

```sh
# Substitute your repository and PR number.
bun src/cli.ts status 42 --repo OWNER/REPO --config /trusted/reviewlatch.json
bun src/cli.ts threads 42 --repo OWNER/REPO --config /trusted/reviewlatch.json

# Merge is a read-only dry run by default.
bun src/cli.ts merge 42 --repo OWNER/REPO --config /trusted/reviewlatch.json

# Only after reviewing the result and obtaining authorization:
bun src/cli.ts merge 42 --repo OWNER/REPO --config /trusted/reviewlatch.json \
  --execute --expect-head FULL_40_CHARACTER_HEAD_SHA
```

`gate` checks review freshness and feedback only. It deliberately does not wait for CI or mergeability, so a review status does not depend on itself. `gate --publish` writes a per-PR commit status (`reviewlatch/pr-42`); it never requests another review, resolves a thread, or merges. This changing context is informational, not a single static required check to add to every branch rule.

## GitHub Actions and coding agents

Use the [composite action](action.yml) with a trusted checkout and pinned version; a [manual workflow example](examples/review-gate.yml) is included. Publication is opt-in. Do not run PR-supplied code with a write-capable token.

The [agent workflow](docs/agent-workflow.md) includes a portable instruction block: small tracked task → isolated implementation → focused validation → independent review → verified feedback resolution → fresh evidence → authorized merge. It works as an instruction pattern for Claude, Codex, Gemini, or a human; it does not depend on installing a particular skill or plugin.

For multi-model review orchestration, `review-post` and explicit `threads --resolve / --reply` mutations are built into `src/cli.ts` (dry-run by default; require `--execute` to write), alongside an optional project-agnostic [Antigravity plugin](integrations/antigravity-plugin/README.md).

ReviewLatch stays focused on the PR delivery boundary and does not manage IDE session state. For marathon coding sessions, the optional `handoff-plan` command computes a receipt-backed 5-section handoff draft (`agy-review-state:v1` round preservation + fail-closed `idle` gates) that pairs cleanly with [`antigravity-compaction-guard`](https://github.com/Riho-He/antigravity-compaction-guard) while keeping ReviewLatch vendor-neutral.

## Companion Ecosystem (3-Layer Agent Reliability Suite)

| Layer | Repository | Focus |
| --- | --- | --- |
| 1. Behavioral Methodology | [`sunpochin/agent-verification-skills`](https://github.com/sunpochin/agent-verification-skills) | Five portable verification playbooks (`awm-*`) for onboarding, debugging, review evidence, frontend checks, and skill safety |
| 2. Session Continuity | [`sunpochin/antigravity-session-radar`](https://github.com/sunpochin/antigravity-session-radar) | Sub-second session discovery, safety-gated parallel resume, and `O(1)` auto-archiving |
| 3. Delivery Enforcement | [`sunpochin/reviewlatch`](https://github.com/sunpochin/reviewlatch) | Fail-closed GitHub PR gate, read-only `audit-history`, merge-head lock, and cross-vendor review loop SSOT (this repo) |

## Contributing & Status

Want to submit a synthetic bypass probe, add a CLI locale, or build an adapter? Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the `good first issue` / `help wanted` tracker.

Version `0.2.0` adds a [composable pure API](docs/library.md) for integrations that keep their own delivery policy. Tests use synthetic GitHub responses and offline fixtures, including pagination and merge races. A real authenticated merge is not part of the automated test suite. Read [TECHNICAL.md](TECHNICAL.md) before extending the adapter.

MIT © 2026 sunpochin. See [NOTICE.md](NOTICE.md) for provenance and acknowledgments.
