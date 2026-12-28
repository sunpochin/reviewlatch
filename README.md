<!-- 檔案用途：公開專案入口與快速開始；所在層：根目錄；主要關聯：README.zh-TW.md、CONTRIBUTING.md、TECHNICAL.md、docs/。 -->
# ReviewLatch

**The deterministic last-mile latch for cross-model AI coding workflows — plus a 30-second read-only X-ray of your merged PRs.**

[![CI](https://img.shields.io/github/actions/workflow/status/sunpochin/reviewlatch/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/sunpochin/reviewlatch/actions)
[![npm](https://img.shields.io/npm/v/reviewlatch?style=flat-square&color=cb3837)](https://www.npmjs.com/package/reviewlatch)
![Runtime](https://img.shields.io/badge/node%20%3E%3D18%20%7C%20bun%20%3E%3D1.4.2-zero%20deps-0ea5e9?style=flat-square)
![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-374%2F374%20pass%20(0%25%20FP)-10b981?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square)

[繁體中文](README.zh-TW.md) · [Contributing](CONTRIBUTING.md) · [Configuration](docs/configuration.md) · [Agent workflow](docs/agent-workflow.md) · [Security model](docs/security.md) · [Adversarial report](docs/adversarial-benchmark.md) · [Empirical OSS audit (150 repos)](docs/empirical-150-audit.md) · [25-repo baseline](docs/empirical-oss-audit.md) · [Interactive chart](docs/empirical-150-chart.html)

## 30-Second Read-Only X-Ray: Audit Your Last 20 Merged PRs

With [GitHub CLI](https://cli.github.com/) authenticated, inspect your repository's last 20 merged pull requests **without modifying anything on GitHub**:

<p align="center">
  <img src="assets/audit-history-demo.gif" alt="ReviewLatch audit-history 30-second read-only terminal demo" width="100%" />
</p>

```sh
# Zero-install via Node.js >=18 (or bunx):
npx reviewlatch audit-history --repo OWNER/REPO --limit 20

# Policy-aware audit against your trusted reviewlatch.json rules (recommended when repos use optional conditional workflows):
npx reviewlatch audit-history --repo OWNER/REPO --config /trusted/reviewlatch.json --limit 20 --json

# Or run directly from a local clone with Bun >=1.4.2:
bun src/cli.ts audit-history --repo OWNER/REPO --limit 20
```

Baseline mode (no `--config`) flags unreviewed heads, stale approvals, unresolved threads, and any non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, and `PENDING`), while reporting classic commit statuses without a pinned GitHub App ID (`unpinned-checks`).

> **Why this matters — anonymized read-only audit of 149 distinct OSS orgs (2,980 merged PRs):**
> - **57.7%** (1,720 / 2,980) still had human review or discussion gaps **even excluding CI checks**.
> - **10.0%** (298 / 2,980) merged with unresolved review threads — and **42.3%** (126 / 298) of those already carried a fresh formal `APPROVED` review on the exact merged `head`.
> - GitHub `APPROVED` alone does not stop unresolved conversations or stale reviews. *(Strict baseline without `--config` cannot distinguish intentional maintainer direct merges from bypassed reviews; see the [full report](docs/empirical-150-audit.md) and [interactive chart](docs/empirical-150-chart.html).)*

## Where ReviewLatch Fits

ReviewLatch is **not** a replacement for GitHub Branch Protection or another AI reviewer. It is the **fail-closed deterministic latch** that locks cross-model AI coding output to the exact reviewed commit before merge:

| Layer | Examples | What they solve | What slips past without ReviewLatch |
| --- | --- | --- | --- |
| **AI Reviewers** | Gemini Code Assist, OpenAI Codex, Claude Code Review, CodeRabbit | Probabilistic code review and suggestions | Agent pushes a quick commit *after* review; CI turns green and PR merges on a stale review. |
| **GitHub Rulesets** | Branch Protection, Dismiss stale reviews, Required checks | Server-side branch authority | Cannot audit already-merged history; `COMMENTED` bot summaries (`**Reviewed commit:**`) are not locked to current `HEAD`; no client-side double-read TOCTOU check. |
| **Enterprise Merge Queues** | Palantir Policy-Bot, Mergify, Aviator, Graphite | Heavy org approval matrices & merge queues | Requires SaaS/self-hosted GitHub Apps and write permissions; overkill for solo devs and small teams running Claude/Codex/Gemini daily. |
| **ReviewLatch** | `reviewlatch` (zero-dep CLI + Action) | Cross-model deterministic latch + 30s history X-ray | Runs locally or in CI via `gh`, verifies exact `HEAD == reviewed commit`, threads, pinned App IDs, and `--expect-head` double-read lock. |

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

The ready example exits `0`; the stale-review and sample history-audit examples exit `1`. Invalid input or API failures exit `2`. Add `--json` for machine-readable output, or `--locale en`, `zh`, `id`, `ja`, `ko`, or `es` for English, Traditional Chinese, Indonesian, Japanese, Korean, or Spanish output.

## What It Checks

| Condition | Behavior |
| --- | --- |
| Reviewed revision | A trusted, non-author reviewer must have reviewed the exact current head (`approval`, `codex`, or zero-inline-comment `gemini` modes). Retargeting invalidates earlier reviews. |
| Review feedback | Unresolved threads and outstanding changes-requested reviews block merging. |
| Required CI | Every configured check must succeed; checks can be pinned to a GitHub App ID. Missing, skipped, neutral, or unknown results block. |
| Merge readiness | PR must be open, ready for review, on an allowed base, conflict-free, and reported `CLEAN` by GitHub. |
| Release boundary | Configured release branches require an explicit `--release` declaration of prior authorization. |
| Dependent PRs | Open PRs targeting this PR's branch block merging. No automatic retargeting or branch deletion. |
| Last-minute changes | Merge reads all evidence twice and sends GitHub the expected head SHA. |

This is an additional guard for cooperating agents and humans, not an access-control boundary. Keep GitHub branch protection and rulesets enabled. See [limitations and the remaining race window](docs/security.md).

## Drop Into `CLAUDE.md` / `AGENTS.md` / `.cursorrules`

Copy this snippet into your coding agent instructions so it can never merge on stale reviews or unresolved threads:

```markdown
Before merging any PR:
1. Run `reviewlatch status <PR> --repo OWNER/REPO --config /trusted/reviewlatch.json --json`.
2. Stop immediately if `decision.ready !== true` or `snapshot.threads` contains any entry with `resolved === false` (pass `--release` only when targeting a configured release branch with explicit authorization).
3. Only with explicit user merge authorization, run:
   `reviewlatch merge <PR> --repo OWNER/REPO --config /trusted/reviewlatch.json --execute --expect-head <FULL_40_CHAR_SHA>`
```

## Use It With a Real PR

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

## Hardened Against 374 Adversarial & Control Cases

ReviewLatch underwent a **5-wave automated red-blue co-evolution benchmark** (`docs/adversarial-benchmark.md`): from **44.2% recall across 31 bypass clusters** in Round 1 (249 cases), **36.0% recall** in Round 2 (306 cases with chained Unicode invisible/Kelvin-sign login folding, TOCTOU merge races, Markdown code-span spoofing, severity laundering, and `@codex` injection), and **326/326** after Round 3/4 PR review regressions, through Round 5 (`#11`, +48 multi-bot parser, handoff receipt, and `/gemini` smuggling probes) up to **374/374 passing adversarial and benign control cases (100.0% recall, 0% false positives; `499 pass, 0 fail` at Round 5 benchmark verification)** with zero external dependencies.

## GitHub Actions and Multi-Model Agents

Use the [composite action](action.yml) with a trusted checkout and pinned version; a [manual workflow example](examples/review-gate.yml) is included. Publication is opt-in. Do not run PR-supplied code with a write-capable token.

The [agent workflow](docs/agent-workflow.md) includes a portable instruction block: small tracked task → isolated implementation → focused validation → independent review → verified feedback resolution → fresh evidence → authorized merge.

For multi-model review orchestration, `review-post`, explicit `threads --resolve / --reply` (dry-run by default), and `handoff-plan` (`agy-review-state:v1` round preservation + fail-closed `idle` gates pairing with [`antigravity-compaction-guard`](https://github.com/Riho-He/antigravity-compaction-guard)) are built into `src/cli.ts`, alongside an optional project-agnostic [Antigravity plugin](integrations/antigravity-plugin/README.md).

## Companion Ecosystem (3-Layer Agent Reliability Suite)

| Layer | Repository | Focus |
| --- | --- | --- |
| 1. Behavioral Methodology | [`sunpochin/agent-verification-skills`](https://github.com/sunpochin/agent-verification-skills) | Five portable verification playbooks (`awm-*`) for onboarding, debugging, review evidence, frontend checks, and skill safety |
| 2. Session Continuity | [`sunpochin/antigravity-session-radar`](https://github.com/sunpochin/antigravity-session-radar) | Sub-second session discovery, safety-gated parallel resume, and `O(1)` auto-archiving |
| 3. Delivery Enforcement | [`sunpochin/reviewlatch`](https://github.com/sunpochin/reviewlatch) | Fail-closed GitHub PR gate, read-only `audit-history`, merge-head lock, and cross-vendor review loop SSOT (this repo) |

## Cross-Repo Offline Benchmark Summary

Hosted in [`sunpochin/agent-verification-skills/benchmarks`](https://github.com/sunpochin/agent-verification-skills/tree/main/benchmarks), two separate offline, deterministic Python stdlib suites verify pure-Python replicas of the **3 self-built suite repositories** (`Agent Verification Skills` × `Antigravity Session Radar` × `ReviewLatch`), keeping third-party [Compaction Guard](https://github.com/Riho-He/antigravity-compaction-guard) strictly distinct as **optional external interop**:

| Suite | Scope | Baseline | **Hardened 3-Layer Stack** | AST Mutation Kill Score |
| --- | --- | --- | --- | --- |
| [`synthetic-harness`](https://github.com/sunpochin/agent-verification-skills/tree/main/benchmarks/synthetic-harness) | 36 single-pass cases (`23` landmines + `13` benign controls) | `2/23 (8.7%)` caught, `4/13 (30.8%)` FP, `13.8%` F1, `0.0356 ms` median | **`23/23 (100.0%)` caught, `0/13 (0.0%)` FP, `100.0%` F1, `0.4995 ms` median** | — |
| [`lifecycle-mutation-arena`](https://github.com/sunpochin/agent-verification-skills/tree/main/benchmarks/lifecycle-mutation-arena) | 50 multi-turn traces (`34` chaos + `16` paired controls) & 195 AST mutants | `0/34 (0.0%)` caught, `3/16 (18.75%)` FP, `2/16 (12.5%)` behavioral mismatches | **`34/34 (100.0%)` caught, `0/16 (0.0%)` FP, `0/16` mismatches, `0` replay drift** | **`195/195 (100.0%)`** (`chaos_only=90`, `both=62`, `control_only=43`; `killed_by_chaos=152`, `killed_by_control=105`) |

AST attribution across layers: Layer 1 AVS `25/25`, optional external interop (Compaction Guard) `34/34`, Layer 2 Session Radar `43/43`, Layer 3 ReviewLatch `93/93`. These numbers measure deterministic local Python replicas only — not live LLM inference, token cost, real GitHub merges, or IDE hook execution.

## Contributing & Status

Want to add a **CodeRabbit / Gemini / Claude / Copilot** summary parser, another community CLI locale (beyond `en`, `zh`, `id`, `ja`, `ko`, `es`), or try breaking the pure decision core in the **Adversarial Bypass Challenge**? Read [CONTRIBUTING.md](CONTRIBUTING.md) — tests run in under 1 second with zero tokens or dependencies.

Read [TECHNICAL.md](TECHNICAL.md) before extending the adapter, and [docs/library.md](docs/library.md) for the composable Node/Bun ESM library API. MIT © 2026 sunpochin. See [NOTICE.md](NOTICE.md) for provenance and acknowledgments.
