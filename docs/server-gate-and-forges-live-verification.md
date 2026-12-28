<!-- 檔案用途：記錄 Server-Gate、本機 Gitea Docker 與公開唯讀 GitHub / GitLab API 的實測驗證結果與誠實邊界；所在層：驗證報告；主要關聯：src/adapters/gitea.ts、src/adapters/gitlab.ts、src/adapters/ghes.ts、src/server/app.ts。 -->
# Server-Gate & Multi-Forge Live Verification

All ephemeral Docker containers and temporary scripts were removed immediately after verification; no live credentials or private project data are persisted in this repository.

## 1. Live Ephemeral Gitea `1.22.6` Docker End-to-End Test

- **Target**: Ephemeral `gitea/gitea:1.22-rootless` (`version: 1.22.6`) on `127.0.0.1` with SQLite backend and test users `alice-rev` (maintainer/reviewer) and `bob-author` (PR author).
- **Real API quirk caught & fixed**: Probing live Gitea `1.22.6` revealed that `GET /api/v1/repos/{owner}/{repo}/pulls/{index}/comments` returns HTTP `404` on Gitea; inline review comments reside under `GET /api/v1/repos/{owner}/{repo}/pulls/{index}/reviews/{reviewId}/comments` when `comments_count > 0`. `src/adapters/gitea.ts` validates integer `id` and `comments_count` (`ForgeContractError` on malformed fields), queries per-review comment endpoints when `comments_count > 0`, and defaults inline comments lacking a boolean `resolved` field to `resolved: false` (fail-closed).
- **Verified flow (`GiteaForgeAdapter`)**:
  1. `readRevision()` returned `OPEN`, `mergeable: 'MERGEABLE'`, and honest `mergeState: 'UNKNOWN'`.
  2. `collectSnapshot()` collected commit status `ci/gitea-live: SUCCESS` (`appId: null`) and `alice-rev` `APPROVED` review bound to exact `head` SHA.
  3. `evaluate(snap, policy, { purpose: 'review', releaseAuthorized: false })` returned `ready: true`.
  4. `mergeHeadLocked()` sent `POST /pulls/{index}/merge` with `head_commit_id`, `merge_when_checks_succeed: false`, `delete_branch_after_merge: false`, `force_merge: false`, and `readRevision()` confirmed `state: 'MERGED'` with non-empty `mergeCommit`.
- **Cleanup**: `docker ps --filter "name=rl-gitea-live-test"` confirmed zero remaining containers.

## 2. Live Public Read-Only GitHub & GitLab API Checks

- **GitHub (`GhesForgeReader` via `gh api --hostname github.com`)**: Verified read-only `readRevision()` and `collectSnapshot()` against `sunpochin/reviewlatch` PR `#1` (`state: 'MERGED'`, `baseBranch: 'main'`, `checks: 1`).
- **GitLab (`GitLabForgeReader` via `StrictHttpClient` DNS/IP-pinned HTTPS to `gitlab.com`)**:
  - `readRevision('gitlab-org/gitlab-runner', 4000)` succeeded over live TLS with DNS resolution validated as global public unicast (`state: 'MERGED'`, `baseBranch: 'main'`).
  - Unauthenticated `collectSnapshot()` failed closed (`OperationError`) because `gitlab.com` returns HTTP `401` on `/merge_requests/:iid/discussions` and `/notes` without an authenticated token—confirming missing discussion state never degrades into `threads: []`.

## 3. Automated Suite & Runtime Compatibility

- `bun run test`: unit and integration suites (`tests/unit/forge-contract.test.ts`, `tests/unit/webhook-gate.test.ts`, `tests/integration/server-gate.test.ts`, `tests/integration/forge-adapters.test.ts`) verify GraphQL `reviewThreads` pagination, top-level `/issues/{number}/comments` and `/pulls/{number}/comments` `inlineCommentCount`, `.github/reviewlatch.json` `404` fallback, `ownAppId` self-loop suppression, two-phase lease fencing, `FileOutboxStore` `fsyncSync`, `planWebhookDeliveryRecovery`, and SSRF IPv6 zone-ID / transition-prefix / port `443` / `Host` header hardening.
- `bun run build && bun run smoke:node` and native Node `--experimental-strip-types` execution (`deploy/Dockerfile.server-gate` / `src/server/cli.ts`): passed.
- Zero non-`const` `as` type assertions across all added/modified TypeScript files.
