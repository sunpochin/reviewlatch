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
   - Schema v1 models check provenance as `Check.appId: number | null`. That works for `github.com` (and instance-specific integer App IDs on GHES per [#15](rfc-ghes-host.md)), but cannot bind instance hosts (`appId: 42` on `ghes.corp.example` vs. `github.com`) or represent GitLab native pipeline jobs vs. external commit statuses or Gitea commit statuses ([#22](rfc-gitlab-gitea-adapter.md)) without fabricating fake integers or collapsing distinct trust classes into `null`.

**Design positioning**: The GitHub App specified here is an **optional server-side companion** to the local CLI. It does **not** replace GitHub Rulesets (branch protection) or GitHub Merge Queue—it publishes an `appId`-pinned GitHub Check Run evaluated by ReviewLatch's existing zero-I/O pure core so Rulesets and Merge Queue can enforce ReviewLatch's composite policy natively.

## 2. Minimal Signed GitHub App Check Run Architecture

```mermaid
flowchart LR
  GH["GitHub / GHES Webhooks\n(pull_request, review, thread,\ncheck_run, status, merge_group)"]
  V["Webhook Verifier\n(HMAC-SHA256 + Two-State Lease\n+ Fenced Single-Flight)"]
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
| **Base branch moves before merge (semantic drift)** | Partially closed: stops if base moved between snapshot 1 & 2, not after final read | Partially closed if strict up-to-date branch rule is enabled | **Closed**: evaluates Check Run against speculative merged tree (`merge_group.head_sha`) before advancing base | Evaluates `merge_group.checks_requested` fresh against the speculative SHA + PR policy evidence |
| **New `CHANGES_REQUESTED`, review dismissal, or bot inline finding right before merge** | **Open**: race window between final read and `PUT /merge` (`docs/security.md`) | Native rules close native GitHub approval/thread rules atomically; **eventual** for custom ReviewLatch bot/marker rules | Reduces contention via serialized queue, and `merge_group` forces a fresh evaluation, but custom ReviewLatch Check Run still updates **asynchronously** | **Asynchronous / eventual**: webhook delivery + API re-fetch typically lags by hundreds of milliseconds to seconds (or longer during GitHub webhook delays) |
| **Unresolved review thread opened right before merge** | **Open** after final read | **Closed** when native "Require conversation resolution" rule is enabled in Rulesets | **Closed** when paired with Ruleset conversation rule | Re-evaluates on `pull_request_review_thread` (`unresolved` / `resolved`); still **eventual** if native rule is off |
| **Actor bypasses CLI locally** | **Open** (cooperating-caller tool) | **Closed** for non-exempt actors (admins with bypass permissions remain outside boundary) | **Closed** for non-exempt actors | Evaluates every PR regardless of whether the author ran the local CLI |

**Takeaway**: Defense-in-depth requires combining **GitHub Rulesets** (native conversation resolution + required `appId`-pinned Check Run), **Merge Queue** (where base-drift atomicity and fresh pre-merge evaluation matter), and the **ReviewLatch App** (composite policy evaluation). The App closes the unpinned-status gap and automates re-evaluation across all PRs, while honestly leaving webhook-delivery latency as an asynchronous window for non-native ReviewLatch signals.

## 4. Webhook Security, Replay Protection & Fail-Closed Outage Rules

1. **HMAC-SHA256 signature verification**:
   - Compute `HMAC-SHA256(webhookSecret, rawBodyBytes)` over the exact raw request bytes *before* JSON parsing.
   - Reject any request lacking a valid `X-Hub-Signature-256` (`sha256=` prefix followed by 64 lowercase hex characters); ignore legacy `X-Hub-Signature` (SHA-1) entirely.
   - Compare digests with constant-time equality (`timingSafeEqual` after equal-length verification). Return HTTP `401`/`403` on failure before touching any store or GitHub API.
2. **Two-state lease replay deduplication (`X-GitHub-Delivery`)**:
   - Require a valid `X-GitHub-Delivery` UUID header on every webhook.
   - Do **not** mark a delivery as permanently processed before mutating the Check Run—otherwise a worker crash after `SET NX` on a `CHANGES_REQUESTED` or new-thread event drops GitHub redeliveries and leaves a stale `completed/success` Check Run intact (fail-open).
   - Instead, use a **two-state lease**:
     1. Atomically claim `(deliveryId)` in state `processing` with a short lease TTL (e.g., 60s), or take over an expired `processing` lease via atomic CAS.
     2. If the delivery is already in state `processed` (minimum 24-hour retention), return an idempotent `202 Accepted` no-op. If another worker holds an active `processing` lease, return `503 Service Unavailable` (retryable) rather than dropping the event as acknowledged.
     3. Transition the target Check Run on GitHub to `status: 'in_progress'` (invalidating any prior `completed/success` on that `head_sha`) **before** marking `(deliveryId)` as `processed` and acknowledging `200`/`202`.
   - Never trust webhook payload bodies (reviews, check conclusions, mergeability) as authoritative gate evidence: treat the webhook strictly as a **dirty notification** identifying `(installationId, repository, prNumber, headSha)` and always fetch fresh authoritative state via authenticated API reads.
3. **Fenced single-flight serialization & monotonic guards**:
   - Webhooks arrive out of order under retries and concurrent pushes, and an unfenced generation check *before* an HTTP call can still race if two workers pass the check concurrently.
   - Serialize evaluations per `(repository, prNumber)` (and when publishing a single static Ruleset-required Check Run such as `reviewlatch/gate` bound to `head_sha`, key the lease/evaluation on `(repository, headSha)` and evaluate all open PRs referencing that `headSha`, failing closed if any is blocked, per `docs/security.md`) under a **fenced single-flight lease** whose TTL exceeds the bounded API timeout, and hold the lease across the entire `in_progress` -> snapshot read -> `evaluate()` -> `completed` write sequence (re-checking fencing ownership before issuing the completion write, and if a newer event arrived while the write was in flight, immediately scheduling a follow-up `in_progress` transition so no stale `success` survives).
   - Honest boundary: GitHub's Check Run REST API does not accept an application fencing token, so serialization depends on the App's own single-flight lease store and post-write dirty-flag re-checks.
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
- **Egress host pinning & runtime SSRF defense (two-layer boundary)**:
  - **Layer 1 (Pure zero-I/O syntax & allowlist in `src/adapters/contract.ts`)**: `normalizeAllowedHost(host, allowedHosts)` enforces explicit hostname allowlisting (defaulting strictly to `github.com`, where `allowedHosts` MUST originate strictly from operator configuration or the repository's default branch—never from untrusted PR content) plus syntactic rejection of wildcards, URL components, IP literals/obfuscations, punycode, cloud/cluster/internal reserved names (`.internal`, `instance-data.ec2.internal`, `.compute.internal`, `.svc`, `.cluster.local`, `.local`, `.localhost`, `.arpa`, `metadata.goog`), and wildcard-DNS IP reflector domains (`.nip.io`, `.sslip.io`, `.xip.io`, `.lvh.me`, `.localtest.me` including bare apexes, and 4-octet embedded IPv4 quads including zero-padded octal/hex octets).
  - **Layer 2 (Mandatory Phase 3 runtime network defense)**: A zero-I/O hostname validator **cannot** prevent DNS rebinding or private-IP DNS records on an allowlisted enterprise domain. Phase 3 HTTP/webhook adapters MUST resolve DNS at connect time, reject private/reserved destination IPs (`127.0.0.0/8`, `::1`, `::/128`, RFC 1918 `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, CGNAT `100.64.0.0/10`, link-local & cloud IMDS `169.254.0.0/16`, `fe80::/10`, IPv6 ULA `fc00::/7`, IPv4-mapped IPv6 `::ffff:0:0/96`, multicast `224.0.0.0/4` / `ff00::/8`, NAT64 `64:ff9b::/96`, and `0.0.0.0/8`), **pin the verified IP on the outbound socket** with TLS SNI bound to the allowlisted hostname, and disable HTTP redirects (`redirect: 'error'`).
- **Interface capability separation (`ForgeReader` vs `ForgeAdapter`)**: Server-side Gate-Only workers MUST depend strictly on the read-only `ForgeReader` interface (`readRevision`, `collectSnapshot`), never `ForgeAdapter` (which adds CLI-only `mergeHeadLocked`).
- **Active open-PR reconciliation & Merge Queue re-verification**: Do **not** limit periodic reconciliation to `in_progress` Check Runs only—otherwise a missed webhook or worker crash before flipping `success` -> `in_progress` would never be healed. The bounded sweep MUST also re-verify active open PRs whose latest Check Run is `completed/success` (prioritizing recently updated PRs and stale evaluation timestamps), and `merge_group.checks_requested` MUST always run a fresh authoritative evaluation rather than reusing an earlier PR Check Run.

## 6. Schema v2 `CheckIssuer` Migration Path & Multi-Forge Contract

Phase 1 introduces `src/adapters/contract.ts` as a **zero-I/O pure TypeScript module** (explicitly excluded from `src/index.ts` and `src/cli.ts`, and untouched by existing `src/` files until independent trust-boundary review completes).

### 6.1 Discriminated Union (`CheckIssuer`)

Instead of faking integer `appId` values for GitLab or Gitea—or letting `appId: 42` on `ghes.corp.example` collide with `appId: 42` on `github.com`—Schema v2 replaces `appId: number | null` with an explicit discriminated union bound to both `ForgeKind` and canonical instance `host`:

| `kind` | `forge` | Instance & Identity Fields | Semantics & Anti-Spoofing Rule |
| --- | --- | --- | --- |
| `github-app` | `'github'` | `host` (allowlisted), `appId: number` (positive safe int), optional `slug` | Pinned GitHub/GHES App Check Run. Rejects `0`, negative, float, unsafe int, cross-forge `forge !== 'github'`, or cross-host mismatches (`ghes.corp.example` vs. `github.com`). |
| `github-classic` | `'github'` | `host` (allowlisted), `creatorLogin: string \| null` | Classic GitHub commit status. `null` represents an unpinned classic status and **never** wildcard-matches a pinned `creatorLogin` or a `github-app`. |
| `gitlab-job` | `'gitlab'` | `host` (allowlisted), `projectPath` (`>= 2` segments), optional `stage` | Native GitLab CI pipeline job bound to the validated host and project path (`validateRepositoryPath('gitlab', ...)`). Distinct from external statuses. |
| `gitlab-external` | `'gitlab'` | `host` (allowlisted), `issuerId: string` | External GitLab commit status (`/statuses/:sha`). Cannot impersonate `gitlab-job` or `github-app`. |
| `gitea-status` | `'gitea'` | `host` (explicit allowlist required), `creatorLogin: string \| null` | Gitea commit status. Requires explicit `allowedHosts` (no default SaaS host) and `null` never wildcard-matches a pinned `creatorLogin` or other forge kinds. |

### 6.2 Closing Schema v1's `appId: null` Wildcard (Snapshot vs. Policy Semantics)

In Schema v1 (`src/gate.ts`), `Snapshot.checks[].appId === null` on GitHub means an unpinned classic commit status, whereas `Policy.requiredChecks[].appId === null` acts as a **wildcard** matching *any* `check.appId` (both GitHub App check runs and classic statuses). Schema v2 separates those two roles explicitly:

- **`checkIssuerMatchesPolicy(actual, expected, allowedHosts?)`** enforces exact pinning across `(kind, forge, host, ...identity)` and throws `InputError` (fail-closed) on any malformed issuer or allowlist input:
  - Both `actual` and `expected` are re-validated fail-closed via `validateCheckIssuer()`.
  - `actual.kind`, `actual.forge`, and `actual.host` must equal `expected`'s values (`appId: 42` on `ghes.corp.example` NEVER matches `appId: 42` on `github.com`).
  - For `github-classic` and `gitea-status`, `creatorLogin: null` matches **only** literal `null`—never a non-null `creatorLogin` and never a `github-app`.
  - For `github-app` (optional `slug`) and `gitlab-job` (optional `stage`), omitting the optional qualifier pins the primary identity (`host` + `appId` / `projectPath`); providing the qualifier requires an exact match on `actual`.
- **Snapshot vs. Policy legacy bridge helpers**:
  - `snapshotIssuerFromLegacyAppId()` converts a v1 **snapshot** check record: GitHub positive int -> `github-app`, GitHub `null` -> `github-classic(creatorLogin: null)`, Gitea `null` -> `gitea-status(creatorLogin: null)`; rejects numeric `appId` on GitLab/Gitea and ambiguous `null` on GitLab.
  - `policyIssuerFromLegacyAppId()` converts a v1 **policy** rule: GitHub positive int -> `github-app`, and **fails closed on `appId === null`** on every forge. A v1 wildcard policy (`appId: null`) is **never** silently narrowed to `github-classic`-only (which would break repos expecting GitHub Actions under v1) and **never** silently promoted to an implicit v2 wildcard; migrating such a policy requires an explicit Schema v2 `issuer` declaration.

### 6.3 Backward-Compatible Migration Path (Schema v1 -> Schema v2)

| Phase | Scope | Compatibility & Safety Guarantee |
| --- | --- | --- |
| **Phase 1 (this RFC + contract PR)** | Add `docs/rfc-github-app-server-gate.md`, zero-I/O `src/adapters/contract.ts`, and `tests/unit/forge-contract.test.ts` | Zero runtime changes to `src/index.ts`, `src/cli.ts`, `src/gate.ts`, or Schema v1 files; safe for independent review |
| **Phase 2 (Schema v2 policy & snapshot dual-read)** | Extend `src/policy.ts` / `src/model.ts` to accept `schemaVersion: 1` (preserving existing v1 evaluator semantics) alongside `schemaVersion: 2` (`issuer`) | Uses `snapshotIssuerFromLegacyAppId()` for v1 snapshots and `policyIssuerFromLegacyAppId()` for strict v2 migration, rejecting implicit v2 wildcards and cross-forge integer IDs |
| **Phase 3 (Forge adapters & App companion)** | Wire GHES (`#15`), GitLab/Gitea (`#22`), and optional GitHub App Check Run worker behind independent security review | Keeps `src/index.ts` strictly zero-I/O; adds connect-time resolved-IP SSRF checks & socket IP pinning in I/O adapters; server-side App stays optional and separate from CLI binaries |

## 7. Honest Verification Status & Remaining Boundaries

- **Verified in Phase 1**: Pure TypeScript contract types, `normalizeAllowedHost()`, `validateRepositoryPath()`, `validateCheckIssuer()`, `checkIssuerMatchesPolicy()`, `snapshotIssuerFromLegacyAppId()`, `policyIssuerFromLegacyAppId()`, zero-I/O static import checks, and Node.js strip-types compatibility via synthetic offline unit tests (`tests/unit/forge-contract.test.ts`).
- **Not verified in Phase 1**: No live GitHub App, webhook receiver, KMS integration, DNS/socket connect-time IP pinning, GHES server, GitLab instance, or Gitea server was deployed or contacted.
- **Unclosable boundaries**: Repository administrators granted Ruleset bypass privileges, compromised default-branch `reviewlatch.json` maintainers, compromised trusted reviewers, DNS/network behavior outside Phase 3 runtime connect-time IP pinning, and asynchronous webhook delivery lag remain outside Phase 1's enforcement boundary and must be governed by GitHub organization controls and Phase 3 runtime hardening.

## 8. References

- [Security model and limitations](security.md)
- [RFC: GitHub Enterprise Server (`--host`) Adapter Design](rfc-ghes-host.md) (#15)
- [RFC: GitLab (`glab`) and Gitea Adapter Design](rfc-gitlab-gitea-adapter.md) (#22)
- [Empirical OSS Audit Report (150 Repositories, 2,980 PRs)](empirical-150-audit.md)
- `src/adapters/contract.ts`
- `tests/unit/forge-contract.test.ts`
