<!-- 檔案用途：記錄 25 個公開開源倉庫（500 筆已合併 PR）之匿名聚合 audit-history 實證研究與架構啟示；所在層：實證分析文件；主要關聯：TECHNICAL.md、src/history.ts、src/github.ts、src/model.ts。 -->
# Empirical OSS Audit Report (25 Repositories, 500 Merged PRs)

> Extended study available: see the [150-repo / 2,980-PR empirical audit](empirical-150-audit.md), [interactive offline chart](empirical-150-chart.html), and [anonymized JSON dataset](data/empirical-150-summary.json).

This report summarizes an anonymized, strictly read-only `audit-history` study executed with ReviewLatch's Node.js ESM build (`node dist/cli.mjs audit-history --repo <OWNER/REPO> --limit 20 --json`) against **25 diverse public open-source GitHub repositories** (**500 real merged pull requests** total, sampled on 2026-12-26).

No individual repository names are disclosed, and no mutations, comments, or merge actions were performed.

## 1. Methodology & Cohort Design

- **Cohort composition** (25 distinct organizations/maintainers, 20 most recently merged PRs per repository = 500 PRs):
  - **AI tooling**: 7 repositories (140 PRs)
  - **TypeScript / JS**: 6 repositories (120 PRs)
  - **Python**: 6 repositories (120 PRs)
  - **DevOps / CLI**: 6 repositories (120 PRs)
- **Mode**: Baseline mode (no `--config` file supplied). ReviewLatch applies fail-closed defaults when no repository policy exists:
  - Requires at least one formal GitHub `APPROVED` review from a non-author on the exact merged `head` commit (after the most recent `BaseRefChangedEvent`, if any). Unauthenticated `COMMENTED` markers are ignored.
  - Flags any outstanding `CHANGES_REQUESTED` review and any unresolved `PullRequestReviewThread`.
  - Treats any non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, `PENDING`, `CANCELLED`, and `ACTION_REQUIRED`) as `checkFailed`, and zero non-`reviewlatch/` checks as `checkMissing`, because baseline mode cannot guess which skipped/path-filtered jobs are optional without `requiredChecks` in policy.
  - Reports `unpinnedChecks` (`appId === null`, excluding `reviewlatch/` contexts) as provenance telemetry only; it does not by itself mark a PR risky.
- **Point-in-time evaluation**: Checks (`filter=all` + `started_at`/`completed_at`), classic statuses (`created_at`), reviews (`submitted_at`), and new review threads (`comments.nodes[0].createdAt`) are evaluated as of `mergedAt` so post-merge reruns or approvals cannot hide merge-time gaps.
- **Known measurement limitations**:
  - GitHub GraphQL `PullRequestReviewThread` does not expose `resolvedAt`, so thread resolution reflects current state rather than exact merge-time state.
  - `audit-history` baseline JSON records non-`SUCCESS` check names without their raw conclusion string (e.g., `SKIPPED` vs `FAILURE` vs `CANCELLED`); baseline check-gap totals therefore overestimate true CI failures until scoped by a per-repo policy.
  - Baseline mode does not distinguish intentional maintainer-only merges from bypassed reviews.

## 2. Aggregate Findings (500 Merged PRs)

| Metric | PR Count | Share of 500 PRs | Repos Affected (of 25) |
| --- | ---: | ---: | ---: |
| Clean merged (zero baseline findings) | 71 | 14.2% | 9 (16 had 0 clean) |
| Flagged merged (>= 1 baseline finding) | 429 | 85.8% | 25 |
| Unreviewed or stale head (combined) | 171 | 34.2% | 21 |
| — `unreviewedHead` (no non-author `APPROVED` on any commit) | 143 | 28.6% | — |
| — `staleReview` (`APPROVED` on older/GC'd commit or pre-retarget) | 28 | 5.6% | 10 |
| Outstanding `CHANGES_REQUESTED` | 1 | 0.2% | 1 |
| Unresolved review threads (`131` threads total, max `20`/PR) | 57 | 11.4% | 17 |
| Check gaps (`checkMissing`: 38 [7.6%], `checkFailed`: 340 [68.0%]) | 378 | 75.6% | 25 (13 had 20/20) |
| Classic unpinned checks (`appId === null`, telemetry only) | 179 | 35.8% | 12 (7 had 20/20) |

### Gap Overlap & Check-Excluded View

Breaking down the 429 flagged PRs by finding combination isolates baseline check noise from human-gate gaps:

| Finding Combination | PR Count | Share of 500 PRs |
| --- | ---: | ---: |
| Check gap only (`checkMissing` / non-`SUCCESS` checks) | 214 | 42.8% |
| Review coverage gap only (`unreviewedHead` / `staleReview`) | 29 | 5.8% |
| Unresolved threads only | 17 | 3.4% |
| Multiple categories simultaneously | 169 | 33.8% |

- Excluding check findings entirely, **285 / 500 (57.0%)** had zero review, `CHANGES_REQUESTED`, or thread findings, while **215 / 500 (43.0%)** still merged with at least one human-gate gap.
- Of the **57** PRs with unresolved review threads, **44 (77.2%)** had a fresh formal `APPROVED` review on the merged `head` commit (`13` overlapped with review coverage gaps, including `5` with `staleReview`). Approval alone did not prevent unresolved review conversations from shipping.
- Across all **340** PRs with `checkFailed`, there were **1,563** non-`SUCCESS` check instances (max `33` on a single PR). Coarse keyword bucketing of check names identified `660` CI/test/build/matrix names, `144` docs/preview/deploy, `127` lint/format/type/security, `92` label/triage/stale/bot, and `11` coverage (`529` repo-specific/other), illustrating how path-filtered, optional, or skipped matrix checks dominate unconfigured baseline audits.

### Per-Repository Distribution (20 PRs Sampled per Repo)

| Metric (count per 20-PR repo) | Min | Median | p95 | Max | Mean |
| --- | ---: | ---: | ---: | ---: | ---: |
| Clean merged (baseline) | 0 | 0 | 14 | 17 | 3 |
| Clean ignoring check findings | 0 | 12 | 19 | 20 | 11 |
| Unreviewed or stale head | 0 | 4 | 20 | 20 | 7 |
| Unresolved threads | 0 | 2 | 8 | 8 | 2 |
| Check gaps (baseline) | 1 | 20 | 20 | 20 | 15 |

## 3. Ecosystem Cohort Breakdown (Anonymized)

| Cohort (Repos / PRs) | Clean | Unreviewed | Stale Review | `CHANGES_REQUESTED` | Unresolved Threads | Check Gaps (`missing` / `non-success`) | Check-Only Flagged | Unpinned Checks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| AI tooling (7 / 140) | 15 (10.7%) | 14 (10.0%) | 20 (14.3%) | 0 | 17 (12.1%) | 114 (0 / 114) | 80 | 60 (42.9%) |
| TypeScript/JS (6 / 120) | 0 (0.0%) | 54 (45.0%) | 1 (0.8%) | 1 | 9 (7.5%) | 109 (9 / 100) | 58 | 55 (45.8%) |
| Python (6 / 120) | 35 (29.2%) | 65 (54.2%) | 2 (1.7%) | 0 | 10 (8.3%) | 71 (28 / 43) | 10 | 46 (38.3%) |
| DevOps/CLI (6 / 120) | 21 (17.5%) | 10 (8.3%) | 5 (4.2%) | 0 | 21 (17.5%) | 84 (1 / 83) | 66 | 18 (15.0%) |
| **Total (25 / 500)** | **71 (14.2%)** | **143 (28.6%)** | **28 (5.6%)** | **1 (0.2%)** | **57 (11.4%)** | **378 (38 / 340)** | **214** | **179 (35.8%)** |

Notable cohort signal: **20 of the 28 `staleReview` PRs (71.4%)** appeared in the AI tooling cohort, consistent with fast-moving branches receiving follow-up pushes or automated updates after an initial approval.

## 4. Real-World GitHub Edge Case Discovered & Fixed

During the initial scan pass, **1 of the 25 repositories** (in the AI tooling cohort) failed closed with exit code `2` (`invalid: review.commit`). Read-only inspection showed **3 of its 20** sampled merged PRs contained reviews (including `APPROVED` and `COMMENTED`, from both human and bot accounts) with `commit_id: null` — a real GitHub REST API condition when force-pushes detach or garbage-collect the reviewed commit object.

Fix applied fail-closed without weakening Schema v1 or review state machines:

- Added `UNKNOWN_COMMIT_SHA` (`0000000000000000000000000000000000000000`) in `src/model.ts`.
- In `src/github.ts`, mapped strictly `r.commit_id === null` to `UNKNOWN_COMMIT_SHA` (empty strings, `undefined`, and malformed SHAs are still rejected by `parseSnapshot`, and an all-zero `headRefOid` is rejected).
  - Dropping `null`-commit reviews would silently clear `CHANGES_REQUESTED` or `DISMISSED` decisions (fail-open).
  - Keeping them with `UNKNOWN_COMMIT_SHA` ensures `APPROVED` with `null` cannot match `head` (flagged as `staleReview`), while `CHANGES_REQUESTED` and `DISMISSED` keep blocking/dismissing.
- Guarded `src/history.ts` so Codex `**Reviewed commit:** \`0000000\`` markers cannot spoof `staleReview` against `UNKNOWN_COMMIT_SHA`.
- Verified via synthetic regression coverage in `tests/unit/github.test.ts`. On re-scan, **25 / 25 repositories (500 / 500 merged PRs)** completed with zero errors.

## 5. Latency, Pagination & Operational Observations

| Scan Metric (per 20-PR repo, `node dist/cli.mjs`) | Value |
| --- | ---: |
| Minimum duration | 82.7 s |
| Median duration | 90.3 s |
| Mean duration | 90.5 s (~4.5 s / PR) |
| p95 duration | 101.4 s |
| Maximum duration | 106.6 s |
| Total cumulative scan time (25 repos) | 2,262.5 s (37.7 min) |
| Wall-clock time (concurrency 3) | 13 m 35 s |

- `UPDATED_AT DESC` pagination with the `pageMinUpdatedAt + 60s < kthMergedAt` early-stop guard completed cleanly across all 25 repositories (including high-activity monorepos) with zero cursor loops or truncation errors.
- Per-PR latency is dominated by sequential `gh api` subprocess execution (~7 sequential calls per PR: `readRevision` before/after, `reviews`, `reviewThreads`, `timelineItems`, `check-runs`, `statuses`), not GraphQL quota exhaustion (the full 25-repo run stayed comfortably within GitHub's 5,000-point/hour GraphQL budget).
- Concurrency 3 triggered no secondary rate-limit errors.

## 6. Architectural Takeaways

1. **Approval gates alone leave gaps**: Even ignoring all check findings, `57 / 500` PRs (`11.4%`) merged with unresolved review threads — and `77.2%` of those had a fresh approval on `head`. Deterministic thread-resolution checks complement GitHub approvals.
2. **Stale approvals concentrate in high-velocity workflows**: `staleReview` hit `40%` of sampled repositories (`10 / 25`) and `14.3%` of AI-tooling PRs. Re-verifying exact `head` SHA and base-branch stability (`lastBaseChange`) matters most when humans or agents push follow-up commits rapidly.
3. **Classic commit statuses remain common and unpinned**: `35.8%` of sampled PRs (`12 / 25` repos) relied on at least one classic commit status with `appId === null`. Surfacing provenance separately from pass/fail prevents false reds during adoption while highlighting spoofing exposure.
4. **Explicit `requiredChecks` policies are essential for signal-to-noise**: In unconfigured baseline mode, `42.8%` of PRs were flagged solely for non-`SUCCESS` checks. Teams adopting ReviewLatch should pin exact required GitHub App check runs in `reviewlatch.json` so optional/skipped matrix jobs do not drown out real stale-review and unresolved-thread defects.
5. **Fail-closed real-world API adaptation beats strict fragility**: Treating `commit_id: null` as an explicit non-matching sentinel preserves blocking review semantics (`CHANGES_REQUESTED`, `DISMISSED`) on rewritten git histories where naive validation fails or naive filtering fails open.
