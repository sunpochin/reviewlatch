<!-- 檔案用途：技術閱讀索引；所在層：根目錄；主要關聯：src/、tests/、docs/。 -->
# Technical map

Read only the area you are changing. ReviewLatch enforces a **strictly read-only, two-layer architecture** (see [AGENTS.md](AGENTS.md)).

| Area | Implementation | Documentation / tests |
| --- | --- | --- |
| Data validation | `src/model.ts`, `src/policy.ts` | [Configuration](docs/configuration.md), `tests/unit/gate.test.ts` |
| Pure decision core | `src/gate.ts`, `src/history.ts`, `src/readiness.ts`, `src/checks.ts`, `src/index.ts` | [Security](docs/security.md), [Library](docs/library.md), `tests/unit/gate.test.ts`, `tests/unit/readiness.test.ts`, `tests/unit/reviewer-parsers.test.ts`, `tests/unit/history-and-contracts.test.ts` |
| Read-only GitHub adapter | `src/github.ts` | [Security](docs/security.md), `tests/unit/github.test.ts` |
| Read-only English CLI & packaging | `src/bin.ts`, `src/cli.ts`, `src/messages.ts`, `scripts/build-npm.mjs` | [README](README.md), `tests/unit/cli.test.ts`, `tests/unit/node-compat.test.ts`, `tests/unit/packaging.test.ts` |
| Composite Action | `action.yml`, `examples/review-gate.yml` | [Workflow](docs/agent-workflow.md), `tests/unit/history-and-contracts.test.ts` |
| Static empirical audit report | — | [150-repo audit](docs/empirical-150-audit.md) |

Run:
- `bun run test` (isolated Bun tests, including pure-core zero-I/O and strictly read-only `src/` architectural contracts)
- `bun run build` (emits zero-dependency Node ESM `dist/cli.mjs` and `dist/index.mjs` via `scripts/build-npm.mjs`)
- `bun run demo` and `bun run demo:audit`
- `bun run smoke:node` and `bun build src/cli.ts --target=bun --outfile=/tmp/reviewlatch-cli.js`

No runtime or development dependencies are required.

### Universal Node.js + Bun execution & packaging

- `InputError` (`src/model.ts`) and `OperationError` (`src/github.ts`) use explicit field declarations instead of TypeScript parameter properties so `node src/cli.ts` runs natively under Node >= 22.6 strip-types mode with zero build step (`dist/` targets Node >= 18 and Bun >= 1.4.2).
- `src/bin.ts` (`#!/usr/bin/env node`) imports `{ main } from './cli.ts'`, and `src/cli.ts` guards direct execution with `realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])` (skipping `.mjs` bundles) instead of `import.meta.main`, avoiding `__require.main` ReferenceErrors in Node ESM.
- `scripts/build-npm.mjs` enforces `#!/usr/bin/env node` and `0o755` on `dist/cli.mjs` and rejects any `__require.main` or `#!/usr/bin/env bun` leak (`dist/` remains gitignored and is generated via `prepack`).

### Strictly read-only boundaries & adapter guarantees

- `src/github.ts` invokes `gh api --hostname github.com` with argv arrays only (never shell strings), paginates GraphQL connections and REST endpoints completely (`--paginate --slurp`), fails closed on missing/ambiguous evidence, distinguishes canonical ASCII `nameWithOwner` mismatches (e.g., renamed/redirected repos) as `OperationError('repoMismatch')` while keeping malformed/non-ASCII mismatches as `OperationError('github')`, and checks the PR revision before and after evidence collection (`OperationError('changed')` on drift).
- A mechanical contract test in `tests/unit/history-and-contracts.test.ts` asserts that pure-core modules perform zero I/O and that **no** file in `src/` performs GitHub mutations (`--method`, `POST`/`PUT`/`PATCH`/`DELETE`, GraphQL `mutation(`) or filesystem writes.
- Edge cases discovered during the static 150-repo empirical audit ([docs/empirical-150-audit.md](docs/empirical-150-audit.md)) remain covered:
  - Force-push GC `commit_id: null` maps strictly to `UNKNOWN_COMMIT_SHA` (`0000...0000`) so blocking reviews stay visible without satisfying coverage.
  - Deleted GitHub accounts (`review.user: null`) map to unique per-review identifiers (`deleted-user#<id>` or `deleted-user#idx-<idx>`) so they never crash scanning, satisfy trust allowlists, or collide to clear `CHANGES_REQUESTED`.
- Filtered `timelineItems` (`itemTypes:[BASE_REF_CHANGED_EVENT]`): `src/github.ts` passes `itemTypes:[BASE_REF_CHANGED_EVENT]` via `connection()`'s internal `extraArgs` so redacted/restricted unrelated timeline events cannot return silent `null` nodes or waste pagination quota, while `connection()` still fails closed (`InputError('node')`) on any unexpected `null` node.
- Legacy AI reviewer prose parsers (`codex`, `gemini`, `coderabbit`, `claude`, `copilot`) currently remain in `src/gate.ts` / `src/github.ts` and are **frozen pending P1 removal (#58)** in favor of strictly structured GitHub signals.

### `audit-history` design

- Baseline mode (no `--config`) requires formal GitHub `APPROVED` reviews from non-authors on exact `head` and treats any non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, `PENDING`) as a gap; `--config` applies full policy rules.
- `collectMergedHistory` queries `states:[MERGED]` ordered by `UPDATED_AT DESC` with an early-stop bound (`pageMinUpdatedAt + 60s < kthMergedAt`, capped at 20 pages / 2,000 scanned PRs) and reconstructs checks (`filter=all`), classic statuses, reviews, and threads as of `asOfInstant: mergedInstant` so post-merge reruns or approvals cannot launder merge-time gaps.
- `unpinnedChecks` (`appId === null`, ignoring `reviewlatch/` contexts) is reported as provenance telemetry rather than failing baseline audits.
- Solo-dev / CI-check-first policies may set `review.minimum: 0` (including `review.logins: []`) in `src/policy.ts` while preserving fail-closed enforcement of `CHANGES_REQUESTED`, unresolved review threads, `requiredChecks`, `baseBranches`, `mergeState`, and `dependents`.
- Known GitHub Merge Queue (`on: merge_group`) limitation: baseline `audit-history` (without `--config`) flags unexpanded `SKIPPED` matrix stubs (e.g., `${{ matrix.* }}`) left on PR head SHAs as `checkFailed`; use `--config` with PR-level `requiredChecks`.
