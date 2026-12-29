<!-- 檔案用途：政策設定契約；所在層：技術文件；主要關聯：src/policy.ts、examples/reviewlatch.json。 -->
# Configuration

Use [the example](../examples/reviewlatch.json) as a starting point. JSON does not support comments; its field names are the navigation. The ready/stale JSON fixtures are synthetic, not captured from a real project.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Must be `1`. |
| `baseBranches` | Nonempty allowlist of branches this tool may consider. |
| `releaseBranches` | Subset requiring `--release` for merge readiness; may be empty. |
| `requiredChecks` | Nonempty list of `{ "name": "test", "appId": 15368 }`. Use the actual check name and app ID from your repository. |
| `review.kind` | `approval` for formal GitHub approvals. *(Legacy bot modes `codex`, `gemini`, `coderabbit`, `claude`, and `copilot` remain frozen pending removal in #58.)* |
| `review.logins` | Trusted GitHub logins, case-insensitive. PR authors cannot count as their own reviewer. May be empty (`[]`) when `review.minimum` is `0`. |
| `review.minimum` | Number of distinct trusted reviewers (`0` or more). Use `0` for solo-dev / CI-check-first workflows; `CHANGES_REQUESTED`, unresolved threads, and `requiredChecks` remain strictly enforced. |
| `mergeMethod` | `merge`, `squash`, or `rebase` *(retained for schemaVersion 1 compatibility; scheduled for simplification in #58)*. |

Unknown policy keys and missing fields are errors. `requiredChecks[].appId` must be an explicit positive integer or `null`. An integer pins the app; `null` intentionally accepts any producer with that name, including classic commit statuses. Prefer pinned apps. Duplicate matching results must all succeed. `reviewlatch/` contexts cannot be configured as required checks inside this policy.

`approval` uses the review's `commit_id`, state, author, and submission time. Ordinary later comments do not revoke an approval. A later dismissal or change request does. Retargeting the PR invalidates all earlier evidence, including retargeting away and back.

For solo developers or CI-check-first repositories without formal peer `APPROVED` reviews, set `review.minimum` to `0` (with `review.logins: []` if desired):

```json
{
  "schemaVersion": 1,
  "baseBranches": ["main"],
  "releaseBranches": [],
  "requiredChecks": [{ "name": "test", "appId": 15368 }],
  "review": { "kind": "approval", "logins": [], "minimum": 0 },
  "mergeMethod": "squash"
}
```

Even with `review.minimum: 0`, any outstanding `CHANGES_REQUESTED` review (from any reviewer), unresolved review thread, missing/failing required check, draft/closed state, conflict, or dependent PR still blocks readiness.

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

In baseline mode (without `--config`), `audit-history` treats every non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, and `PENDING`) as a gap; pass `--config` to narrow evaluation to your repository's `requiredChecks`. Known limitation: repositories using GitHub Merge Queue (`on: merge_group`) often leave unexpanded `SKIPPED` matrix check stubs (such as `${{ matrix.* }}`) on the PR head SHA, which baseline `audit-history` flags as `checkFailed`; pass `--config` scoped to PR-level `requiredChecks` to avoid false gaps.

`--release` applies to `check` and `status`. It declares that release authorization already exists; it does not obtain or authenticate that authorization. Exit `0`: selected check passed; `1`: blocked or gaps found; `2`: invalid input or API error. A `gate` success is not the same as full merge readiness.

After `status` exits `0` and explicit user authorization is in place, merge with native `gh`:

```sh
gh pr merge <PR> --repo OWNER/REPO --match-head-commit <FULL_40_CHAR_SHA>
```

The JSON output can contain review bodies and repository metadata. Store it with the same access restrictions as the repository; do not paste private snapshots into public issues.
