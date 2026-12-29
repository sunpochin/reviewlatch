<!-- 檔案用途：GitHub Enterprise Server (--host) adapter 設計 RFC（對應 #15）；所在層：設計文件；主要關聯：src/github.ts、src/review-loop.ts、src/review-post.ts、src/threads-write.ts、src/delivery.ts、src/i18n.ts、docs/security.md。 -->
# RFC: GitHub Enterprise Server (`--host`) Adapter Design

- **Status**: Draft RFC (no production code changes yet)
- **Tracking issue**: [#15](https://github.com/sunpochin/reviewlatch/issues/15)
- **Companion RFC**: [GitLab (`glab`) / Gitea Adapter](rfc-gitlab-gitea-adapter.md) (#22)
- **Trust-boundary review**: Required before merging any implementation PR, per `AGENTS.md` (touches URL/host validation, `gh` invocation, credential routing, and write acknowledgment verification).

> All hostnames, repositories, logins, SHAs, and API payloads in this document are fictitious synthetic examples.

## 1. Current State and Scope

ReviewLatch currently hardcodes `github.com` in three separate runtime paths on `main`:

1. `src/github.ts:76` — `runGh` invokes `spawnSync('gh', ['api', '--hostname', 'github.com', ...args], ...)`.
2. `src/review-loop.ts:311-332` — `validateGithubHttpsUrl` rejects any hostname other than `github.com`. It protects `previousCommentUrl` in `validateReviewPayload` (`src/review-loop.ts:370`) and `comments[i].url` in `parseReviewIssueComments` (`src/review-loop.ts:686`).
3. `src/review-post.ts:85-95` — a duplicated `isValidGitHubHttpsUrl` helper hardcodes `github.com` for summary comment URLs and fallback thread acknowledgment.

Two additional host-binding gaps exist even on `github.com` today and should be closed by the same change:

- `src/review-post.ts:118` and `src/threads-write.ts:223` copy `resp.html_url` directly into the returned result without checking that its origin matches the target host when `resp.id` is present.
- `src/github.ts` verifies `repository.nameWithOwner` via `matchesRepoAscii`, but does not also bind GraphQL `repository.url` (or REST `html_url`) to `https://<host>/<owner>/<repo>`.

**Non-goals for #15**:

- Supporting plain `http://`, custom ports, self-signed TLS bypass flags (`NODE_TLS_REJECT_UNAUTHORIZED=0`), or disabling certificate verification.
- Automatically reading `GH_HOST` from the ambient environment as an implicit target host.
- Enabling `ja`, `ko`, or `es` runtime locales (see Section 6 for forward-compatible alignment drafts).
- Changing `Snapshot` schema v1 fields or weakening any `github.com` default check.

## 2. Design Question (a): Strict `--host` Allowlist and SSRF Hardening

### 2.1 Shared pure validator (`normalizeAllowedHost`)

Place a single pure helper `normalizeAllowedHost(raw: unknown, field = 'host'): string` in `src/model.ts` so every pure module (`review-loop.ts`, `policy.ts`) and every adapter (`github.ts`, `review-post.ts`, `threads-write.ts`, `delivery.ts`, `cli.ts`) uses identical rules while keeping `src/index.ts` strictly zero-I/O (verified by `tests/unit/history-and-contracts.test.ts:913-929`).

```ts
// 設計簽章草案（實作 PR 才加入 src/model.ts）
export function normalizeAllowedHost(raw: unknown, field = 'host'): string
```

Validation rules (fail closed with `InputError(field)` on any violation):

| Rule | Accepted | Rejected examples | Why |
| --- | --- | --- | --- |
| Type & invisibles | Non-empty ASCII string, no leading/trailing whitespace, no invisible/control chars | `null`, `""`, `" ghes.example.internal"`, `"\u200bghes.example.internal"` | Rejects blank/padded/bi-di/zero-width spoofing before normalization |
| Pure ASCII before lowercase | `[A-Za-z0-9.-]+` folded to lowercase after validation | `"gitKub.com"` (U+212A Kelvin sign), `"bücher.example"` | Prevents Unicode case-folding collisions (same defense as `ASCII_LOGIN_RE`) |
| Bare hostname only | DNS name without scheme, credentials, path, port, query, or fragment | `"https://ghes.example.internal"`, `"user@ghes.example.internal"`, `"ghes.example.internal/api"`, `"ghes.example.internal:8443"`, `"ghes.example.internal?x=1"`, `"ghes.example.internal#f"`, `"ghes.example.internal\\"`, `"ghes%2eexample.internal"` | Prevents URL confusion, userinfo/path/port smuggling, and alternate-API redirection |
| RFC 1123 length & labels | Total length `<= 253`, each dot-separated label `1..63` chars, `[a-z0-9](?:[a-z0-9-]*[a-z0-9])?`, no trailing dot, at least 2 labels, final label `^[a-z]{2,63}$` | `"ghes."`, `"-bad.example.internal"`, `"a..b.com"`, `"singlelabel"`, `"127.0.0.1"`, `"2130706433"`, `"0x7f.0.0.1"`, `"0177.0.0.1"` | Blocks numeric TLDs, decimal/hex/octal IPv4 obfuscation, and trailing-dot canonicalization mismatches |
| IPv6 & bracket literals | Never allowed | `"[::1]"`, `"::1"`, `"[::ffff:127.0.0.1]"`, `"fe80::1"` | `:` and `[` `]` are already rejected by the ASCII rule |
| Reserved loopback / link-local / metadata names | Never allowed | `"localhost"`, `"foo.localhost"`, `"metadata.google.internal"`, `"metadata.goog"`, `"instance-data"`, `"169.254.169.254"` (also blocked by numeric TLD), `*.local` | Blocks local/cloud metadata SSRF targets even when written as DNS names |
| Punycode labels | Rejected by default (`/^xn--/i` label check) | `"xn--gthub-8sa.com"` | Prevents homoglyph lookalike hosts; enterprise ASCII hosts do not normally need IDN. Revisit only with explicit allowlist policy |
| Private enterprise DNS | Allowed (e.g. `ghes.example.internal`, `github.acme.corp`, `acme.ghe.com`) | — | GHES and GitHub Enterprise Cloud data-residency hosts legitimately use private/corporate domains |

> **Test-mocked loopback rule**: Do **not** add a runtime `--allow-loopback` CLI flag that weakens production parsing. Synthetic tests inject a mock `Runner` directly (no socket is ever opened) using valid fictitious hostnames such as `ghes.example.internal` or `ghes.example.test`.

### 2.2 Explicit host selection and policy binding

- **CLI flag**: `--host <hostname>` (added to `VALUE_FLAGS` in `src/cli.ts`; duplicates rejected via existing `duplicateFlag` check).
- **Optional policy field**: `policy.host?: string` (optional string in `src/policy.ts`, keeping `schemaVersion: 1` and adding `'host'` to `assertOwnKeys`). Explicit `null` or `""` is rejected.
- **Conflict resolution (fail closed)**:
  - Neither `--host` nor `policy.host` provided → default to `'github.com'`.
  - Only one provided → use the normalized value (CLI for `review-post` / `threads` mutation / `handoff-plan` without `--config`; `policy.host` when a trusted reviewed policy pins the instance).
  - Both provided and normalized values differ → exit `2` with `OperationError('hostMismatch')`. Never let a CLI flag silently override a policy-pinned host, or vice versa.
- **Never trust ambient `GH_HOST`**: Ignore `process.env.GH_HOST` as a host selector. If `process.env.GH_HOST` is set and disagrees with the resolved host, overwrite `GH_HOST` in the spawned `gh` child environment with the resolved canonical host (Section 3.1).
- **Never accept host from untrusted snapshot/PR data**: `Snapshot` schema v1 stays unmodified in this proposal. Because snapshots are untrusted replayable data, the expected host comes strictly from trusted CLI/policy configuration, never from a snapshot payload. (Rejected alternative: adding `host` to `Snapshot` v1 would break existing fixture equality checks and still require binding against CLI/policy.)
- **Residual DNS/network risk**: Because `gh` opens the TCP/TLS connection outside ReviewLatch, syntax validation cannot defeat DNS rebinding where a corporate hostname resolves to `127.0.0.1` or `169.254.169.254`. Network egress rules and corporate DNS remain the host-level authority, matching `docs/security.md`.

### 2.3 Note on `ghe.com` (data residency)

GitHub Enterprise Cloud data-residency subdomains (for example `acme.ghe.com`) pass `normalizeAllowedHost` and use the same `gh api --hostname <host>` mechanism, but still require explicit `--host` (never auto-inferred) and explicit `appId` verification per tenant.

## 3. Design Question (b): `gh api --hostname <host>` Argv Contract and Identity Binding

### 3.1 Argv runner factory and flag-smuggling protection

Replace the hardcoded host inside `runGh` (`src/github.ts:75-86`) with a host-bound runner factory while preserving backward compatibility for existing `Runner` consumers and unit tests:

```ts
// 保留既有 Runner = (args: string[]) => unknown 簽章，避免破壞所有現有 mock 測試。
export function createGhRunner(host: string = 'github.com'): Runner
export function runGh(args: string[]): unknown // 等價於 createGhRunner('github.com')(args)
```

Exact execution contract inside `createGhRunner(host)`:

1. Validate `const canonicalHost = normalizeAllowedHost(host, 'host')` once when creating the runner.
2. Before spawning, inspect caller-supplied `args` using a small flag-aware scanner (skipping the value token of value-taking `gh api` flags such as `-f`, `-F`, `--field`, `--raw-field`, `-H`, `--header`, `-X`, `--method`, `--jq`, `--template`, `--input`, `--cache`, and stopping at `--`), and fail closed with `OperationError('hostMismatch')` if any option slot equals `'--hostname'`, `'--host'`, or starts with `'--hostname='` / `'--host='` (note: in `gh api`, a later `--hostname evil.example` flag in `...args` can override an earlier `--hostname <canonicalHost>`). Skipping flag values ensures body payloads referencing literal `"--hostname"` are never rejected when passed via `-F body=@<file>`.
3. Always invoke via argv array (never shell interpolation):
   ```ts
   spawnSync('gh', ['api', '--hostname', canonicalHost, ...args], {
     encoding: 'utf8',
     timeout: 60_000,
     maxBuffer: 32 * 1024 * 1024,
     env: buildGhEnv(process.env, canonicalHost),
   });
   ```
4. **Environment & credential isolation (`buildGhEnv`)**:
   - Always set `GH_PROMPT_DISABLED: '1'`, `GH_PAGER: 'cat'`, and `GH_HOST: canonicalHost` so `gh` cannot silently fall back to a different ambient `GH_HOST`.
   - Do **not** silently delete `GH_TOKEN` inside `buildGhEnv`, because legitimate GHES CI jobs may pass either `GH_ENTERPRISE_TOKEN` (preferred for GHES) or `GH_TOKEN` alongside `--hostname <host>` / `GH_HOST`. Document clearly in `docs/security.md` that operators should scope `GH_ENTERPRISE_TOKEN` per GHES host (or use `gh auth login --hostname <host>`) and never share a `github.com` token with a GHES invocation. Never log, print, echo, or serialize any token in errors, argv, snapshots, or policies.
   - Do **not** prepend `/api/v3/` to REST endpoints: `gh api --hostname <host> repos/...` and `gh api --hostname <host> graphql` automatically route to `https://<host>/api/v3/...` and `https://<host>/api/graphql` on GHES.

### 3.2 Audit of all `gh` call sites

Every live read and write flows through the `run: Runner` constructed once in `src/cli.ts` via `createGhRunner(resolvedHost)` (defaulting to `'github.com'` when omitted):

| Module | Functions | Endpoints / operations | Additional host check needed |
| --- | --- | --- | --- |
| `src/github.ts` | `readRevision`, `connection`, `collectSnapshotInternal`, `collectMergedHistory` | `graphql` (`PR_QUERY`, `reviewThreads`, `timelineItems`, `MERGED_PRS_QUERY`), REST `pulls`, `reviews`, `comments`, `issues/comments`, `commits`, `check-runs`, `statuses` | Add `url` to GraphQL `repository { url nameWithOwner }` selection; validate `url` matches `https://<canonicalHost>/<owner>/<name>` |
| `src/github.ts` | `collectPrIssueComments` | REST `repos/{owner}/{name}/issues/{n}/comments` | Validate each `comment.html_url` matches `canonicalHost` via `parseReviewIssueComments(items, { host })` |
| `src/github.ts` | `publishStatus` | REST `POST repos/{owner}/{name}/statuses/{sha}` | Validate returned status `url` / `repository_url` origin if inspected; host already bound in runner |
| `src/delivery.ts` | `mergePullRequest` | `collect`, `PUT repos/{owner}/{name}/pulls/{n}/merge`, post-merge `readRevision` | Confirm `readRevision` checks both `nameWithOwner` and `repository.url` against `canonicalHost` |
| `src/review-post.ts` | `postReviewRound` | `POST issues/{n}/comments`, `POST pulls/{n}/comments` (via `buildInlineThreadApiArgs`) | Replace duplicate `isValidGitHubHttpsUrl` with shared `isAllowedHostHttpsUrl(raw, canonicalHost)` and validate `resp.html_url` even when `resp.id` is present |
| `src/threads-write.ts` | `fetchDetailedThreads`, `mutateReviewThreads` | `graphql` query + `resolveReviewThread` mutation + `POST pulls/{n}/comments/{id}/replies` | Add `url` to `DETAILED_THREADS_QUERY` `repository { url nameWithOwner }` and validate `resp.html_url` on replies against `canonicalHost` |

### 3.3 Repository identity binding (`host` + `OWNER/REPO`)

Add a pure helper `matchesRepositoryUrl(raw: unknown, expectedHost: string, expectedRepo: string): boolean` in `src/model.ts`:

1. `const host = normalizeAllowedHost(expectedHost, 'host')` and `const repo = repository(expectedRepo)`.
2. Parse `raw` via `new URL(raw)`. Reject if `protocol !== 'https:'`, `port !== ''`, `username !== ''`, `password !== ''`, `search !== ''`, `hash !== ''`.
3. Require exact lowercase match: `parsed.hostname.toLowerCase() === host`.
4. Normalize path (strip no more than a single trailing `/`): require `/^\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/` and case-insensitive ASCII equality with `/${repo}`.
5. Pair `matchesRepositoryUrl(repoObj.url, host, repo)` with existing `matchesRepoAscii(repoObj.nameWithOwner, repo)` in `readRevision`, `connection`, `collectMergedHistory`, and `fetchDetailedThreads`. Throw `OperationError('hostMismatch')` when `repoObj.url` parses cleanly with a wrong host/origin, and `OperationError('github')` when `repoObj.url` is missing or malformed (so callers get accurate diagnostics without leaking credentials).

> **Why validate `repository.url` when `--hostname` was already passed?** Misconfigured reverse proxies, DNS aliases, SSH/HTTP redirects, or spoofed test doubles can return another host's repository with a matching `owner/name`. Checking both `nameWithOwner` and `repository.url` fails closed on cross-host misrouting.

## 4. Design Question (c): Host Propagation in `src/review-loop.ts`

### 4.1 Consolidating URL validation without weakening `github.com`

Replace the private `validateGithubHttpsUrl` (`src/review-loop.ts:311-332`) and duplicate `isValidGitHubHttpsUrl` (`src/review-post.ts:85-95`) with two layered pure helpers that avoid any circular import between `src/model.ts` and `src/review-loop.ts`:

- `isAllowedHostHttpsUrl(raw: unknown, allowedHost = 'github.com'): raw is string` in `src/model.ts` (strict origin check reused by `review-post.ts` and `threads-write.ts` without importing Markdown receipt code).
- `validateHostHttpsUrl(raw: unknown, fieldName: string, allowedHost = 'github.com'): string` in `src/review-loop.ts` (layers decoding, `assertNoCodexMention`, and `assertNoGeminiCommand` on top of `isAllowedHostHttpsUrl`).

```ts
// 預設 host 固定為 'github.com'；只有明確傳入合法字串才能改為指定的 GHES 主機。
// 若呼叫端明確傳入 null / "" / 非法主機名稱，必須 fail closed 拋出 InputError('host')。
export function isAllowedHostHttpsUrl(
  raw: unknown,
  allowedHost: string = 'github.com',
): raw is string

export function validateHostHttpsUrl(
  raw: unknown,
  fieldName: string,
  allowedHost: string = 'github.com',
): string
```

Checks preserved verbatim from `validateGithubHttpsUrl`:
- Non-empty string, rejects `/[\s()<>[\]{}"'\\]/`.
- `decodeURIComponent` must succeed (rejects malformed `%` escapes).
- `assertNoCodexMention(decoded, fieldName)` and `assertNoGeminiCommand(decoded, fieldName)`.
- `new URL(urlText)` succeeds.
- `parsedUrl.protocol === 'https:'`, `parsedUrl.port === ''`, `parsedUrl.username === ''`, `parsedUrl.password === ''`.
- **Exact** hostname equality: `parsedUrl.hostname.toLowerCase() === normalizeAllowedHost(allowedHost, 'host')`. No wildcard subdomain matching (`sub.ghes.example.internal` is rejected) and no cross-host fallback (when configured for `ghes.example.internal`, a `https://github.com/...` URL is **rejected**; when defaulting to `github.com`, a `https://ghes.example.internal/...` URL is **rejected**).

Optional repo-path hardening when `expectedRepo` is supplied: require `parsedUrl.pathname` (case-insensitive ASCII) to start with `/${expectedRepo}/` so a comment URL from another repo on the same GHES instance cannot be accepted as `previousCommentUrl` or a receipt URL.

### 4.2 Backward-compatible propagation signatures

Every pure function keeps `github.com` when `options?.host` is omitted (`=== undefined`):

| Function | Proposed optional parameter | Behavior when omitted | Behavior when provided |
| --- | --- | --- | --- |
| `validateReviewPayload(raw, options?)` | `options?: { host?: string }` | Validates `previousCommentUrl` against `github.com` | Validates against `normalizeAllowedHost(options.host)` |
| `parseReviewIssueComments(raw, options?)` | `options?: { host?: string }` | Validates `comments[i].url` against `github.com` | Validates against `normalizeAllowedHost(options.host)` |
| `deriveReviewLoopState(comments, options)` | `options.host?: string` (already takes options object) | Passes `undefined` → `github.com` | Passes `options.host` into `parseReviewIssueComments` |
| `buildHandoffPlan(input)` | `input.host?: string` (already takes input object) | Passes `undefined` → `github.com` | Passes `input.host` into `deriveReviewLoopState` |
| `postReviewRound(run, repo, payload, options)` | `options.host?: string` | Validates `html_url` against `github.com` | Validates `html_url` against `normalizeAllowedHost(options.host)` |
| `mutateReviewThreads(run, repo, number, options)` | `options.host?: string` | Validates `repository.url` and `html_url` against `github.com` | Validates both against `normalizeAllowedHost(options.host)` |
| `collectSnapshot` / `collectOptionalPolicySnapshot` / `collectPrIssueComments` / `collectMergedHistory` / `readRevision` | Trailing optional `options?: { host?: string }` (or inside existing `options` object) | Validates `repository.url` / `comment.html_url` against `github.com` | Validates against `normalizeAllowedHost(options.host)` |

Check that passing `{ host: '' }` or `{ host: null as unknown as string }` does **not** fall back to `'github.com'`; only `options?.host === undefined` uses the default.

## 5. Design Question (d): GHES GraphQL / REST Field Differences and Fail-Closed Rules

> **Honesty note**: Exact minimum supported GHES minor version numbers must be verified against a real target GHES instance's GraphQL introspection schema and REST responses before shipping an implementation PR. The table below defines the **fail-closed behavior** regardless of GHES version.

| Field / endpoint | Known GHES variance risk | Fail-closed rule in ReviewLatch |
| --- | --- | --- |
| `PullRequest.mergeStateStatus` | Enum coverage and availability vary across GHES versions (e.g. `DRAFT` vs `BLOCKED`/`UNKNOWN`, older schemas, or transient `UNKNOWN` during mergeability computation) | Missing, null, non-ASCII, or unknown value → fail closed (`OperationError('ghesUnsupportedField')` or `mergeState` block). Never synthesize `'CLEAN'`. |
| `PullRequest.mergeable` | Can remain `UNKNOWN` on freshly pushed PRs or differ if background merge-ref calculation lags | Only literal `'MERGEABLE'` passes default `inspectPrState`; `'UNKNOWN'`, `'CONFLICTING'`, or missing blocks. |
| `PullRequest.isDraft` / `isCrossRepository` / `mergeCommit { oid }` | Older or customized enterprise instances may omit newer fields in GraphQL schema | GraphQL `errors` field (even `null`) or missing boolean/field → `OperationError('ghesUnsupportedField')` (never default `isDraft: false` or `isCrossRepository: false`). |
| `PullRequestReviewThread` | `isOutdated`, `line`, `comments(first:1){databaseId,createdAt}` must exist for `threads-write` and `audit-history`; note `resolvedAt` is absent even on `github.com` | Missing `id`, `isResolved`, `path`, or `pageInfo` → fail closed (`OperationError('github')` / `threadsIncomplete`). If `comments(first:1).nodes[0].createdAt` is missing in `audit-history`, fail closed instead of assuming pre-merge. |
| `timelineItems` (`BaseRefChangedEvent`) | Missing `createdAt` or schema error breaks retarget invalidation | Fail closed (`OperationError('ghesUnsupportedField')`). Never assume `lastBaseChange: null` when timeline query fails. |
| `commits/{head}/check-runs` & `check_suite` | Instances without GitHub Apps / Actions may return `404`/`403` or omit `check_runs` / `check_suite`; `filter=all` behavior should be verified | Missing `check_runs` array, `total_count` shortfall, `head_sha` mismatch, or missing `app.id` on a check run → fail closed. Do **not** silently fall back to treating classic commit statuses as check runs. |
| `check_runs[].app.id` | **Per-instance numbering**: GitHub Actions' `app.id` on GHES is **not** guaranteed to be `15368` (the `github.com` ID). Each GHES instance assigns its own integer App ID. | Keep strict integer matching when `policy.requiredChecks[].appId` is set; document in `docs/configuration.md` that GHES operators must copy their own instance's `app.id`. Use `appId: null` only explicitly when relying on classic commit statuses. |
| `pulls/{n}/reviews[].commit_id` | Same force-push GC behavior (`commit_id: null`) can occur on GHES | Reuse existing rule: strictly `null` → `UNKNOWN_COMMIT_SHA` (`0000...0000`, never matches `head`, still preserves `CHANGES_REQUESTED`/`DISMISSED`). Reject `""`, `undefined`, or malformed SHAs. |
| `POST pulls/{n}/comments` (`subject_type=file`) | Older GHES REST APIs may reject `subject_type=file` even after a valid HTTP 422 line error | Only trigger file-level fallback on confirmed stderr HTTP 422 + invalid line field (`isInvalidLineRejection`); if the file-level POST fails or lacks a valid host-bound ack, fail closed and record in `failedThreads` without hiding the error. |

### Capability-probe rule (no silent downgrade)

An optional follow-up diagnostic helper may issue a read-only GraphQL `__type` introspection probe on `OperationError('ghesUnsupportedField')` solely to report *which* field the GHES server lacks. It must **never** rewrite queries to omit `isDraft`, `isCrossRepository`, `reviewThreads`, `BaseRefChangedEvent`, or `check_runs` checks, because omitting any of them weakens the delivery gate.

## 6. Design Question (e): Trilingual CLI Errors (`en`/`zh`/`id` + `ja`/`ko`/`es` Alignment)

### 6.1 Current state on `main`

`src/i18n.ts` currently defines **`VALID_LOCALES = new Set(['en', 'zh', 'id'])`**. Locales `ja`, `ko`, and `es` do **not** exist in `src/i18n.ts` or `src/cli.ts` today. Per `AGENTS.md`, #15 implementation PRs must ship `en`, `zh`, and `id` together in the same change. Adding `ja`, `ko`, and `es` runtime support requires translating *all* existing keys in `src/i18n.ts` and belongs in a dedicated i18n PR, not a partial slice inside #15.

### 6.2 Required `en`/`zh`/`id` keys for #15

Add `'hostMismatch' | 'ghesUnsupportedField'` to `OperationError['code']` (`src/github.ts:15`), map `InputError('host')` to `invalidHost` explicitly in `src/cli.ts` error formatting (preserving the existing rule at `src/cli.ts:486` that prevents arbitrary schema fields like `draft`/`base` from turning into status text), and update `help` in all three locales to mention `[--host HOST]`. All host-related errors return exit code **`2`** and pass untrusted host values through `safeTerminal()`.

| Key | `en` | `zh` | `id` |
| --- | --- | --- | --- |
| `invalidHost` | `Invalid host. Provide a bare HTTPS hostname (no scheme, path, port, credentials, IP literal, or loopback).` | `主機名稱不正確。請提供純 HTTPS 主機名稱（不可含協定、路徑、連接埠、帳密、IP 或本機迴路）。` | `Host tidak valid. Berikan nama host HTTPS murni (tanpa skema, jalur, port, kredensial, IP literal, atau loopback).` |
| `hostMismatch` | `Host mismatch across CLI, policy, arguments, or API response identity.` | `CLI、政策、參數或 API 回應中的主機身分不一致。` | `Host tidak cocok antara CLI, kebijakan, argumen, atau identitas respons API.` |
| `ghesUnsupportedField` | `The target GitHub Enterprise Server response is missing a required field or returned an unsupported schema.` | `目標 GitHub Enterprise Server 回應缺少必要欄位或傳回不支援的 schema。` | `Respons GitHub Enterprise Server target tidak memiliki bidang wajib atau mengembalikan skema yang tidak didukung.` |

JSON error output stays strictly Schema v1:
```json
{ "schemaVersion": 1, "error": "hostMismatch", "field": "host" }
```

### 6.3 Forward-compatible `ja`/`ko`/`es` alignment drafts (not yet enabled)

Keep these aligned translations ready for a future PR that enables `ja`, `ko`, and `es` across all keys of `src/i18n.ts`:

| Key | `ja` (draft) | `ko` (draft) | `es` (draft) |
| --- | --- | --- | --- |
| `invalidHost` | `ホスト名が無効です。スキーム・パス・ポート・認証情報・IP・ループバックを含まない HTTPS ホスト名を指定してください。` | `호스트가 올바르지 않습니다. 스키마, 경로, 포트, 자격 증명, IP 리터럴 또는 루프백이 없는 HTTPS 호스트 이름을 입력하세요.` | `Host no válido. Proporcione un nombre de host HTTPS simple (sin esquema, ruta, puerto, credenciales, IP literal ni loopback).` |
| `hostMismatch` | `CLI、ポリシー、引数、または API 応答のホスト識別子が一致しません。` | `CLI, 정책, 인수 또는 API 응답의 호스트 식별자가 일치하지 않습니다.` | `El host no coincide entre la CLI, la política, los argumentos o la identidad de respuesta de la API.` |
| `ghesUnsupportedField` | `対象の GitHub Enterprise Server 応答に必須フィールドがないか、未対応のスキーマが返されました。` | `대상 GitHub Enterprise Server 응답에 필수 필드가 없거나 지원되지 않는 스키마가 반환되었습니다.` | `La respuesta del GitHub Enterprise Server de destino carece de un campo obligatorio o devolvió un esquema no compatible.` |

## 7. Synthetic Mock Test Plan

All tests run offline via `bun run test` using injected mock `Runner` functions and fictitious host/repo fixtures (`ghes.example.internal`, `acme-corp/checkout-svc`, `alice-reviewer`, `bob-author`). No real GHES server or token is required or contacted.

| Suite / file | Cases | Expected outcome |
| --- | --- | --- |
| `tests/unit/model.test.ts` (or `gate.test.ts`) | Valid bare hosts (`github.com`, `ghes.example.internal`, `acme.ghe.com`, uppercase ASCII folded to lowercase); invalid: scheme (`https://...`), userinfo (`u@h`), path (`/api`), port (`:443`), query (`?a=1`), fragment (`#x`), trailing dot (`ghes.example.internal.`), backslash, `%2e`, spaces, zero-width chars, U+212A Kelvin `K`, `xn--` punycode, IPv4 (`127.0.0.1`, `169.254.169.254`, `10.0.0.1`), decimal/hex/octal IP (`2130706433`, `0x7f.1`, `0177.0.0.1`), IPv6 (`[::1]`, `::ffff:127.0.0.1`), `localhost`, `foo.localhost`, `metadata.google.internal`, label >63 chars, total >253 chars | Valid hosts normalize to lowercase ASCII; every invalid host throws `InputError('host')` |
| `tests/unit/github.test.ts` | `createGhRunner('ghes.example.internal')` argv verification; duplicate/smuggled `--hostname`, `--hostname=`, `--host` in `args` rejected; `GH_HOST` mismatch overwritten in spawned env (via spy/helper unit test on `buildGhEnv`); REST calls do not prepend `/api/v3/`; GraphQL `repository.url` mismatch (`https://github.com/acme-corp/checkout-svc` or `https://evil.example/acme-corp/checkout-svc` or `:8443` or wrong repo path) fails closed; `commit_id: null` still maps to `UNKNOWN_COMMIT_SHA` | `OperationError('hostMismatch')` or `OperationError('github')`; zero shell string construction |
| `tests/unit/github.test.ts` (GHES fields) | Missing/unknown `mergeStateStatus`, missing `isDraft`, missing `isCrossRepository`, missing `repository.url`, missing `PullRequestReviewThread.isOutdated` / `comments`, missing `BaseRefChangedEvent.createdAt`, `check_runs` 404 or missing `app.id`, `app.id` non-`15368` integer accepted when matching policy | Missing/unknown fails closed; instance-specific integer `app.id` matches policy cleanly |
| `tests/unit/review-loop.test.ts` | Omitted `options.host` keeps `github.com` exact match; `options.host: 'ghes.example.internal'` accepts `https://ghes.example.internal/acme-corp/checkout-svc/...` and rejects `https://github.com/...`, `https://sub.ghes.example.internal/...`, `http://...`, `:8443`, userinfo, `%2f` `@codex` / `/gemini`; `options.host: ''` or `null` throws `InputError('host')` instead of defaulting to `github.com` | Zero weakening of `github.com` default; strict exact host match |
| `tests/unit/delivery.test.ts` & `tests/unit/threads-write.test.ts` | `postReviewRound` validates `summaryResp.html_url` and thread `resp.html_url` (even when `resp.id` is present) against `host`; `mutateReviewThreads` validates `DETAILED_THREADS_QUERY` `repository.url` and reply `html_url`; `mergePullRequest` double-snapshot + `readRevision` both bind `host` and `OWNER/REPO`; `subject_type=file` 422 fallback still fails closed on bad host ack | Cross-host ack throws `OperationError('hostMismatch')` or records failure; never retries merge |
| `tests/unit/cli.test.ts` | `--host` accepted on live commands and `handoff-plan`; `--host` conflicting with `policy.host` exits `2` (`hostMismatch`); duplicate `--host` exits `2` (`duplicateFlag`); `en`/`zh`/`id` human and `--json` outputs emit `invalidHost`, `hostMismatch`, `ghesUnsupportedField`; terminal control characters stripped by `safeTerminal()` | Exit code `2` with deterministic Schema v1 JSON and localized text |
| `tests/unit/history-and-contracts.test.ts` | Existing pure-core zero-I/O test passes with `normalizeAllowedHost` and `validateHostHttpsUrl` in pure modules; navigation headers pass | Green with zero new dependencies |

## 8. Rollout Sequence

1. **PR 1 (Pure helpers & tests)**: Add `normalizeAllowedHost`, `matchesRepositoryUrl`, and `validateHostHttpsUrl` with `github.com` default; consolidate `review-post.ts`'s duplicate URL check. No CLI flag yet.
2. **PR 2 (Adapter & CLI)**: Add `createGhRunner(host)`, `buildGhEnv`, `OperationError` codes, `policy.host`, `--host` flag, `repository.url` GraphQL binding, `html_url` validation in `review-post.ts` and `threads-write.ts`, and `en`/`zh`/`id` strings. Require independent security review per `AGENTS.md`.
3. **PR 3 (Live verification, opt-in)**: Validate against a real sandbox GHES instance (documenting exact tested GHES version and GraphQL fields in `docs/configuration.md` and `docs/security.md`). Never claim real GHES verification before running it.

## 9. References

- `src/github.ts`, `src/review-loop.ts`, `src/review-post.ts`, `src/threads-write.ts`, `src/delivery.ts`, `src/policy.ts`, `src/model.ts`, `src/i18n.ts`, `src/cli.ts`
- [Security model and limitations](security.md)
- [Configuration](configuration.md)
- `tests/unit/history-and-contracts.test.ts`
