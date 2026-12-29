<!-- 檔案用途：政策設定契約；所在層：技術文件；主要關聯：src/policy.ts、examples/reviewlatch.json。 -->
# Configuration

Use [the example](../examples/reviewlatch.json) as a starting point. JSON does not support comments; its field names are the navigation. The ready/stale JSON fixtures are synthetic, not captured from a real project.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Must be `1`. |
| `baseBranches` | Nonempty allowlist of branches this tool may consider. |
| `releaseBranches` | Subset requiring `--release` for merge readiness; may be empty. |
| `requiredChecks` | Nonempty list of `{ "name": "test", "appId": 15368 }`. Use the actual check name and app ID from your repository. |
| `review.kind` | `approval` for formal GitHub approvals; `codex` for explicitly versioned review evidence; `gemini`, `coderabbit`, `claude`, or `copilot` for AI review bots verified on current `head` with `0` inline comments. |
| `review.logins` | Trusted GitHub logins, case-insensitive. PR authors cannot count as their own reviewer. |
| `review.minimum` | Number of distinct trusted reviewers, at least one. |
| `mergeMethod` | `merge`, `squash`, or `rebase`; the repository must allow it. |

Unknown policy keys and missing fields are errors. `requiredChecks[].appId` must be an explicit positive integer or `null`. An integer pins the app; `null` intentionally accepts any producer with that name, including classic commit statuses. Prefer pinned apps. Duplicate matching results must all succeed. `reviewlatch/` contexts cannot be configured as required checks inside this policy.

`approval` uses the review's `commit_id`, state, author, and submission time. Ordinary later comments do not revoke an approval. A later dismissal or change request does. Retargeting the PR invalidates all earlier evidence, including retargeting away and back.

`codex` additionally requires `**Reviewed commit:**` followed by a backtick-quoted 7–40 character hexadecimal SHA. Formal reviews must bind that marker to their `commit_id`; standalone comments must resolve the abbreviated SHA through GitHub to the exact full head. Only configured logins count. A version marker proves a review round occurred, not that every finding is correct or fixed: unresolved threads and changes-requested reviews are separate blockers. Reviewers remain responsible for substantive assessment.

`gemini`, `coderabbit`, `claude`, and `copilot` target AI code-review bots (such as `gemini-code-assist[bot]`, `coderabbitai[bot]`, `claude[bot]`, and `copilot-pull-request-reviewer[bot]`) that submit `COMMENTED` pull request reviews. All four fail closed on the exact current `head` (after `lastBaseChange`):

- Every qualifying review must match the bot's clean summary format (`## Code Review` with non-empty active body, no `Summary of Findings` blockers, no `critical`/`high`/`medium` severity badges or `Merge Readiness` blocking statements, and matching `**Reviewed commit:**` when stated for `gemini`; single `**Actionable comments posted: 0**` with `outsideDiffCount === 0`, complete batch publication, and no conflicting commit SHA for `coderabbit`; `bhfs`/`bhrv` markers or `## Claude Code Review` with no `🔴`/blocking findings or `**Nothing blocking.**` for `claude`; `<!-- ccr-overview-v2 -->` with `Approval recommended` + `**No open issues**`, or `## Pull request overview` with full `N out of N` file coverage and `no comments` for `copilot`), carry no quota/rate-limit/skipped/failure banner (in either PR reviews or trusted PR issue comments), and have **0 inline pull request review comments** (`inlineCommentCount === 0`) as well as 0 unresolved review threads.
- Any review with inline comments, missing review/comment correlation IDs, missing `inlineCommentCount`, bare `\r`, or bidi controls is rejected.

`review-post` and `threads` mutation inputs also block accidental `@codex` mentions, `/gemini` bot slash commands (such as `/gemini review`, `/gemini summary`, `/gemini help`, or standalone `/gemini`), and `@coderabbitai` mentions so independent review comments and thread replies do not unexpectedly trigger GitHub bot reruns.

Keep policy outside an untrusted PR checkout. A contributor who can replace the policy or the executable can replace the decision. Protect policy changes with CODEOWNERS/review rules appropriate to your team. This toolkit does not install repository rules automatically.

## CLI reference

Every command except `review-post`, `audit-history`, `handoff-plan`, and `init` requires `--config FILE` (`audit-history` and `handoff-plan` accept `--config FILE` optionally). Live commands require `NUMBER --repo OWNER/REPO` (or `--repo OWNER/REPO` for `audit-history` and optional `--repo OWNER/REPO` for `init --suggest`).

| Command | Reads | Writes |
| --- | --- | --- |
| `check --snapshot FILE` | Offline snapshot | None |
| `status NUMBER` | Complete live snapshot, full merge policy | None |
| `threads NUMBER` | Complete live snapshot, prints unresolved threads | None |
| `gate NUMBER` | Complete live snapshot, review-only decision | Only with `--publish`: pending then success/failure status |
| `merge NUMBER` | Complete live snapshot | Only with `--execute --expect-head SHA`: guarded merge |
| `audit-history (--snapshots FILE \| --repo OWNER/REPO [--limit N])` | Offline merged bundle or recent merged live PRs (`1..50`, default `20`; scans up to 2,000 updated merged PRs before failing closed) | None |
| `handoff-plan (NUMBER --repo OWNER/REPO \| --snapshot FILE [--comments FILE])` | PR snapshot and issue-comment `agy-review-state:v1` receipts; computes 5-section handoff draft and fail-closed `continue`/`idle` mode | Optional local UTF-8 files (`--anchor-out`, `--prompt-out` when `continue`) |
| `init --suggest [--workflows-dir DIR] [--repo OWNER/REPO [--limit N] \| --snapshots FILE]` | Local `.github/workflows` YAML files (non-symlink, `<= 256 KB` each, up to 50 files) and optional merged PR history bundle or read-only live history | None by default (stdout only); `--write FILE` writes atomically (`O_EXCL \| O_NOFOLLOW`) and refuses overwrite without `--force` |

In baseline mode (without `--config`), `audit-history` treats every non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, and `PENDING`) as a gap; pass `--config` to narrow evaluation to your repository's `requiredChecks`. Pass `--format sarif` on `audit-history` to emit SARIF 2.1.0 (`RL001`–`RL007` findings at `error` level plus `RL008` `unpinnedChecks` provenance telemetry at `note` level, preserving exit codes `0`/`1`/`2` and mutually exclusive with `--json`).

`init --suggest` always emits a schema-valid v1 policy draft (`parsePolicy` verified) with `requiresManualReview` and explicit `warnings` whenever human confirmation is required (for example, placeholder `maintainer-login`, unpinned `appId: null` statuses, conflicting app IDs, missing workflow directories, or zero discovered non-noisy checks). `--snapshots` expects a merged history bundle (`state === "MERGED"`, matching `examples/history.json`). It excludes `reviewlatch/` self-checks, workflow jobs lacking `pull_request`/`pull_request_target`/`push` triggers, empirical noisy buckets (`docs_preview_deploy`, `label_triage_stale_bot`, `coverage`), and history checks that are predominantly `SKIPPED` or `NEUTRAL`, recording every exclusion with a reason.

`--json` returns versioned data with a machine-readable remediation envelope (`code`, `retryable`, `evidenceStatus`, `safeNextAction`) nested under `remediation` across all commands, and also flattened at the top level on `check`, `status`, `gate`, `merge`, and error responses (preserving all existing keys such as `error`, `field`, `decision`, and exit codes `0`/`1`/`2`). Error classification stays fail-closed without leaking raw `stderr`/`stdout` or tokens: `publicationUnknown` is non-retryable (`inspect_remote_before_retry`), unknown GitHub errors are non-retryable (`escalate_to_human`), `changed` is retryable (`refresh_and_recheck`), and mixed retryable + non-retryable gate blockers always report `retryable: false` anchored on the first non-retryable blocker.

`--release` applies to `check`, `status`, and `merge`. It declares that release authorization already exists; it does not obtain or authenticate that authorization. `--locale en|zh|id|ja|ko|es` changes human output. Exit `0`: selected check passed (or `init --suggest` generated a draft); `1`: blocked; `2`: error or uncertain write outcome. A `gate` success is not the same as full merge readiness.

The JSON output can contain review bodies and repository metadata. Store it with the same access restrictions as the repository; do not paste private snapshots into public issues.
