<!-- 檔案用途：說明純函式整合與相容政策；所在層：公開 API 文件；主要關聯：src/index.ts、readiness.ts、checks.ts。 -->
# Composable library API

Pin an immutable repository commit when importing or vendoring ReviewLatch. The package is source TypeScript for Bun with zero runtime or dev dependencies (and emits Node ESM `dist/index.mjs` via `bun run build`). The entry point exports only pure code; importing it does not read credentials, call GitHub, or perform I/O.

`evaluate(snapshot, policy)` remains the complete strict decision API. Smaller functions help existing tools reuse mechanics while retaining their own review and release policies:

| Export | Contract |
| --- | --- |
| `inspectPrState(facts, policy)` | Check open/draft/base and, in merge mode, mergeability. Only literal `false` establishes non-draft status. Defaults allow only `MERGEABLE` and `CLEAN`; unknown states block. |
| `inspectThreads(unresolved, complete)` | Report remaining threads and incomplete/invalid counts. Only literal boolean `true` confirms completeness. Does not fetch evidence. |
| `checkOutcome(rollup, options)` | Distinguish pass/fail/pending/skipped. Neutral is failure unless `neutralIsSuccess: true` is explicit. Unknown rollup types fail. |
| `latestChecksByName(checks)` | Compare parsed timestamps chronologically; last input wins equal instants. Duplicate names with any `null` timestamp throw `RangeError('ambiguous-check-timestamps')`. Unparseable or non-zero sub-millisecond timestamps throw `RangeError`. |
| `parseHistoryBundle(value)` | Validate an offline `{ schemaVersion: 1, snapshots }` bundle where all entries are `MERGED`, share one repository, and have unique PR numbers. |
| `auditHistory(snapshots, policy?)` | Pure historical audit over merged PR snapshots; applies `policy` when provided or baseline formal-`APPROVED` + non-failing-check rules when omitted, surfacing `unpinnedChecks` provenance telemetry. |
| `buildDecisionRemediation(snapshot, decision, options?)` | Pure remediation builder returning `{ code, retryable, evidenceStatus, safeNextAction, suggestedCommand, failingChecks, unresolvedThreadIds }`. Suggests `gh pr merge ... --match-head-commit <SHA>` only when `decision.ready === true` in merge mode; never interpolates unvalidated branch names or arbitrary paths. |
| `buildErrorRemediation(code, detail?)` | Pure remediation builder for exit-`2` error codes (`github`, `changed`, `repoMismatch`, `git`, `invalid`, `error`); validates `repoMismatch` canonical repository names before interpolation. |
| `parseExecutionEvidence(value)` | Strict validator for `schemaVersion: 1` HEAD-bound execution evidence JSON (`head`, `workingTreeClean`, `runs[]`). |
| `evaluateLocalEvidence(evidence, local, policy)` | Pure local execution verifier enforcing exact `HEAD`, clean working tree (`workingTreeClean === true`), verbatim trusted policy command match, and `exitCode === 0`. |
| `evaluateCiEvidence(snapshot, policy)` | Pure CI execution verifier checking `policy.requiredChecks` on exact non-zero PR `HEAD`. |
| `buildEvidenceRemediation(decision, policy, context)` | Pure remediation builder for local/CI execution evidence decisions naming exact trusted policy command(s) to re-run (never suggests `gh pr merge`). |

For compatibility migration, `inspectPrState` accepts an explicit `{ allow: [...] }` or `{ deny: [...] }` rule for `mergeable` and `mergeState`. Each rule must contain exactly one list of strings; ambiguous or malformed rules (including explicit `null`) block. Only omitted/`undefined` rules use the defaults. Deny lists preserve legacy behavior but accept unknown future states: prefer allow lists for new integrations. `purpose: 'review'` deliberately omits mergeability checks.

The primitives are **not a complete merge gate**. The caller remains responsible for current-review evidence, required CI, issuer checks, release authorization, complete pagination, revision rechecks, and merging via native `gh` or server-side GitHub rules.

Timestamp ordering supports exact millisecond precision. A nonzero fractional digit beyond milliseconds throws `RangeError('unsupported-check-timestamp-precision')` before selection.
