<!-- 檔案用途：記錄 150 個公開開源倉庫（目標 3,000、實測 2,980 筆已合併 PR）之匿名實證審計、異常案例與 API 邊界發現；所在層：實證分析文件；主要關聯：TECHNICAL.md、docs/empirical-oss-audit.md、docs/data/empirical-150-summary.json、docs/empirical-150-chart.html、scripts/empirical-audit-runner.mjs、scripts/empirical-audit-analyze.mjs。 -->
# Empirical OSS Audit Report (150 Repositories, 2,980 Audited Merged PRs)

This report extends the earlier [25-repo / 500-PR baseline study](empirical-oss-audit.md) to **150 distinct public open-source GitHub organizations** across **8 major ecosystems** (targeting 20 most recently merged PRs per repository = 3,000 PRs; sampled on 2026-12-28 with `node dist/cli.mjs audit-history --repo <OWNER/REPO> --limit 20 --json`).

- **Completed**: **149 / 150 repositories (2,980 merged PRs)** in strictly read-only, anonymized baseline mode.
- **Fail-closed API edge case**: **1 / 150 (`repo-092`, `devops-cloud`)** exited `2` due to `review.user: null` (deleted GitHub account on a `COMMENTED` review). It is preserved honestly in the denominator rather than silently replaced.
- **Interactive explorer & dataset**:
  - Offline interactive dashboard (zero external CDN requests): [empirical-150-chart.html](empirical-150-chart.html)
  - Anonymized JSON dataset: [data/empirical-150-summary.json](data/empirical-150-summary.json)

No individual repository names, PR numbers, author logins, commit SHAs, or raw check names are disclosed, and **zero** GitHub mutations, comments, or merge actions were performed.

## 1. Methodology & Cohort Design

- **Sampling criteria**: Public, non-archived, non-disabled, non-fork repositories pushed after `2026-06-01`, excluding pure list/tutorial repos (e.g., awesome lists, roadmaps, interview collections), **150 unique `owner.login` values**, and verified `>= 25` total merged PRs via batched GraphQL before scanning. The raw manifest and checkpoint cache stay strictly local inside gitignored `.audit-cache/`.
- **Ecosystem cohorts** (150 targeted / 149 completed):
  - `systems-rust-go`: 25 / 25 repos (500 PRs)
  - `typescript-js`: 25 / 25 repos (500 PRs)
  - `ai-tooling`: 20 / 20 repos (400 PRs)
  - `python`: 20 / 20 repos (400 PRs)
  - `devops-cloud`: 19 / 20 repos (380 PRs; 1 fail-closed on `review.user: null`)
  - `data-db-infra`: 15 / 15 repos (300 PRs)
  - `jvm-dotnet-web`: 15 / 15 repos (300 PRs)
  - `security-mobile-dev`: 10 / 10 repos (200 PRs)
- **Mode & fail-closed baseline rules**: Same baseline mode (no `--config`) as the 25-repo study:
  - Requires at least one formal GitHub `APPROVED` review from a non-author on the exact merged `head` commit (after the latest `BaseRefChangedEvent`, if any). Unauthenticated `COMMENTED` markers are ignored.
  - Flags outstanding `CHANGES_REQUESTED` reviews and unresolved `PullRequestReviewThread` items.
  - Treats any non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, `PENDING`, `CANCELLED`, `ACTION_REQUIRED`) as `checkFailed`, and zero non-`reviewlatch/` checks as `checkMissing`.
  - Reports classic unpinned commit statuses (`appId === null`, excluding `reviewlatch/`) as provenance telemetry only.
- **Anonymization & leak guard**: `scripts/empirical-audit-analyze.mjs` exports only positional IDs (`repo-001`..`repo-150`, `repo-XXX#pr-YY`), cohort labels, coarse check-name buckets, and aggregate counts. It fails closed via `assertNoIdentityLeak` if any forbidden key (`repo`, `repository`, `author`, `reviewers`, `head`, `pullRequests`, `stderrSummary`, `prNumber`), raw `owner/repo` string, 40-character commit SHA, or unexpected `github.com/` URL appears in the exported JSON or HTML.
- **Known measurement limitations**:
  - GitHub GraphQL `PullRequestReviewThread` does not expose `resolvedAt`, so thread resolution reflects current state rather than exact merge-time state.
  - Baseline JSON records non-`SUCCESS` check names without raw conclusion strings (`SKIPPED` vs `FAILURE` vs `CANCELLED`); baseline check-gap totals therefore overestimate true CI failures until scoped by a per-repo `reviewlatch.json`.
  - Baseline mode cannot distinguish intentional maintainer-only direct merges from bypassed peer reviews.

## 2. Aggregate Findings (2,980 Audited Merged PRs)

| Metric | PR Count | Share (of 2,980) | Repos Affected (of 149) | 25-Repo Study Baseline |
| --- | ---: | ---: | ---: | ---: |
| Clean merged (zero baseline findings) | 362 | 12.1% | 51 (98 had 0 clean) | 14.2% |
| Flagged merged (`>= 1` baseline finding) | 2,618 | 87.9% | 148 | 85.8% |
| Clean excluding check findings | 1,260 | 42.3% | — | 57.0% |
| Human-gate gap (excl. checks) | 1,720 | 57.7% | — | 43.0% |
| Unreviewed or stale head (combined) | 1,592 | 53.4% | 125 | 34.2% |
| — `unreviewedHead` | 1,465 | 49.2% | — | 28.6% |
| — `staleReview` | 127 | 4.3% | 41 (27.5%) | 5.6% |
| Outstanding `CHANGES_REQUESTED` | 14 | 0.5% | 12 (8.1%) | 0.2% |
| Unresolved review threads (`796` total, max `51`/PR) | 298 | 10.0% | 80 (53.7%) | 11.4% |
| Classic unpinned checks (`appId === null`, telemetry) | 1,096 | 36.8% | 67 (46 had 20/20) | 35.8% |
| Check gaps (`checkMissing`: 403 [13.5%], `checkFailed`: 1,733 [58.2%]) | 2,136 | 71.7% | 141 (66 had 20/20) | 75.6% |

### Gap Overlap & Check-Excluded View

| Finding Combination | PR Count | Share of 2,980 PRs |
| --- | ---: | ---: |
| Clean (zero baseline findings) | 362 | 12.1% |
| Check gap only (`checkMissing` / non-`SUCCESS`) | 898 | 30.1% |
| Review coverage gap only (`unreviewedHead` / `staleReview`) | 411 | 13.8% |
| Unresolved threads only | 29 | 1.0% |
| `CHANGES_REQUESTED` only | 0 | 0.0% |
| Multiple categories simultaneously | 1,280 | 43.0% |

- Of the **298** PRs with unresolved review threads, **126 (42.3%)** already carried a fresh formal `APPROVED` review on the exact merged `head` commit (`9` hotspot repos had `>= 4` such PRs). Fresh GitHub approval alone still failed to stop unresolved conversations from merging.
- Across the **1,733** PRs with `checkFailed`, there were **23,114** non-`SUCCESS` check instances (max **198** on a single PR). Coarse keyword bucketing (zero raw check names emitted):
  - `ci_test_build_matrix`: `11,368` (49.2%)
  - `other` (repo-specific/custom): `7,046` (30.5%)
  - `docs_preview_deploy`: `1,968` (8.5%)
  - `lint_format_type_security`: `1,583` (6.8%)
  - `label_triage_stale_bot`: `633` (2.7%)
  - `coverage`: `516` (2.2%)

### Per-Repository Distribution (20 PRs Sampled per Repo, n = 149)

| Metric (count per 20-PR repo) | Min | P10 | P25 | Median | P75 | P90 | P95 | Max | Mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Clean merged (baseline) | 0 | 0 | 0 | 0 | 3 | 9.2 | 14 | 20 | 2.43 |
| Clean excluding checks | 0 | 0 | 0 | 9 | 16 | 19 | 20 | 20 | 8.46 |
| Unreviewed or stale head | 0 | 0 | 2 | 10 | 20 | 20 | 20 | 20 | 10.68 |
| Stale review | 0 | 0 | 0 | 0 | 1 | 3 | 5 | 10 | 0.85 |
| Unresolved threads PRs | 0 | 0 | 0 | 1 | 3 | 6 | 7.6 | 13 | 2.00 |
| Check gaps (baseline) | 0 | 2 | 8 | 18 | 20 | 20 | 20 | 20 | 14.34 |
| Classic unpinned checks | 0 | 0 | 0 | 0 | 20 | 20 | 20 | 20 | 7.36 |

## 3. Ecosystem Cohort Breakdown (Anonymized)

| Cohort (Repos / PRs) | Clean | Clean Excl. Checks | Unreviewed | Stale Review | `CHANGES_REQ` | Unresolved Threads | Approved + Unresolved | Check Gaps (`miss` / `fail`) | Check-Only | Unpinned |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ai-tooling` (20 / 400) | 16 (4.0%) | 81 (20.3%) | 301 (75.3%) | 10 (2.5%) | 1 | 49 (12.3%) | 8 | 282 (15 / 267) | 65 | 112 (28.0%) |
| `data-db-infra` (15 / 300) | 18 (6.0%) | 181 (60.3%) | 62 (20.7%) | 27 (9.0%) | 2 | 50 (16.7%) | 30 | 272 (46 / 226) | 163 | 154 (51.3%) |
| `devops-cloud` (19 / 380) | 96 (25.3%) | 248 (65.3%) | 84 (22.1%) | 16 (4.2%) | 1 | 35 (9.2%) | 31 | 237 (38 / 199) | 152 | 233 (61.3%) |
| `jvm-dotnet-web` (15 / 300) | 30 (10.0%) | 67 (22.3%) | 213 (71.0%) | 13 (4.3%) | 3 | 18 (6.0%) | 6 | 192 (82 / 110) | 37 | 54 (18.0%) |
| `python` (20 / 400) | 48 (12.0%) | 148 (37.0%) | 226 (56.5%) | 14 (3.5%) | 5 | 25 (6.3%) | 12 | 274 (109 / 165) | 100 | 103 (25.8%) |
| `security-mobile-dev` (10 / 200) | 36 (18.0%) | 78 (39.0%) | 104 (52.0%) | 14 (7.0%) | 2 | 18 (9.0%) | 4 | 137 (62 / 75) | 42 | 45 (22.5%) |
| `systems-rust-go` (25 / 500) | 41 (8.2%) | 167 (33.4%) | 307 (61.4%) | 13 (2.6%) | 0 | 68 (13.6%) | 13 | 370 (23 / 347) | 126 | 167 (33.4%) |
| `typescript-js` (25 / 500) | 77 (15.4%) | 290 (58.0%) | 168 (33.6%) | 20 (4.0%) | 0 | 35 (7.0%) | 22 | 372 (28 / 344) | 213 | 228 (45.6%) |
| **Total (149 / 2,980)** | **362 (12.1%)** | **1,260 (42.3%)** | **1,465 (49.2%)** | **127 (4.3%)** | **14 (0.5%)** | **298 (10.0%)** | **126** | **2,136 (403 / 1,733)** | **898** | **1,096 (36.8%)** |

Notable cross-ecosystem contrasts at `n = 2,980`:
- **Review-coverage dispersion is wide**: `ai-tooling` (`75.3%` unreviewed) and `jvm-dotnet-web` (`71.0%`) merged mostly without formal GitHub `APPROVED` reviews (reflecting maintainer-direct workflows or external review systems), whereas `data-db-infra` (`20.7%`) and `devops-cloud` (`22.1%`) showed the strongest approval discipline — yet `devops-cloud` (`61.3%`) and `data-db-infra` (`51.3%`) also had the highest reliance on unpinned classic commit statuses (`appId === null`).
- **Stale approvals are broader than AI repos alone**: While the smaller 25-repo study saw `staleReview` concentrate in AI tooling, the 150-repo study reveals `staleReview` across **41 / 149 (27.5%)** repos in every single ecosystem, peaking in `data-db-infra` (`9.0%`) and `security-mobile-dev` (`7.0%`).

## 4. Anonymized Anomaly Case Analysis

Full filterable anomaly records are embedded in [empirical-150-chart.html](empirical-150-chart.html) and [data/empirical-150-summary.json](data/empirical-150-summary.json).

| Anomaly Category | Total Count | Representative Anonymized Cases |
| --- | ---: | --- |
| Unresolved thread storms (`>= 5` threads/PR) | 40 PRs | `repo-080#pr-05` (`systems-rust-go`): **51** unresolved threads without fresh approval; `repo-115#pr-14` (`jvm-dotnet-web`): **34** unresolved threads; `repo-073#pr-07` (`systems-rust-go`): **15** unresolved threads. |
| Outstanding `CHANGES_REQUESTED` merges | 14 PRs (12 repos) | `repo-001#pr-15` (`ai-tooling`): merged with `CHANGES_REQUESTED`, `unreviewedHead`, `3` unresolved threads, and `checkGap`; `repo-052#pr-06` & `repo-052#pr-11` (`python`): fresh approval on head coexisted with another reviewer's unresolved `CHANGES_REQUESTED` (`2` and `4` unresolved threads). |
| High-risk multi-category (`>= 3` categories) | 141 PRs | `repo-001#pr-15` triggered **all 4 categories simultaneously** (`checkGap`, `unreviewedHead`, `changesRequested`, `unresolvedThreads(3)`). |
| Stale-review burst repos (`>= 4` stale PRs/20) | 14 repos | `repo-115` (`jvm-dotnet-web`): **10/20 (50%)** stale approvals; `repo-008` (`ai-tooling`): **9/20 (45%)**; `repo-148` (`security-mobile-dev`): **7/20 (35%)**. |
| Approved + unresolved-thread hotspots (`>= 4` PRs/20) | 9 repos | `repo-025` (`typescript-js`): **7/20** PRs had both fresh `APPROVED` on `head` and unresolved threads; `repo-098` (`devops-cloud`): **6/20**; `repo-039` (`typescript-js`): **5/20**. |
| Zero-CI / missing-check repos (`>= 5` missing PRs/20) | 26 repos | `repo-046` (`python`), `repo-112` & `repo-116` (`jvm-dotnet-web`): **20/20** PRs had zero non-ReviewLatch CI checks reported at merge time. |
| 100% classic unpinned status repos (`20/20` PRs) | 46 repos | `repo-002`, `repo-003`, `repo-007` (`ai-tooling`), among 46 repos relying exclusively on classic statuses (`appId === null`). Telemetry only. |
| Clean baseline exemplars (`>= 12` clean PRs/20) | 13 repos | `repo-035` (`typescript-js`): **20/20 (100%)** clean baseline PRs; `repo-085` (`systems-rust-go`) and `repo-124` (`jvm-dotnet-web`): **18/20 (90%)**. |
| Real-world GitHub API edge case | 1 repo | `repo-092` (`devops-cloud`): failed closed (`exitCode=2`, `invalid_review_user`). |

## 5. Real-World GitHub API Edge Cases Discovered

1. **Deleted-account ghost review (`review.user: null`) on `repo-092`**:
   - Read-only diagnostic verified `1 / 20` sampled merged PRs contained a `COMMENTED` review whose REST API payload had `user: null` (deleted GitHub account). `src/github.ts` (`object(r.user, 'review.user')`) failed closed with `invalid: review.user`.
   - **Why no patch is bundled in this PR**: Per `AGENTS.md`, review-trust changes require independent review and an isolated PR. Importantly, a naive fix mapping `user: null` to a shared `'ghost'` login string would introduce a subtle bug in `hasOutstandingChangesRequested` (`src/history.ts`): two *different* deleted accounts could collide under the same `'ghost'` key, letting a later `APPROVED`/`DISMISSED` from one deleted user accidentally clear another deleted user's `CHANGES_REQUESTED`. A dedicated follow-up PR should key `null`-user reviews uniquely (e.g., by immutable `review.id`) while excluding them from trusted reviewer coverage.
2. **Stale/divergent `GET /rate_limit` under sustained GraphQL batch scanning**:
   - After ~47 repos in Pass 1, `GET /rate_limit` continued reporting `graphql.remaining: 4,361` (`used: 639`, `reset: 1798480406`), while actual `POST /graphql` calls returned `X-Ratelimit-Remaining: 0`, `X-Ratelimit-Used: 5,000`, `X-Ratelimit-Reset: 1798478601` (`graphql_rate_limit`).
   - `scripts/empirical-audit-runner.mjs` was updated to probe `POST /graphql -i` HTTP response headers directly and take `min(headerRemaining, restRemaining)`, which accurately paused `778s` until reset before completing Pass 2 cleanly.
3. **CLI `--json` error masking on `stdout`**:
   - `dist/cli.mjs audit-history --json` emits `{"schemaVersion":1,"error":"github"}` on `stdout` with empty `stderr`, hiding whether `gh` failed due to a transient network/secondary-limit blip vs a permanent schema error. The batch runner now inspects both `stdout` JSON and `stderr`, retrying `github_operation_error` with bounded exponential backoff (recovering 4 transient failures in Pass 2: `repo-056`, `repo-057`, `repo-058`, `repo-060`).

## 6. Latency, Quota & Reproducible Runner Usage

| Metric | Value |
| --- | ---: |
| Scan duration per 20-PR repo (min / p25 / median / p75 / p95 / max) | `82.0 s` / `97.0 s` / `103.0 s` / `108.6 s` / `128.0 s` / `173.0 s` |
| Mean scan duration per repo | `104.95 s` (~`5.25 s` / PR) |
| Total cumulative repo scan time (149 repos) | `15,637.9 s` (`4.34 hr`) |
| Total wall-clock elapsed (Pass 1 + quota wait + Pass 2 `--retry-errors`, `concurrency=3`) | `6,580 s` (`109.7 min`) |
| Effective GraphQL cost per 20-PR repo | ~`85–105` GraphQL pts (requiring ~2 hourly windows for 150 repos) |

### Running Locally With Your Own Manifest

```sh
bun run build
node scripts/empirical-audit-runner.mjs \
  --manifest /path/to/private-manifest.json \
  --cache-dir .audit-cache/empirical-150 \
  --limit 20 --concurrency 3 --min-core 300 --min-graphql 400 --retry-errors

node scripts/empirical-audit-analyze.mjs \
  --cache-dir .audit-cache/empirical-150 \
  --json-out docs/data/empirical-150-summary.json \
  --html-out docs/empirical-150-chart.html \
  --target-repos 150
```

## 7. Architectural Takeaways

1. **Unresolved review threads slip past fresh approvals at scale**: `126 / 298` (`42.3%`) unresolved-thread PRs across 8 ecosystems already had a fresh formal `APPROVED` review on `head`, confirming that deterministic thread-resolution checks complement GitHub approvals.
2. **Stale approvals affect more than a quarter of OSS repos**: `41 / 149` (`27.5%`) repos merged at least one PR with a stale approval (`127` PRs total; up to `10/20` in one repo). Exact `HEAD` SHA binding remains essential in any high-velocity workflow.
3. **Classic unpinned statuses are endemic**: `36.8%` of PRs (`67 / 149` repos; `46` exclusively unpinned) lacked a GitHub App ID on at least one check status, validating ReviewLatch's choice to report provenance separately while encouraging App-pinned `requiredChecks`.
4. **Policy scoping cuts baseline noise without hiding real defects**: `898 / 2,980` (`30.1%`) PRs were flagged solely for baseline non-`SUCCESS` checks (max `198` checks on a single PR), whereas `1,720 / 2,980` (`57.7%`) still carried human-gate gaps.
5. **Large-scale read-only audits require header-authoritative quota guards**: Relying solely on `GET /rate_limit` fails under sustained GraphQL load; future batch tooling and CLI telemetry should respect live `X-Ratelimit-*` HTTP headers directly.
