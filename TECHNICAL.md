<!-- 檔案用途：技術閱讀索引；所在層：根目錄；主要關聯：src/、tests/、docs/。 -->
# Technical map

Read only the area you are changing.

| Area | Implementation | Documentation / tests |
| --- | --- | --- |
| Data validation | `src/model.ts`, `src/policy.ts` | [Configuration](docs/configuration.md), `tests/unit/gate.test.ts` |
| Pure decision | `src/gate.ts`, `src/review-loop.ts` | [Security](docs/security.md), [Adversarial benchmark](docs/adversarial-benchmark.md), `tests/unit/gate.test.ts`, `tests/unit/review-loop.test.ts`, `tests/unit/adversarial-benchmark.test.ts` |
| Composable library API | `src/readiness.ts`, `src/checks.ts`, `src/index.ts` | [Library integration](docs/library.md), `tests/unit/readiness.test.ts` |
| GitHub collection | `src/github.ts` | [Security](docs/security.md), `tests/unit/github.test.ts` |
| Mutations | `src/delivery.ts`, `src/review-post.ts`, `src/threads-write.ts` | [Security](docs/security.md), `tests/unit/delivery.test.ts`, `tests/unit/threads-write.test.ts` |
| CLI and language | `src/cli.ts`, `src/i18n.ts` | README, `tests/unit/cli.test.ts` |
| Agent integration | `action.yml`, `examples/review-gate.yml`, `integrations/antigravity-plugin/` | [Workflow](docs/agent-workflow.md), [Antigravity Plugin](integrations/antigravity-plugin/README.md), `tests/unit/review-loop.test.ts` |

Run `bun run test` (isolated Bun tests) and `bun run demo`. Build smoke check: `bun build src/cli.ts --target=bun --outfile=/tmp/reviewlatch-cli.js`. No runtime or development dependencies are required for these commands.

The adapter invokes `gh api` with argv arrays, never a shell command. GraphQL connections are paginated separately; REST uses `--paginate --slurp`. Missing evidence is an error. Check runs keep their GitHub App identity; classic statuses have no pinned app identity. Snapshot and policy format versions are currently `1`.

`evaluate` is pure and can replay snapshots. `collectSnapshot` verifies the PR revision before and after evidence collection; in `review.kind === "gemini"` mode, it also fetches `/pulls/<N>/comments` and `/issues/<N>/comments`, fails closed if a trusted review lacks `id` or a trusted inline comment lacks `pull_request_review_id`, requires `isCleanGeminiReview` (`## Code Review` on current head, no quota/failure marker, `inlineCommentCount === 0`) so resolved threads alone cannot pass a review that raised new inline findings, and treats recognized Gemini failure/quota messages (whether in PR reviews without `## Code Review` or in PR issue comments from trusted logins) as invalidating signals so they fail closed over earlier clean reviews. `review-loop.ts` and `threads-write.ts` enforce both `assertNoCodexMention` and `assertNoGeminiCommand` (blocking `/gemini` bot slash commands while allowing `.gemini/` or `/gemini/...` file paths). `mergePullRequest` obtains two complete snapshots, compares head and base, evaluates again, and uses GitHub's expected-head `sha` parameter for the sole write. It does not delete branches, retry writes, retarget other PRs, or enable auto-merge.

`integrations/antigravity-plugin/` documents an optional, conditional handoff contract with `Compaction Guard` (`handoff_session.py relay --automatic --mode continue`) when the user's local `~/.antigravity-anchors/policy.json` enables `auto_continue: true`, supports opt-in cross-vendor re-review with quota-limit fallback on user-authorized `BLOCKED_GATE` continuations while keeping external reviews read-only, and provides an opt-in `trigger_gemini_review` (`gemini-code-assist[bot]`) verify-fix-recheck loop capped at `max_rounds` (3) requiring 0 inline comments and 0 unresolved threads on current `HEAD`. Agent shell invocations must write drafts, continuation prompts, and thread replies via structured file tools first and pass file paths (`--anchor-file`, `--continue-prompt-file`, and `threads --body-file`) rather than shell heredocs or inline free-text strings, preventing false positives in host static command safety scanners. We rejected embedding host-local `ConversationService` RPCs into `src/` (which would couple the vendor-neutral CLI to one desktop IDE) and rejected unconditional auto-continue across stop gates (`round >= 3` stop-loss, disputed threads, or unauthorized merge/`--release` boundaries must fail closed to `--mode idle` while preserving the round counter in the SHA-256 handoff anchor).
