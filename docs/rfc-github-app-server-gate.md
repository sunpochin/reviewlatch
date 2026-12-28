<!-- 檔案用途：最小權限 GitHub App 伺服器端閘門、TOCTOU 邊界與 Schema v2 簽發者契約設計 RFC（對應 #43）；所在層：設計文件；主要關聯：docs/security.md、docs/rfc-ghes-host.md、docs/rfc-gitlab-gitea-adapter.md、docs/empirical-150-audit.md、src/adapters/contract.ts。 -->
# RFC: GitHub App Server-Side Gate & Multi-Forge `CheckIssuer` Contract

- **Status**: Draft RFC + Phase 1 zero-I/O contract (`src/adapters/contract.ts` is not wired into `src/index.ts` or `src/cli.ts`)
- **Tracking issue**: [#43](https://github.com/sunpochin/reviewlatch/issues/43)
- **Related RFCs**: [GitHub Enterprise Server (`--host`) Adapter](rfc-ghes-host.md) (#15), [GitLab (`glab`) and Gitea Adapter](rfc-gitlab-gitea-adapter.md) (#22)
- **Security & empirical baselines**: [Security model and limitations](security.md), [150-Repo Empirical OSS Audit](empirical-150-audit.md)
- **Trust-boundary review**: Required before merging any server runtime, webhook verifier, credential handler, or live adapter I/O, per `AGENTS.md`.

> All hostnames, repositories, App IDs, installation IDs, delivery IDs, logins, and commit SHAs in this document are fictitious synthetic examples. No live GitHub App server, webhook endpoint, or credential handling ships in Phase 1.

## 1. Problem Statement & Empirical Motivation

[Security model and limitations](security.md) documents two remaining architectural limits of ReviewLatch's local CLI:

1. **Unpinned status checks & CLI TOCTOU boundary**:
   - In the [150-repo / 2,980-PR empirical OSS audit](empirical-150-audit.md), **36.8% of audited merged PRs (1,096 / 2,980 across 67 / 149 repos)** relied on classic unpinned commit statuses (`appId === null`). Any collaborator, workflow, or third-party token with `statuses: write` can forge a matching context name.
   - ReviewLatch's own `gate --publish` currently emits a classic commit status (`reviewlatch/pr-<N>`), which `docs/security.md` explicitly treats as informational rather than a server-enforced, `appId`-pinned gate.
   - Among the **298** audited PRs that merged with unresolved review threads, **126 (42.3%)** already had a fresh formal `APPROVED` review on the exact merged head. Static human-approval rules alone miss composite delivery invariants (unresolved threads, bot freshness, base retargeting, and dependent PRs).
   - GitHub's `PUT /repos/{o}/{r}/pulls/{n}/merge` endpoint atomically compares only the `head` SHA, not reviews, threads, or base movement between the CLI's final read and the merge write.
2. **Multi-forge issuer representation**:
   - Schema v1 models check provenance as `Check.appId: number | null`. That works for `github.com` (and instance-specific integer App IDs on GHES per [#15](rfc-ghes-host.md)), but cannot represent GitLab native pipeline jobs vs. external commit statuses or Gitea commit statuses ([#22](rfc-gitlab-gitea-adapter.md)) without fabricating fake integers or collapsing distinct trust classes into `null`.

**Design positioning**: The GitHub App specified here is an **optional server-side companion** to the local CLI. It does **not** replace GitHub Rulesets (branch protection) or GitHub Merge Queue—it publishes an `appId`-pinned GitHub Check Run evaluated by ReviewLatch's existing zero-I/O pure core so Rulesets and Merge Queue can enforce ReviewLatch's composite policy natively.

## 2. Minimal Signed GitHub App Check Run Architecture

```mermaid
flowchart LR
  GH["GitHub / GHES Webhooks\n(pull_request, review, thread,\ncheck_run, status, merge_group)"]
  V["Webhook Verifier\n(HMAC-SHA256 + Delivery Dedupe\n+ Monotonic Guard)"]
  W["Stateless Gate Worker\n(Scoped Installation Token,\nRead-Only Snapshot Collector)"]
  P["Pure Core (Zero-I/O)\n(model / policy / gate.evaluate)"]
  CR["Signed Check Run Publisher\n(POST/PATCH check-runs,\nappId-pinned)"]
  RS["GitHub Rulesets /\nMerge Queue"]

  GH --> V --> W
  W -->|"default-branch policy +\nfresh PR snapshot"| P
  P -->|"ready / blocked + reasons"| CR
  CR -->|"appId-pinned Check Run\nbound to head_sha"| RS
```

### Why an `appId`-pinned Check Run instead of a classic Commit Status

- **Cryptographic issuer binding on GitHub**: When a repository configures a GitHub Ruleset requiring the `reviewlatch/gate` Check Run pinned to the ReviewLatch App's `integration_id` (`appId`), GitHub rejects any forged classic commit status or Check Run emitted by another GitHub App, workflow `GITHUB_TOKEN`, or PAT with `statuses: write`. This directly closes the unpinned classic-status exposure observed in 36.8% of the 150-repo empirical audit.
- **Exact commit / merge-group binding**: Each Check Run targets a single `head_sha` (either the PR head or a Merge Queue `merge_group.head_sha`). Force-pushing a new commit immediately invalidates the prior Check Run until re-evaluated.
- **Untrusted PR policy isolation**: The App MUST load `reviewlatch.json` strictly from the repository's **default branch** (or an org-pinned policy repository)—never from the PR head branch—so an untrusted PR cannot weaken its own required checks or reviewer logins.
- **Zero-I/O decision reuse**: The worker feeds the freshly collected `Snapshot` and default-branch `Policy` into ReviewLatch's existing pure `evaluate()` engine without duplicating decision logic.

## 3. Explicit TOCTOU Matrix (Closed vs. Asynchronous / Eventual)

No external CLI or GitHub App can insert a synchronous pre-receive transaction hook into `github.com`'s merge endpoint. The table below states honestly what each layer closes and what remains eventual:

| Risk / Race Window | Local CLI (`merge --execute --expect-head`) | GitHub Rulesets (with `appId`-pinned App Check Run) | GitHub Merge Queue (`merge_group`) | ReviewLatch GitHub App (Webhook Re-Evaluation) |
| --- | --- | --- | --- | --- |
| **Forged check name via `statuses: write`** | Closed if `policy.requiredChecks` pins `appId`; CLI's own `gate --publish` remains unpinned | **Closed**: Ruleset pins Check Run to ReviewLatch App's `integration_id` (`appId`) | **Closed**: Merge Queue enforces the same `appId`-pinned Check Run | **Closed**: emits Check Run exclusively under its own App identity |
| **Force-push to PR head before merge** | **Closed**: double snapshot + atomic `sha` compare on `PUT /merge` | **Closed**: Check Run is bound to exact `head_sha` | **Closed**: queue invalidates entry on head change | Marks new `head_sha` `in_progress` immediately on `pull_request.synchronize` |
| **Base branch moves before merge (semantic drift)** | Partially closed: stops if base moved between snapshot 1 & 2, not after final read | Partially closed if strict up-to-date branch rule is enabled | **Closed**: evaluates Check Run against speculative merged tree (`merge_group.head_sha`) before advancing base | Evaluates `merge_group.checks_requested` using the speculative SHA + PR policy evidence |
| **New `CHANGES_REQUESTED`, review dismissal, or bot inline finding right before merge** | **Open**: race window between final read and `PUT /merge` (`docs/security.md`) | Native rules close native GitHub approval/thread rules atomically; **eventual** for custom ReviewLatch bot/marker rules | Reduces contention via serialized queue, but custom ReviewLatch Check Run still updates **asynchronously** | **Asynchronous / eventual**: webhook delivery + API re-fetch typically lags by hundreds of milliseconds to seconds (or longer during GitHub webhook delays) |
| **Unresolved review thread opened right before merge** | **Open** after final read | **Closed** when native "Require conversation resolution" rule is enabled in Rulesets | **Closed** when paired with Ruleset conversation rule | Re-evaluates on `pull_request_review_thread` (`unresolved` / `resolved`); still **eventual** if native rule is off |
| **Actor bypasses CLI locally** | **Open** (cooperating-caller tool) | **Closed** for non-exempt actors (admins with bypass permissions remain outside boundary) | **Closed** for non-exempt actors | Evaluates every PR regardless of whether the author ran the local CLI |

**Takeaway**: Defense-in-depth requires combining **GitHub Rulesets** (native conversation resolution + required `appId`-pinned Check Run), **Merge Queue** (where base-drift atomicity matters), and the **ReviewLatch App** (composite policy evaluation). The App closes the unpinned-status gap and automates re-evaluation across all PRs, while honestly leaving webhook-delivery latency as an asynchronous window for non-native ReviewLatch signals.

## 4. Webhook Security, Replay Protection & Fail-Closed Outage Rules

1. **HMAC-SHA256 signature verification**:
   - Compute `HMAC-SHA256(webhookSecret, rawBodyBytes)` over the exact raw request bytes *before* JSON parsing.
   - Require `X-Hub-Signature-256` with the `sha256=` prefix and 64 lowercase hex characters; reject missing headers or legacy `X-Hub-Signature` (SHA-1) only.
   - Compare digests with constant-time equality (`timingSafeEqual` after equal-length verification). Return HTTP `401`/`403` on failure before touching any store or GitHub API.
2. **Replay deduplication (`X-GitHub-Delivery`)**:
   - Require a valid `X-GitHub-Delivery` UUID header on every webhook.
   - Atomically insert the delivery ID into a bounded TTL deduplication store (minimum 24-hour retention, atomic `SET NX` / unique constraint). Treat duplicates as idempotent no-ops (`202 Accepted`) without re-running evaluations or mutating Check Runs.
   - Never trust webhook payload bodies (reviews, check conclusions, mergeability) as authoritative gate evidence: treat the webhook strictly as a **dirty notification** identifying `(installationId, repository, prNumber, headSha)` and always fetch fresh authoritative state via authenticated API reads.
3. **Monotonic sequence & out-of-order guards**:
   - Webhooks arrive out of order under retries and concurrent pushes. Maintain a single-flight lock or monotonic generation counter per `(repository, prNumber)`.
   - Record `(generation, headSha)` when evaluation starts and publish Check Run `status: 'in_progress'` first (mirroring `gate --publish`'s `pending`-first rule in `docs/security.md`).
   - Before writing `status: 'completed'`, verify the worker still owns the latest `(generation, headSha)` for that PR. Discard superseded results so a slow older evaluation can never overwrite a newer `in_progress` or `failure` Check Run with a stale `success`.
4. **Fail-closed on API outage, rate limit, or invalid policy**:
   - If GitHub API fails (5xx, timeout, rate limit, truncated pagination, missing required field) during re-evaluation, **never leave a prior `success` Check Run intact** on the active `head_sha`: transition the Check Run to `in_progress` (with bounded retry/backoff and reconciliation sweep) or `completed` / `conclusion: 'failure'` once retries exhaust.
   - Invalid or missing `reviewlatch.json` on the default branch fails closed (`conclusion: 'failure'`, non-secret error code in Check Run summary).
   - **Zero auto-merge & zero bypass**: The App never calls merge endpoints, never enables auto-merge, never resolves threads, never dismisses reviews, and never uses administrative bypass privileges.

## 5. Least-Privilege Permission Matrix & Threat Model

### Default Role: Gate-Only GitHub App (Recommended)

| Permission | Level | Why required / why forbidden |
| --- | --- | --- |
| `Checks` | **Read & write** | Required to create and update ReviewLatch's own `appId`-pinned Check Runs |
| `Pull requests` | **Read-only** | Read PR revision metadata, reviews, review comments, threads, and timeline events |
| `Contents` | **Read-only** | Read `reviewlatch.json` from the repository's default branch only |
| `Commit statuses` | **Read-only** | Read existing commit statuses when evaluating `policy.requiredChecks` |
| `Metadata` | **Read-only** | Mandatory baseline for all GitHub Apps |
| `Administration` | **None (Forbidden)** | Prevents modifying rulesets, branch protection, or exercising admin bypass |
| `Contents: write` | **None (Forbidden)** | Prevents pushing commits, tags, or executing merges under the gate App identity |
| `Pull requests: write` | **None (Forbidden)** | Prevents approving PRs, resolving review threads, or posting arbitrary comments |
| `Actions` / `Workflows` | **None (Forbidden)** | Prevents triggering or mutating CI workflows |

**Optional separate merge-assistant role**: If a deployment later opts into server-assisted merge execution, it MUST be provisioned as a **separate GitHub App** with its own private key, isolated installation scope, explicit opt-in, and independent trust-boundary review—never by adding `contents: write` to the Gate-Only App.

### Operational Threat Model Highlights

- **Private key custody**: Store the App's RSA/EC private key in KMS/HSM; never commit keys or log installation tokens.
- **Scoped installation tokens**: Request single-repository installation tokens (`repositories: [repoName]`) with explicit least-privilege permission subsets on every evaluation.
- **Egress host pinning**: Restrict outbound API hosts via `normalizeAllowedHost(host, allowedHosts)` from `src/adapters/contract.ts` (defaulting strictly to `github.com`, with explicit enterprise allowlist for GHES per [#15](rfc-ghes-host.md), rejecting IP literals, loopback, metadata endpoints, and wildcards).
- **Reconciliation sweep**: Because webhooks can be dropped during incidents, run a bounded read-only reconciliation loop for open PRs whose latest Check Run is stuck in `in_progress`, still failing closed on any read error.

## 6. Schema v2 `CheckIssuer` Migration Path & Multi-Forge Contract

Phase 1 introduces `src/adapters/contract.ts` as a **zero-I/O pure TypeScript module** (explicitly excluded from `src/index.ts` and untouched by existing `src/` files until independent trust-boundary review completes).

### 6.1 Discriminated Union (`CheckIssuer`)

Instead of faking integer `appId` values for GitLab or Gitea, Schema v2 replaces `appId: number | null` with an explicit discriminated union bound to `ForgeKind`:

| `kind` | `forge` | Identity Fields | Semantics & Anti-Spoofing Rule |
| --- | --- | --- | --- |
| `github-app` | `'github'` | `appId: number` (positive safe int), optional `slug` | Pinned GitHub/GHES App Check Run. Rejects `0`, negative, float, unsafe int, or cross-forge `forge !== 'github'`. |
| `github-classic` | `'github'` | `creatorLogin: string \| null` | Classic GitHub commit status. `null` represents an unpinned classic status and **never** wildcard-matches a pinned `creatorLogin` or a `github-app`. |
| `gitlab-job` | `'gitlab'` | `projectPath` (`>= 2` segments), optional `stage` | Native GitLab CI pipeline job bound to the validated project path (`validateRepositoryPath('gitlab', ...)`). Distinct from external statuses. |
| `gitlab-external` | `'gitlab'` | `issuerId: string` | External GitLab commit status (`/statuses/:sha`). Cannot impersonate `gitlab-job` or `github-app`. |
| `gitea-status` | `'gitea'` | `creatorLogin: string \| null` | Gitea commit status. `null` never wildcard-matches a pinned `creatorLogin` or other forge kinds. |

### 6.2 Closing Schema v1's `appId: null` Wildcard

In Schema v1 (`src/gate.ts`), `required.appId === null` matches *any* `check.appId` (acting as a wildcard). In Schema v2, `checkIssuerMatchesPolicy(actual, expected)` enforces **exact issuer pinning**:

- Both `actual` and `expected` are re-validated fail-closed via `validateCheckIssuer()` (rejecting missing/extra own keys, own `__proto__`, invisible/bidi/control characters, and cross-forge mismatches).
- `actual.kind` and `actual.forge` must equal `expected.kind` and `expected.forge`.
- For `github-classic` and `gitea-status`, `creatorLogin: null` matches **only** literal `null`—never a non-null `creatorLogin` and never a `github-app`.
- For `github-app` (optional `slug`) and `gitlab-job` (optional `stage`), omitting the optional qualifier pins the primary identity (`appId` / `projectPath`); providing the qualifier requires an exact match on `actual`.

### 6.3 Backward-Compatible Migration Path (Schema v1 -> Schema v2)

| Phase | Scope | Compatibility & Safety Guarantee |
| --- | --- | --- |
| **Phase 1 (this RFC + contract PR)** | Add `docs/rfc-github-app-server-gate.md`, zero-I/O `src/adapters/contract.ts`, and `tests/unit/forge-contract.test.ts` | Zero runtime changes to `src/index.ts`, `src/cli.ts`, `src/gate.ts`, or Schema v1 files; safe for independent review |
| **Phase 2 (Schema v2 policy & snapshot dual-read)** | Extend `src/policy.ts` / `src/model.ts` to accept `schemaVersion: 1` and `schemaVersion: 2` (`issuer`) | `checkIssuerFromLegacyAppId()` maps GitHub numeric `appId` -> `github-app`, GitHub `null` -> `github-classic(null)`, Gitea `null` -> `gitea-status(null)`, and **rejects** numeric `appId` on GitLab/Gitea and ambiguous `null` on GitLab |
| **Phase 3 (Forge adapters & App companion)** | Wire GHES (`#15`), GitLab/Gitea (`#22`), and optional GitHub App Check Run worker behind independent security review | Keeps `src/index.ts` strictly zero-I/O; server-side App stays optional and separate from CLI binaries |

## 7. Honest Verification Status & Remaining Boundaries

- **Verified in Phase 1**: Pure TypeScript contract types, `normalizeAllowedHost()`, `validateRepositoryPath()`, `validateCheckIssuer()`, `checkIssuerMatchesPolicy()`, `checkIssuerFromLegacyAppId()`, zero-I/O static import checks, and Node.js strip-types compatibility via synthetic offline unit tests (`tests/unit/forge-contract.test.ts`).
- **Not verified in Phase 1**: No live GitHub App, webhook receiver, KMS integration, GHES server, GitLab instance, or Gitea server was deployed or contacted.
- **Unclosable boundaries**: Repository administrators granted Ruleset bypass privileges, compromised default-branch `reviewlatch.json` maintainers, compromised trusted reviewers, and asynchronous webhook delivery lag remain outside ReviewLatch's enforcement boundary and must be governed by GitHub organization controls.

## 8. References

- [Security model and limitations](security.md)
- [RFC: GitHub Enterprise Server (`--host`) Adapter Design](rfc-ghes-host.md) (#15)
- [RFC: GitLab (`glab`) and Gitea Adapter Design](rfc-gitlab-gitea-adapter.md) (#22)
- [Empirical OSS Audit Report (150 Repositories, 2,980 PRs)](empirical-150-audit.md)
- `src/adapters/contract.ts`
- `tests/unit/forge-contract.test.ts`
