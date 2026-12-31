<!-- 檔案用途：政策設定契約；所在層：技術文件；主要關聯：src/policy.ts、examples/reviewlatch.json。 -->
# Configuration

Use [the example](../examples/reviewlatch.json) as a starting point. JSON does not support comments; its field names are the navigation. The ready/stale JSON fixtures are synthetic, not captured from a real project.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Must be `1`. |
| `baseBranches` | Nonempty allowlist of branches this tool may consider. |
| `releaseBranches` | Subset requiring `--release` for merge readiness; may be empty. |
| `requiredChecks` | Nonempty list of `{ "name": "test", "appId": 15368 }`. Use the actual check name and app ID from your repository. |
| `review.kind` | Must be `approval` (formal GitHub reviews only; legacy bot prose parsers were removed in #58). |
| `review.logins` | Trusted GitHub logins, case-insensitive. PR authors cannot count as their own reviewer. Must be `[]` when `review.minimum` is `0`. |
| `review.minimum` | Number of distinct trusted approvals required (`0` for solo-maintainer + AI mode, or `>= 1` up to `review.logins.length` for team mode). |

Unknown policy keys (including the removed `mergeMethod` field) and missing fields are errors. `requiredChecks[].appId` must be an explicit positive integer or `null`. An integer pins the app; `null` intentionally accepts any producer with that name, including classic commit statuses. Prefer pinned apps. Duplicate matching results must all succeed. `reviewlatch/` contexts cannot be configured as required checks inside this policy.

### Team Mode vs Solo-Maintainer + AI Mode

- **Team mode** ([examples/reviewlatch.json](../examples/reviewlatch.json)): set `review.minimum >= 1` with explicit `review.logins`. At least that many distinct non-author trusted reviewers must formally approve the exact current head after any base-branch retarget.
- **Solo-maintainer + AI mode** ([reviewlatch.json](../reviewlatch.json)): set `review.minimum: 0` with `review.logins: []` (any non-empty `logins` list with `minimum: 0` fails closed with `InputError('review.logins')`). This disables peer-approval count while still enforcing pinned `requiredChecks`, zero unresolved review threads, zero outstanding `CHANGES_REQUESTED`, `MERGEABLE` / `CLEAN`, dependent PR blocking, and before/after revision stability.

`approval` uses the review's `commit_id`, state, author, and submission time. Ordinary later comments do not revoke an approval. A later dismissal or change request does. Retargeting the PR invalidates all earlier evidence, including retargeting away and back.

Keep policy outside an untrusted PR checkout. A contributor who can replace the policy or the executable can replace the decision. Protect policy changes with CODEOWNERS/review rules appropriate to your team. This toolkit does not install repository rules automatically.

## CLI reference

All commands are **strictly read-only** and emit **English-only** diagnostics (or `--json` with `schemaVersion: 1`). Every command except `audit-history` requires `--config FILE` (`audit-history` accepts `--config FILE` optionally). Live commands require `NUMBER --repo OWNER/REPO` (or `--repo OWNER/REPO` for `audit-history`).

| Command | Reads | Writes |
| --- | --- | --- |
| `check --snapshot FILE` | Offline snapshot | None |
| `status NUMBER` | Complete live snapshot, full merge policy | None |
| `threads NUMBER` | Complete live snapshot, prints unresolved threads | None |
| `gate NUMBER` | Complete live snapshot, review-only decision | None |
| `audit-history (--snapshots FILE \| --repo OWNER/REPO [--limit N])` | Offline merged bundle or recent merged live PRs (`1..50`, default `20`; scans up to 2,000 updated merged PRs before failing closed) | None |

In baseline mode (without `--config`), `audit-history` treats every non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, and `PENDING`) as a gap; pass `--config` to narrow evaluation to your repository's `requiredChecks`. Known limitation: repositories using **GitHub Merge Queue** often emit `SKIPPED` jobs on PR heads or execute required suites only on temporary `merge_group` refs. Because collection reads checks from the PR head, `--config` can exclude unrelated `SKIPPED` jobs, but **cannot** recover required check results that run exclusively on `merge_group` (configuring such a suite still produces `checkMissing`).

If GitHub returns a canonical `nameWithOwner` that differs from `--repo` (for example, after a repository rename or transfer), ReviewLatch fails closed with exit `2` and error code `repoMismatch` showing the canonical name rather than following redirects silently.

`--release` applies to `check` and `status`. It declares that release authorization already exists; it does not obtain or authenticate that authorization. Exit `0`: selected check passed; `1`: blocked or gaps found; `2`: invalid input or API error. A `gate` success is not the same as full merge readiness.

After `status` exits `0` and explicit user authorization is in place, merge with native `gh`:

```sh
gh pr merge <PR> --repo OWNER/REPO --match-head-commit <FULL_40_CHAR_SHA>
```

The JSON output can contain review bodies and repository metadata. Store it with the same access restrictions as the repository; do not paste private snapshots into public issues.

### Actionable `--json` remediation envelope

`check`, `status`, `gate`, `threads`, and exit-`2` error outputs with `--json` include a deterministic `remediation` object (exit codes `0` / `1` / `2` remain unchanged and ReviewLatch never executes `suggestedCommand`):

| Field | Type | Meaning |
| --- | --- | --- |
| `code` | `string` | `'ready'`, the highest-priority `ReasonCode` (`closed`, `draft`, `base`, `threadsIncomplete`, `changesRequested`, `threads`, `reviewMissing`, `checkMissing`, `checkFailed`, `mergeable`, `mergeState`, `dependents`, `release`), or an error code (`github`, `changed`, `repoMismatch`, `invalid`, `error`). |
| `retryable` | `boolean` | `true` for transient/waiting states (`threadsIncomplete`, `checkMissing`, `checkFailed`, `mergeable`, `mergeState`, `github`, `changed`). |
| `evidenceStatus` | `string` | `'complete'`, `'incomplete'`, `'stale'`, or `'unavailable'`. |
| `safeNextAction` | `string` | Deterministic English guidance explaining the safest next step. |
| `suggestedCommand` | `string` | Exact read-only follow-up or native `gh pr merge <N> --repo <OWNER/REPO> --match-head-commit <HEAD_SHA>` (only when `ready === true` in merge mode). Never interpolates unvalidated branch names or arbitrary local paths. |
| `failingChecks` | `string[]` | Deduplicated, sorted required check names with `checkMissing` or `checkFailed`. |
| `unresolvedThreadIds` | `string[]` | Deduplicated, sorted IDs of unresolved review threads. |

In `gate --json` (`purpose: 'review'`) and `threads --json`, `ready === true` emits a `reviewlatch status ...` follow-up instead of `gh pr merge` because review/thread checks alone are not full merge readiness. `audit-history --json` remains a multi-PR historical report without a single-PR `remediation` block.
