<!-- 檔案用途：GitLab (glab) / Gitea adapter 設計 RFC（對應 #22）；所在層：設計文件；主要關聯：src/index.ts、src/model.ts、src/policy.ts、src/gate.ts、src/readiness.ts、src/checks.ts、src/history.ts、docs/rfc-ghes-host.md。 -->
# RFC: GitLab (`glab`) and Gitea Adapter Design

- **Status**: Draft RFC (no production code changes yet)
- **Tracking issue**: [#22](https://github.com/sunpochin/reviewlatch/issues/22)
- **Companion RFC**: [GitHub Enterprise Server (`--host`) Adapter](rfc-ghes-host.md) (#15)
- **Trust-boundary review**: Required before merging any implementation PR, per `AGENTS.md` (touches external CLI/API invocation, credential handling, review trust mapping, and head-locked merge writes).

> All hostnames, namespaces, repositories, logins, SHAs, and API payloads in this document are fictitious synthetic examples.

## 1. Goal and Architectural Invariants

Extend ReviewLatch beyond GitHub/GHES by designing **GitLab (`glab`)** and **Gitea** read/delivery adapters that reuse the existing zero-I/O pure decision core:

- `src/gate.ts` (`evaluate`, `currentReviewers`, `sameRevision`)
- `src/history.ts` (`parseHistoryBundle`, `auditHistory`)
- `src/readiness.ts` (`inspectPrState`, `inspectThreads`)
- `src/checks.ts` (`checkOutcome`, `latestChecksByName`)
- `src/model.ts` (`parseSnapshot`, `normalizeAllowedHost` from RFC #15)
- `src/policy.ts` (`parsePolicy`)

Three invariants from #22 and `tests/unit/history-and-contracts.test.ts:913-929` are **non-negotiable**:

1. **Zero-I/O pure core**: Every file reachable from `src/index.ts` (`index.ts`, `model.ts`, `policy.ts`, `checks.ts`, `readiness.ts`, `gate.ts`, `review-loop.ts`, `history.ts`) must never import `node:child_process`, `node:fs`, `node:http(s)`, or any file under `src/adapters/`, and must never call `fetch()`, `spawnSync()`, `Bun.*`, or `process.*`.
2. **Argv-only invocation**: Adapter commands invoke `glab` (and `tea`, if used) strictly via argv arrays with `spawnSync`—never shell string interpolation. Host validation reuses RFC #15's `normalizeAllowedHost()`.
3. **Fail-closed & head-locked writes**: Missing, unpinned, or ambiguous evidence stops the operation. No missing list becomes `[]`. Merge writes default to dry-run, require literal `execute: true` and a full 40-char `expectHead` SHA, re-collect a second complete snapshot matching `sameRevision()`, pass the platform's head-lock parameter (`sha` on GitLab, `head_commit_id` on Gitea), explicitly disable auto-merge and branch deletion, and **never retry** an uncertain write outcome.

## 2. Target Module Boundary

```mermaid
flowchart LR
  subgraph Pure["Pure Core (zero-I/O, exported by src/index.ts)"]
    M["model.ts / policy.ts"]
    R["readiness.ts / checks.ts"]
    G["gate.ts / history.ts / review-loop.ts"]
  end
  subgraph Adapters["Platform Adapters (I/O boundary, NOT imported by src/index.ts)"]
    C["adapters/contract.ts (ForgeAdapter interface)"]
    GH["github.ts (github.com + GHES --host)"]
    GL["adapters/gitlab.ts (glab api argv)"]
    GT["adapters/gitea.ts (tea api argv or strict HTTPS)"]
  end
  CLI["cli.ts / delivery.ts"] --> C
  C --> GH
  C --> GL
  C --> GT
  GH --> M
  GL --> M
  GT --> M
  CLI --> G
  G --> R
  G --> M
```

Proposed adapter contract (`src/adapters/contract.ts` — **not** part of `pureFiles` in `tests/unit/history-and-contracts.test.ts` and never imported from `src/index.ts`):

```ts
export type ForgeKind = 'github' | 'gitlab' | 'gitea';
export type RevisionIdentity = {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  draft: boolean;
  head: string;
  headBranch: string;
  base: string;
  baseBranch: string;
  isCrossRepo: boolean;
  mergeable: string;
  mergeState: string;
  mergeCommit?: string | null;
};
export interface ForgeAdapter {
  readonly kind: ForgeKind;
  readonly host: string;
  readRevision(target: string, number: number): RevisionIdentity;
  collectSnapshot(target: string, number: number, policy: Policy | null, opts: {
    includeDependents: boolean;
    asOfInstant?: number;
  }): Snapshot;
  mergeHeadLocked(target: string, number: number, expectedHead: string, method: Policy['mergeMethod']): {
    merged: boolean;
    mergeCommit: string;
  };
}
```

> **Note**: Keeping `src/delivery.ts` as the single orchestrator (`initial` collect → `evaluate` → `execute` check → `fresh` collect → `sameRevision` check → `evaluate` → single `mergeHeadLocked` call → post-merge `readRevision` confirmation) avoids duplicating the double-snapshot TOCTOU guard across three platforms.

## 3. Core Model & Policy Gaps to Address First

Reading `main` reveals four concrete assumptions in the current Schema v1 pure core that adapters must handle explicitly without silently weakening security:

| Gap on `main` | Current constraint | Proposed handling |
| --- | --- | --- |
| **Nested repository paths** | `repository()` (`src/model.ts:88-91`) permits only two segments (`owner/repo`). GitLab supports subgroups (`acme-corp/platform/billing-api`). | Keep `repository()` strict for GitHub/Gitea. Add a pure `gitlabProjectPath()` helper (`>= 2` ASCII segments matching `[A-Za-z0-9][A-Za-z0-9_.-]*`, rejecting `.`, `..`, `%`, trailing `.git`, empty segments). Keep `Snapshot.repository` Schema v1 compatible only when the path is normalized strictly, or introduce `repositoryPath` / Schema v2 when GitLab support moves from RFC to production. **Rejected alternative**: loosening `repository()` globally would weaken GitHub/Gitea slug validation. |
| **Check issuer identity (`appId`)** | `Check.appId` is `number \| null` (`src/model.ts:9`). Neither GitLab CI jobs/pipelines nor Gitea commit statuses carry a GitHub App integer `appId`. | **v1 prototype (recommended)**: emit `appId: null` (unpinned provenance, identical to classic GitHub commit statuses), surface it in `auditHistory`'s `unpinnedChecks` telemetry, and require policy authors to write `"appId": null` explicitly (never spoof a fake integer `appId`!). **Future Schema v2**: add optional `issuer: { kind: 'github-app' \| 'gitlab-job' \| 'gitlab-external' \| 'gitea-status'; id: string }` if pipeline/job-source pinning is needed. |
| **`mergeState` (`CLEAN` default)** | `inspectPrState` (`src/readiness.ts:45-46`) defaults strictly to `mergeable: ['MERGEABLE']` and `mergeState: ['CLEAN']`. | Map only states that strictly mean conflict-free and ready to merge to `'MERGEABLE'` / `'CLEAN'`. Any unknown, running, draft, blocked, or missing platform state maps to its literal upper-case token or `'UNKNOWN'` so `evaluate()` fails closed. |
| **Error codes & `i18n.ts`** | `OperationError.code` currently names `'github'`, and `src/i18n.ts` has `en`/`zh`/`id` messages for `github` only. | Extend `OperationError.code` (or add platform-scoped `remoteReadFailed`, `unsupportedCapability`, `hostMismatch`) with matching `en`, `zh`, and `id` entries in the same PR. Do not misuse `'github'` messages for GitLab/Gitea failures. |

## 4. Transport & Argv-Only Invocation Contracts

### 4.1 GitLab adapter (`glab api`)

- **Default host**: `gitlab.com`, overridable via `--host` / `policy.host` validated by RFC #15's `normalizeAllowedHost()` (e.g. `gitlab.example.internal`). Rejects schemes, ports, userinfo, paths, queries, fragments, IP literals, loopback, and metadata hosts.
- **Argv execution**:
  ```ts
  spawnSync('glab', ['api', '--hostname', canonicalHost, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GITLAB_HOST: canonicalHost, NO_COLOR: '1' },
  });
  ```
- **Flag smuggling guard**: Reject caller-supplied `--hostname`, `--host`, or `--hostname=`/`--host=` tokens in `args` so a second flag cannot override `canonicalHost`.
- **Project path encoding**: URL-encode the validated full path exactly once (`encodeURIComponent('acme-corp/platform/billing-api')` → `acme-corp%2Fplatform%2Fbilling-api`). Never accept pre-encoded `%2F` input. Verify the returned project object's `path_with_namespace` matches case-insensitively and its `web_url` origin equals `https://<canonicalHost>/<fullPath>` (same identity binding pattern as RFC #15).
- **Pagination completeness**: Prefer explicit bounded page loops (`per_page=100&page=N`) inspecting response headers via `glab api -i` (or `--paginate` only if output format is unambiguously parsed and verified against `X-Total` / `X-Next-Page`). Reject empty `X-Next-Page` ambiguity, missing page arrays, duplicate IDs, or exceeding a 100-page ceiling.
- **Credentials**: Rely on `glab auth login --hostname <host>` or operator-scoped `GITLAB_TOKEN` / `GLAB_TOKEN` in env. Never pass tokens via argv, policy, snapshots, or logs.

### 4.2 Gitea adapter (`tea api` vs strict HTTPS transport)

Two transport options exist for Gitea:

| Option | Pros | Cons / risks |
| --- | --- | --- |
| **A. `tea api` argv wrapper** | Zero credential handling in ReviewLatch; mirrors `gh`/`glab` CLI pattern; argv-only `spawnSync` | `tea` CLI installation, `--login` profile-to-host mapping, and `tea api` subcommand availability vary significantly across `tea` versions; harder to pin exact host without verifying login config |
| **B. Isolated `node:https` adapter** (outside pure core) | Exact host pinning, no redirect following (`redirect: 'error'` / non-2xx rejection), explicit `X-Total-Count` header reads for pagination completeness, zero dependency on `tea` CLI versions | ReviewLatch reads `GITEA_TOKEN` from env (never argv/logs) and maintains a small HTTP wrapper inside `src/adapters/gitea.ts` |

**Recommendation**: Prototype **Option A (`tea api`)** first if the target environment already standardizes on a `tea` version supporting non-interactive `tea api` with explicit login-to-host verification; otherwise adopt **Option B** strictly inside `src/adapters/gitea.ts` (never reachable from `src/index.ts`) with `https:` only, `rejectUnauthorized: true`, zero redirect following, 60s timeout, and a 32 MiB response cap. Both options reuse `normalizeAllowedHost()` and verify every response `html_url` matches `https://<canonicalHost>/<owner>/<repo>`.

## 5. Evidence Mapping and Fail-Closed Rules

### 5.1 GitLab Merge Request → `Snapshot`

| Snapshot field | GitLab API source | Fail-closed rule |
| --- | --- | --- |
| `repository` | `project.path_with_namespace` + `project.web_url` | Must match expected path (ASCII case-insensitive) and `https://<canonicalHost>` origin |
| `number` | MR `iid` (`GET /projects/:id/merge_requests/:iid`) | Positive safe integer matching requested `iid` |
| `author` | `mr.author.username` | Non-blank, no invisible chars, ASCII check for self-approval exclusion |
| `state` | `mr.state` (`opened` / `closed` / `merged` / `locked`) | `opened`→`'OPEN'`, `closed`→`'CLOSED'`, `merged`→`'MERGED'`; `'locked'` or unknown → fail closed |
| `draft` | `mr.draft` (fallback: `mr.work_in_progress` only if literal boolean) | Must be literal `boolean`; missing → fail closed |
| `head` / `base` | `mr.sha` + `mr.diff_refs.head_sha` / `mr.diff_refs.base_sha` | All must be valid 40-char hex; if `mr.sha !== mr.diff_refs.head_sha`, fail closed (`changed` / incomplete diff). Never accept `0000...0000` as `head` |
| `headBranch` / `baseBranch` | `mr.source_branch` / `mr.target_branch` | Non-blank strings |
| `isCrossRepo` (internal) | `mr.source_project_id !== mr.target_project_id` | If either ID is missing or invalid integer → fail closed |
| `mergeable` | `mr.has_conflicts` & `mr.detailed_merge_status` | `has_conflicts === false` and `detailed_merge_status === 'mergeable'` → `'MERGEABLE'`; `'conflict'` → `'CONFLICTING'`; all others (`'checking'`, `'unchecked'`, `'preparing'`, missing) → `'UNKNOWN'` (blocks) |
| `mergeState` | `mr.detailed_merge_status` (older GitLab fallback: `mr.merge_status` only fails closed unless `'can_be_merged'` is backed by complete checks/threads/approvals) | `'mergeable'` → `'CLEAN'`; `'ci_must_pass'`, `'ci_still_running'`, `'discussions_not_resolved'`, `'not_approved'`, `'blocked_status'`, `'draft_status'`, `'need_rebase'`, `'broken_status'`, missing → literal upper-case / `'UNKNOWN'` (blocks) |
| `lastBaseChange` | MR system notes / resource target-branch events | Scan all paginated notes/events for target-branch changes; if pagination is incomplete or timestamps are invalid → fail closed. If GitLab version omits structured events and system-note parsing is ambiguous → fail closed (do **not** assume `null`) |
| `reviews` | `/approvals`, `/discussions`, MR `reviewers[].state` | **Critical provenance trap**: Standard GitLab `/approvals` returns `approved_by[].user` *without* a per-approval commit SHA (`commit_id`) on many versions/tiers. Unless the instance exposes a commit-bound approval SHA or a trusted `**Reviewed commit:**` marker / `agy-review-state:v1` receipt tied to `head`, fail closed (`reviewMissing` or `unsupportedCapability`) rather than assuming an older approval covers a force-pushed `head`! Map `reviewers[].state === 'requested_changes'` (when present) to `CHANGES_REQUESTED`. |
| `threads` | `GET /projects/:id/merge_requests/:iid/discussions` | Include every discussion with `notes.some(n => n.resolvable === true)` (ignore non-resolvable system notes). `resolved` requires literal `resolved === true` on all resolvable notes. Any missing `resolvable`/`resolved` boolean or incomplete pagination fails closed. |
| `checks` | `GET /projects/:id/repository/commits/:sha/statuses` + pipeline jobs (`head_pipeline`) | Map `success`→`'SUCCESS'`, `pending`/`running`/`created`/`preparing`/`waiting_for_resource`/`scheduled`→`'PENDING'`, `failed`/`canceled`/`skipped`/`manual`/unknown→literal upper-case (blocks). Set `appId: null` (unpinned in Schema v1). Check `head_pipeline.sha === head` when present; fail closed on mismatch. |
| `dependents` | `GET /projects/:id/merge_requests?state=opened&target_branch=<source_branch>` | Skip when `source_project_id !== target_project_id`; filter out `iid === number`; verify each returned MR's `target_branch === source_branch`. |

### 5.2 Gitea Pull Request → `Snapshot`

| Snapshot field | Gitea REST v1 source | Fail-closed rule |
| --- | --- | --- |
| `repository` | `repo.full_name` + `repo.html_url` | Strict 2-segment `owner/repo` matching `https://<canonicalHost>/<owner>/<repo>` |
| `number` | PR `number` (index) | Positive safe integer matching requested `number` |
| `author` | `pr.user.login` | Non-blank, no invisible chars |
| `state` | `pr.state` + `pr.merged` | `merged === true`→`'MERGED'`, `state === 'closed'`→`'CLOSED'`, `state === 'open'`→`'OPEN'`; otherwise fail closed |
| `draft` | `pr.draft` (if present) or `WIP:` title prefix (`/^WIP:/i`) | Missing `pr.draft` on older Gitea → fail closed unless version probe confirms `WIP:` semantics; if `pr.draft === true` or title starts with `WIP:`, treat as draft (`true`) |
| `head` / `base` | `pr.head.sha` / `pr.base.sha` | Strict 40-char hex; reject empty/zero `head` |
| `isCrossRepo` (internal) | `pr.head.repo_id !== pr.base.repo_id` (or `null` head repo = deleted fork) | If `head.repo_id` is null/missing, treat conservatively as cross-repo (`true`) and skip dependent query; verify `base.repo_id` matches repo |
| `mergeable` | `pr.mergeable` (boolean) | `true`→`'MERGEABLE'`, `false`→`'CONFLICTING'`, non-boolean/missing→`'UNKNOWN'` |
| `mergeState` | *No native GitHub `mergeStateStatus` equivalent* | **Do not fabricate `'CLEAN'` from `pr.mergeable === true` alone.** Synthesize `'CLEAN'` *only* after branch-protection/status checks are verified cleanly, OR explicitly require a dedicated adapter policy opt-in; default prototype maps missing `mergeState` to `'UNKNOWN'` (fail closed for `merge`, still usable for `gate --purpose review`!). |
| `lastBaseChange` | Issue timeline/events (`change_target_branch`) | Scan complete paginated timeline; if endpoint is missing or pagination header `X-Total-Count` mismatches → fail closed |
| `reviews` | `GET /repos/:owner/:repo/pulls/:index/reviews` | Map `APPROVED`→`'APPROVED'`, `REQUEST_CHANGES`→`'CHANGES_REQUESTED'`, `COMMENT`→`'COMMENTED'`, `DISMISSED`→`'DISMISSED'`, skip `PENDING`. Verify `commit_id` (strict `null` → `UNKNOWN_COMMIT_SHA`, matching #23); treat `stale === true` as non-qualifying on current head (never drop `REQUEST_CHANGES`!). |
| `threads` | Review comments / conversation resolution | Gitea's thread-resolution API varies by server version. If the target instance does not expose resolvable conversation state completely, emit `OperationError('unsupportedCapability')` for `merge` / `threads` rather than substituting `threads: []`. |
| `checks` | `GET /repos/:owner/:repo/commits/:sha/statuses` (and combined status check) | Map `success`→`'SUCCESS'`, `pending`→`'PENDING'`, `error`/`failure`/`warning`/unknown→fail closed (`appId: null` unpinned). Verify `X-Total-Count` pagination completeness. |
| `dependents` | `GET /repos/:owner/:repo/pulls?state=open` filtered by `base.ref === head.ref` | Skip when cross-repo; paginate completely using `X-Total-Count`. |

### 5.3 Historical audit (`audit-history`) scope

- **GitLab**: Paginate `GET /projects/:id/merge_requests?state=merged&order_by=updated_at&sort=desc&per_page=100` using the same mathematical early-stop guard (`pageMinUpdatedAt + 60s < kthMergedAt`, capped at 20 pages / 2,000 MRs). Filter notes, discussions (`notes[0].created_at`), approvals/reviews, and commit statuses as of `merged_at`; reject post-merge edits (`updated_at > merged_at`) on bot comments.
- **Gitea**: Same `asOfInstant: mergedAt` discipline. Where a Gitea version lacks historical `created_at` timestamps on required fields (e.g., review dismissal or thread creation), **fail closed** instead of silently laundering post-merge state.

## 6. Head-Locked Merge Write Contract

Every merge defaults to dry-run (`execute: false`). Only literal `execute: true` plus a full 40-char `expectHead` proceeds past the double-snapshot `sameRevision()` check (`src/delivery.ts`).

| Aspect | GitHub / GHES (#15) | GitLab (`glab api`) | Gitea |
| --- | --- | --- | --- |
| Endpoint | `PUT repos/{o}/{r}/pulls/{n}/merge` | `PUT projects/{encoded}/merge_requests/{iid}/merge` | `POST repos/{o}/{r}/pulls/{index}/merge` |
| Head-lock field | `sha=<fresh.head>` | `sha=<fresh.head>` | `head_commit_id=<fresh.head>` |
| Method mapping | `merge_method` (`merge` / `squash` / `rebase`) | `squash=true` for `squash`; reject `rebase` unless fast-forward/rebase config explicitly supported (never silently turn `rebase` into `merge`!) | `do`: `merge` / `squash` / `rebase` |
| Suppress auto-merge | Not set (never calls auto-merge endpoint) | `auto_merge=false` (omit deprecated `merge_when_pipeline_succeeds` on GitLab >= 17.11; fail closed if older server queues it) | `merge_when_checks_succeed: false` |
| Suppress side effects | Does not delete branch | `should_remove_source_branch=false` | `delete_branch_after_merge: false`, `force_merge: false` |
| Missing head-lock support | Server enforces `sha` | Fail closed if server ignores/rejects `sha` (`400`/`409`) | **Hard stop before write**: if target Gitea version does not support `head_commit_id`, refuse `merge --execute` instead of omitting it |
| Post-write confirmation | `result.merged === true`, valid `result.sha`, `readRevision` shows `state === 'MERGED'`, matching `head`/`base`/branches/`mergeCommit` | `result.state === 'merged'`, valid `result.merge_commit_sha`, `readRevision` shows `state === 'MERGED'`, matching `head`/`base`/branches/`merge_commit_sha` | HTTP `200` (body may be empty on Gitea), so confirmation **must** rely on `readRevision` showing `state === 'MERGED'` and matching `head`/`base`/branches/`mergeCommit` |
| Timeout / HTTP 409 / unexpected body | `OperationError('publicationUnknown')`, **never retry** | `OperationError('publicationUnknown')` (note: even HTTP `409` after send is never auto-retried; inspect MR first) | `OperationError('publicationUnknown')`, **never retry** |

> **Known race window (same as `docs/security.md`)**: Both GitLab's `sha` and Gitea's `head_commit_id` atomically compare the source/head commit SHA, *not* the full set of review discussions, approvals, or target branch SHA. Server-side branch protection rules (protected branches, required approvals, pipeline-must-succeed, resolved discussions) remain the authoritative enforcement layer.

### Review-post and thread mutation notes

Follow-on adapter milestones can implement `postReviewRound` and `mutateReviewThreads` using GitLab `/discussions` (with `position` object for line-level or MR note fallback on 422, preserving `assertNoCodexMention` / `assertNoGeminiCommand` and dry-run default) and Gitea `/pulls/:index/reviews` — keeping resolve-before-reply order identical to `src/threads-write.ts`.

## 7. Fail-Closed Summary Matrix

| Condition | Result |
| --- | --- |
| Unrecognized / empty / missing `discussions`, `approvals`, `statuses`, `events`, or pagination cursor | `OperationError` (never `[]`) |
| GitLab approval lacks commit SHA binding (and no qualifying commit-pinned marker/receipt) | `reviewMissing` or `unsupportedCapability` |
| Gitea instance lacks complete thread resolution or `head_commit_id` support | `unsupportedCapability` (blocks `merge --execute`) |
| Cross-host `web_url` / `html_url` or mismatched `path_with_namespace` / `full_name` | `OperationError('hostMismatch')` |
| Unknown `merge_status` / `detailed_merge_status` / check state / review state | Fails closed (`UNKNOWN` / `FAILURE` / `OperationError`) |
| Non-`boolean` `draft` or non-literal `execute: "true"` | `InputError` / `OperationError` |
| Revision drift between initial and fresh snapshots (`head`, `base`, branches, `lastBaseChange`, `state`, `draft`, `isCrossRepo`) | `OperationError('changed')` before write |
| Write timeout, network error, or post-write confirmation mismatch | `OperationError('publicationUnknown')`, zero retries |

## 8. Synthetic Mock Test Plan

All tests run offline via `bun run test` with fictitious hosts (`gitlab.example.internal`, `gitea.example.internal`), fictitious repos (`acme-corp/platform/billing-api`, `acme-corp/edge-proxy`), and synthetic SHAs.

| Area | Synthetic test cases | Expected result |
| --- | --- | --- |
| **Pure-core boundary** (`tests/unit/history-and-contracts.test.ts`) | Verify `src/index.ts` and `pureFiles` never import `src/adapters/*`, `node:child_process`, `node:https`, `fetch`, or `spawnSync` | Contract test passes unchanged |
| **Host & argv safety** | Re-run RFC #15 invalid-host matrix for GitLab/Gitea; reject smuggled `--hostname` / `--host` in `glab` args; verify `GITLAB_HOST` pinned; verify Gitea Option B rejects `http://`, redirects (`301`/`302`), and bad TLS config | `InputError('host')` / `OperationError('hostMismatch')` |
| **GitLab subgroup path** | Valid 2- and 4-segment paths (`acme-corp/app`, `acme-corp/platform/billing/api`); invalid `..`, `.`, `%2F`, trailing `/`, `.git`, leading `-`; verify single URL encoding (`%2F`) and `path_with_namespace` + `web_url` match | Invalid paths throw `InputError`; mismatched response throws `hostMismatch` |
| **GitLab reads & fail-closed** | `detailed_merge_status` values (`mergeable`, `checking`, `discussions_not_resolved`, `draft_status`, missing); `mr.sha !== diff_refs.head_sha`; missing `approvals` commit SHA; `requested_changes` blocks even with approval; `discussions` with `resolvable: true, resolved: false` and missing `X-Next-Page` cursor; `head_pipeline.sha !== head`; fork MR (`source_project_id !== target_project_id`) skips dependents | Only complete, pinned evidence yields `ready: true`; all gaps fail closed |
| **GitLab merge write** | Dry-run executes zero `PUT`; literal `execute: true` without `expectHead` throws `expectedHead`; revision drift between snapshot 1 & 2 throws `changed`; verifies argv includes `sha=<fresh.head>`, `auto_merge=false`, `should_remove_source_branch=false`; HTTP `409` or timeout or missing `merge_commit_sha` throws `publicationUnknown` with **1 write call total** (no retry); `mergeMethod: 'rebase'` rejected if unsupported | Single head-locked write, zero auto-merge, zero retries |
| **Gitea reads & fail-closed** | `mergeable: false` / missing; missing `mergeState` defaults to `'UNKNOWN'` (blocks `merge`, passes `gate --purpose review` when reviews/threads are clean); `WIP:` title or `draft: true` blocks; `REQUEST_CHANGES` + `APPROVED` tie-breaking; `commit_id: null` → `UNKNOWN_COMMIT_SHA`; `stale: true` excluded from qualifying approvals; missing thread-resolution capability throws `unsupportedCapability`; `X-Total-Count` shortfall fails closed | Strict fail-closed parity with GitHub evaluator |
| **Gitea merge write** | Verifies `head_commit_id`, `merge_when_checks_succeed: false`, `delete_branch_after_merge: false`, `force_merge: false`; unsupported `head_commit_id` refuses write *before* issuing `POST`; confirmation `readRevision` mismatch throws `publicationUnknown` with zero retries | Never merges without atomic head lock |
| **CLI & i18n** | New `--platform github\|gitlab\|gitea` (or explicit command/policy field) validated; `en`/`zh`/`id` error strings and JSON Schema v1 error codes verified; `safeTerminal` strips control chars | Deterministic exit codes `0` / `1` / `2` |

## 9. Phased Rollout

1. **Phase 1 (Shared boundary)**: Extract `ForgeAdapter` interface in `src/adapters/contract.ts`, add `gitlabProjectPath()`, and introduce platform-neutral `OperationError` codes + `en`/`zh`/`id` strings alongside RFC #15's `normalizeAllowedHost()`.
2. **Phase 2 (GitLab read-only)**: Implement `src/adapters/gitlab.ts` read-only `status` / `threads` / `gate` / `audit-history` with synthetic mocks and document unpinned `appId: null` and approval-SHA caveats.
3. **Phase 3 (GitLab head-locked merge)**: Add `mergeHeadLocked` behind explicit opt-in after independent security review per `AGENTS.md`.
4. **Phase 4 (Gitea read-only & version-gated merge)**: Implement `src/adapters/gitea.ts`, gating `merge --execute` on verified `head_commit_id` support and thread-resolution completeness.

## 10. References

- `src/index.ts`, `src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/history.ts`, `src/delivery.ts`, `src/i18n.ts`
- [RFC: GitHub Enterprise Server (`--host`) Adapter](rfc-ghes-host.md) (#15)
- [Security model and limitations](security.md)
- [Composable library API](library.md)
- `tests/unit/history-and-contracts.test.ts`
