<!-- 檔案用途：技術閱讀索引；所在層：根目錄；主要關聯：src/、tests/、docs/。 -->
# Technical map

Read only the area you are changing.

| Area | Implementation | Documentation / tests |
| --- | --- | --- |
| Data validation | `src/model.ts`, `src/policy.ts` | [Configuration](docs/configuration.md), `tests/unit/gate.test.ts` |
| Pure decision | `src/gate.ts`, `src/review-loop.ts`, `src/history.ts` | [Security](docs/security.md), [Adversarial benchmark](docs/adversarial-benchmark.md), `tests/unit/gate.test.ts`, `tests/unit/review-loop.test.ts`, `tests/unit/adversarial-benchmark.test.ts`, `tests/unit/history-and-contracts.test.ts` |
| Composable library API | `src/readiness.ts`, `src/checks.ts`, `src/history.ts`, `src/index.ts` | [Library integration](docs/library.md), `tests/unit/readiness.test.ts`, `tests/unit/history-and-contracts.test.ts` |
| GitHub collection | `src/github.ts` | [Security](docs/security.md), `tests/unit/github.test.ts` |
| Mutations | `src/delivery.ts`, `src/review-post.ts`, `src/threads-write.ts` | [Security](docs/security.md), `tests/unit/delivery.test.ts`, `tests/unit/threads-write.test.ts` |
| CLI and language | `src/cli.ts`, `src/i18n.ts` | README, `tests/unit/cli.test.ts` |
| Agent integration | `action.yml`, `examples/review-gate.yml`, `integrations/antigravity-plugin/` | [Workflow](docs/agent-workflow.md), [Antigravity Plugin](integrations/antigravity-plugin/README.md), `tests/unit/review-loop.test.ts` |

Run `bun run test` (isolated Bun tests) and `bun run demo`. Build smoke check: `bun build src/cli.ts --target=bun --outfile=/tmp/reviewlatch-cli.js`. No runtime or development dependencies are required for these commands.

The adapter invokes `gh api` with argv arrays, never a shell command. GraphQL connections are paginated separately; REST uses `--paginate --slurp`. Missing evidence is an error. Check runs keep their GitHub App identity; classic statuses have no pinned app identity. Snapshot and policy format versions are currently `1`.

`evaluate` is pure and can replay snapshots. `collectSnapshot` verifies the PR revision before and after evidence collection. `mergePullRequest` obtains two complete snapshots, compares head and base, evaluates again, and uses GitHub's expected-head `sha` parameter for the sole write. It does not delete branches, retry writes, retarget other PRs, or enable auto-merge.

`integrations/antigravity-plugin/` documents an optional, conditional handoff contract with `Compaction Guard` (`handoff_session.py relay --automatic --mode continue`) when the user's local `~/.antigravity-anchors/policy.json` enables `auto_continue: true`, and also supports opt-in cross-vendor re-review with quota-limit fallback on user-authorized `BLOCKED_GATE` continuations while keeping external reviews read-only. Agent shell invocations must write drafts, continuation prompts, and thread replies via structured file tools first and pass file paths (`--anchor-file`, `--continue-prompt-file`, and `threads --body-file`) rather than shell heredocs or inline free-text strings, preventing false positives in host static command safety scanners. We rejected embedding host-local `ConversationService` RPCs into `src/` (which would couple the vendor-neutral CLI to one desktop IDE) and rejected unconditional auto-continue across stop gates (`round >= 3` stop-loss, disputed threads, or unauthorized merge/`--release` boundaries must fail closed to `--mode idle` while preserving the round counter in the SHA-256 handoff anchor).

`src/history.ts` and `collectMergedHistory` in `src/github.ts` add the read-only `audit-history` command without introducing dependencies or breaking pure/adapter separation. Three design choices were locked in: (1) In baseline (no `--config`) mode, `auditHistory` requires formal GitHub `APPROVED` reviews rather than counting unauthenticated `COMMENTED` `**Reviewed commit:**` markers (preventing arbitrary commenters from forging review coverage when no trusted login allowlist exists), whereas `--config` mode applies the exact `currentReviewers()` rules; (2) `collectMergedHistory` queries `states:[MERGED]` sorted by `UPDATED_AT DESC` and uses the mathematical early-stop guard `pageLastUpdatedAt + 60s < kthMergedAt` rather than `first: limit` truncation (because deleting a branch or commenting on an old PR bumps `updatedAt` past newer merges) or GitHub's eventual-consistent search endpoint; (3) `unpinnedChecks` (`appId === null`, ignoring `reviewlatch/` contexts) is reported as provenance telemetry rather than failing baseline audits on repos using classic commit statuses. `tests/unit/history-and-contracts.test.ts` mechanically locks pure-core zero-I/O imports, navigation headers, and offline `README.md` CLI examples.
