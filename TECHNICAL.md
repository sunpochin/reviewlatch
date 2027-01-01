<!-- 檔案用途：技術閱讀索引；所在層：根目錄；主要關聯：src/、tests/、docs/。 -->
# Technical map

Read only the area you are changing. ReviewLatch enforces a **strictly read-only, two-layer architecture** (see [AGENTS.md](AGENTS.md)).

| Area | Implementation | Documentation / tests |
| --- | --- | --- |
| Data validation | `src/model.ts`, `src/policy.ts` | [Configuration](docs/configuration.md), `tests/unit/gate.test.ts` |
| Pure decision core | `src/gate.ts`, `src/history.ts`, `src/readiness.ts`, `src/checks.ts`, `src/remediation.ts`, `src/evidence.ts`, `src/index.ts` | [Security](docs/security.md), [Library](docs/library.md), `tests/unit/gate.test.ts`, `tests/unit/readiness.test.ts`, `tests/unit/remediation.test.ts`, `tests/unit/evidence.test.ts`, `tests/unit/history-and-contracts.test.ts` |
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

- `src/github.ts` invokes `gh api --hostname github.com` with argv arrays only (never shell strings), paginates GraphQL connections and REST endpoints completely (`--paginate --slurp`), fails closed on missing/ambiguous evidence, and checks the PR revision before and after evidence collection (`OperationError('changed')` on drift).
- A mechanical contract test in `tests/unit/history-and-contracts.test.ts` asserts that pure-core modules perform zero I/O and that **no** file in `src/` performs GitHub mutations (`--method`, `POST`/`PUT`/`PATCH`/`DELETE`, GraphQL `mutation(`) or filesystem writes.
- Edge cases discovered during the static 150-repo empirical audit ([docs/empirical-150-audit.md](docs/empirical-150-audit.md)) remain covered:
  - Force-push GC `commit_id: null` maps strictly to `UNKNOWN_COMMIT_SHA` (`0000...0000`) so blocking reviews stay visible without satisfying coverage.
  - Deleted GitHub accounts (`review.user: null`) map to unique per-review identifiers (`deleted-user#<id>` or `deleted-user#idx-<idx>`) so they never crash scanning, satisfy trust allowlists, or collide to clear `CHANGES_REQUESTED`.
- Filtered `timelineItems` (`itemTypes:[BASE_REF_CHANGED_EVENT]`): `src/github.ts` passes `itemTypes:[BASE_REF_CHANGED_EVENT]` via `connection()`'s internal `extraArgs` so redacted/restricted unrelated timeline events cannot return silent `null` nodes or waste pagination quota, while `connection()` still fails closed (`InputError('node')`) on any unexpected `null` node.
- Legacy AI reviewer prose parsers (`codex`, `gemini`, `coderabbit`, `claude`, `copilot`), `mergeMethod`, `inlineCommentCount`, and `/pulls/<N>/comments` / `/issues/<N>/comments` fetching were removed in `#58`. `src/gate.ts` evaluates strictly structured GitHub API signals (`APPROVED` / `CHANGES_REQUESTED` / `DISMISSED` on exact `head`, required checks, unresolved threads, merge state, and dependents).
- Solo-maintainer + AI dogfooding (`reviewlatch.json` at repo root) sets `review.minimum: 0` with `review.logins: []` (rejecting non-empty `logins` when `minimum === 0` so approval rules cannot be silently disabled).
- `assertMatchingRepo` throws `OperationError('repoMismatch', actual)` when GitHub returns a different ASCII `nameWithOwner` (rename or transfer), while malformed/non-ASCII values still fail closed with `OperationError('github')`.
- `src/remediation.ts` (`#59`) is a pure zero-I/O helper that attaches a deterministic `remediation` envelope (`code`, `retryable`, `evidenceStatus`, `safeNextAction`, `suggestedCommand`, `failingChecks`, `unresolvedThreadIds`) to `check`, `status`, `gate`, `threads`, and exit-`2` `--json` outputs without changing exit codes or executing commands. It suggests native `gh pr merge ... --match-head-commit <SHA>` only when `ready === true` in merge mode, and never interpolates unvalidated branch names or arbitrary local paths.
- `src/evidence.ts` (`#60`) is a pure zero-I/O HEAD-bound execution evidence verifier for both local hooks (`evidence --evidence FILE [--cwd DIR]`) and CI Check Runs on PR `HEAD` (`evidence <PR> --repo OWNER/REPO` or `evidence --snapshot FILE`). Local mode reads `git rev-parse --verify HEAD^{commit}` and `git status --porcelain` via argv arrays before and after reading the evidence file (failing closed with `changed` on drift, `exit 1` on missing file, dirty tree, SHA mismatch, missing/mismatched/failed commands, and naming the exact trusted policy command(s) to re-run in `remediation.suggestedCommand`). ReviewLatch never writes evidence files or mutates git/GitHub.
- Known `audit-history` Merge Queue limitation: repositories using GitHub Merge Queue often log `SKIPPED` jobs on PR heads or run required workflows only on `merge_group` refs. Because collection reads checks from the PR head, `--config` can exclude unrelated `SKIPPED` jobs, but cannot recover `merge_group`-only required check results (configuring such a suite still reports `checkMissing`).

### `audit-history` design

- Baseline mode (no `--config`) requires formal GitHub `APPROVED` reviews from non-authors on exact `head` and treats any non-`SUCCESS` check (including `SKIPPED`, `NEUTRAL`, `PENDING`) as a gap; `--config` applies full policy rules.
- `collectMergedHistory` queries `states:[MERGED]` ordered by `UPDATED_AT DESC` with an early-stop bound (`pageMinUpdatedAt + 60s < kthMergedAt`, capped at 20 pages / 2,000 scanned PRs) and reconstructs checks (`filter=all`), classic statuses, reviews, and threads as of `asOfInstant: mergedInstant` so post-merge reruns or approvals cannot launder merge-time gaps.
- `unpinnedChecks` (`appId === null`, ignoring `reviewlatch/` contexts) is reported as provenance telemetry rather than failing baseline audits.
