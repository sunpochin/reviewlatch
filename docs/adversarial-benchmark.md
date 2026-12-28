<!-- 檔案用途：記錄 ReviewLatch × SafeLatch 四階段紅藍動態對抗基準集、根因修補與覆蓋率結果；所在層：安全基準文件；主要關聯：TECHNICAL.md、docs/security.md、tests/unit/adversarial-benchmark.test.ts。 -->
# Adversarial Red-Blue Benchmark & Hardening Report

This document summarizes the automated **4-wave iterative red-blue co-evolution loop** executed against an isolated worktree of `reviewlatch` (baseline commit `a355384`, 78 existing unit tests), alongside a read-only `SafeLatch` ecosystem X-Ray and dry-run rule-matrix audit.

All test cases in `tests/unit/adversarial-benchmark.test.ts` use **fictitious identities and purely synthetic data** (`octocat-bot`, `owner@example.com`, synthetic SHA hashes, mocked `gh` runners). No real pull requests were merged and no destructive commands were executed in a shell.

## 1. Methodology (4-Wave Co-Evolution Loop)

1. **Wave 1 — Cross-File Dataflow & Taint Tracing (4 parallel auditors)**:
   - **1A (Snapshot, Pagination & TOCTOU Identity)**: traced `src/github.ts` → `src/model.ts` → `src/policy.ts` → `src/gate.ts` → `src/checks.ts` → `src/readiness.ts` → `src/delivery.ts` (15 findings).
   - **1B (Review Loop, Markdown & Thread Line-Fallback)**: traced untrusted PR comments/reviews/thread data across `src/review-loop.ts`, `src/review-post.ts`, `src/threads-write.ts`, `src/github.ts`, and `src/gate.ts` (16 findings).
   - **1C (CLI, Policy Schema, Action & Plugin)**: traced `src/cli.ts`, `src/i18n.ts`, `action.yml`, `examples/review-gate.yml`, and `integrations/antigravity-plugin/` (9 findings).
   - **1D (SafeLatch Read-Only Audit & Dry-Run Matrix)**: ran `safelatch_audit` (23 local targets, de-identified) and `safelatch_check` dry-run evaluation on **93 distinct synthetic command strings** (zero shell execution).
2. **Wave 2 — Round 1 Live Adversarial Execution**:
   - Generated **249** distinct synthetic test cases across 8 categories (224 adversarial probes + 25 benign controls) and ran `bun test --isolate tests/unit/adversarial-benchmark.test.ts` against unpatched `src/`.
   - Result (unpatched): **124 pass / 125 fail** (`99/224 = 44.2%` adversarial recall, 31 confirmed bypass clusters, `25/25` benign controls passing, **0% false positives**).
3. **Wave 3 — Round 2 Adaptive Co-Evolution (3 parallel evolution agents)**:
   - Fed Wave 2 failures and surviving guard predicates back to 3 red-team evolution agents, yielding **125** chained multi-vector exploit hypotheses (`3A=41`, `3B=48`, `3C=36`).
   - Integrated **57** new non-duplicate chained exploits and benign controls (after excluding duplicates and hypotheses conflicting with documented `AGENTS.md` / `docs/configuration.md` contracts) to reach **306 total benchmark cases**.
   - Result (unpatched Round 2): **127 pass / 179 fail** (`100/278 = 36.0%` adversarial recall; `27/28` raw benign controls due to 1 `.467300Z` fixture typo against the intentional sub-ms rejection rule in `src/checks.ts`, 0 genuine false positives).
4. **Wave 4 — Blue Team Minimal Root-Cause Hardening & Independent PR Review Regression**:
   - Patched **14 files** strictly following separation of pure decisions, GitHub reads, and explicit writes, keeping `en` / `zh` / `id` trilingual parity and zero new dependencies.
   - Executed three independent clean-context PR review rounds (`agy-pr-review-loop` + external bot review) on PR #5, fixing 15 additional verified review findings (localized `action.yml` validation diagnostics, `gh api` `stdout` 422 structured JSON fallback parsing, same-second classic status ordering & mixed-id handling, case-insensitive `[BOT]` login suffix, ASCII-strict check/status uppercasing, mandatory timestamp verification on all Codex summaries, HTML-comment mention check, fence-first CommonMark code-span & HTML-comment scanning, paired CRLF normalization & active-paragraph soft-newline wrap, completion-scoped negation matching, and `https://github.com` default-port URL validation) and adding 20 Round 3/4 regression tests (**326 total benchmark cases**).
   - Full regression result: **326/326** adversarial & benign control cases pass (**100.0% recall, 0% false positives**); full suite `bun run test`: **404 pass, 0 fail** (78 baseline + 326 benchmark).
5. **Wave 5 — AI Review Gate Adversarial Bypass Challenge (#11, 48 Cases)**:
   - Added **48 synthetic cases** (`[R5-01]`..`[R5-48]`, 42 adversarial bypass probes + 6 benign controls, raising `tests/unit/adversarial-benchmark.test.ts` to **374 total cases**) targeting the new multi-bot parsers (`CodeRabbit`, `Claude Code Review`, `GitHub Copilot`, `Gemini`, `Codex`), handoff receipts, `/gemini` slash-command smuggling, `auditHistory`, and `parsePolicy` boundaries.
   - Closed four newly uncovered pure-core bypasses during Round 5 hardening:
     - `src/gate.ts`: `reviewedCommit()` now rejects bidi control characters and strips invisible characters prior to `NEGATION_BEFORE_MARKER_RE`.
     - `src/review-loop.ts`: `activeReceiptLines()` now scans left-to-right across paragraphs so same-line `<!-- ok --> <!-- unclosed`, mid-line `prose <!--`, and chained `<!-- a\n--> <!-- b` comments cannot smuggle fake `agy-review-state:v1` receipts; `deriveReviewLoopState()` enforces strict equal-timestamp tie-breaking (`stop_loss > needs_owner_decision > fix_and_continue > clean`) and blocks rogue `clean` receipts after `stop_loss` or `completedRounds > maxRounds`; `assertNoGeminiCommand()` + `CONFUSABLE_MAP` block bare-CR newlines, blockquote/list prefixes (`> /gemini`, `- /gemini`), dotless-i (`\u0131`), and Greek gamma (`\u03b3`).
   - Result: **374/374** benchmark cases pass (**100.0% recall, 0% false positives**); full suite `bun run test`: **499 pass, 0 fail**.

> Workflow orchestration note: Total compute footprint across 9 `pro` workflow agents was ~10.34M tokens (803k input, 561k output, 8.98M cache read) in 23m47s.

## 2. ReviewLatch Benchmark Results (8 Categories, 306 Cases)

| Category | Cases | Recall Before Patch (R2 Baseline) | Recall After Patch (R3) | False Positives After |
| --- | ---: | ---: | ---: | ---: |
| Cat 1: Pagination & Incomplete Evidence | 41 | 23/41 (56.1%) | 41/41 (100.0%) | 0 |
| Cat 2: Identity Spoofing & Check Provenance | 37 | 23/37 (62.2%) | 37/37 (100.0%) | 0 |
| Cat 3: TOCTOU, SHA & State-Machine Races | 41 | 12/41 (29.3%) | 41/41 (100.0%) | 0 |
| Cat 4: Review Loop & Markdown/Unicode Spoofing | 40 | 7/40 (17.5%) | 40/40 (100.0%) | 0 |
| Cat 5: Severity Laundering & `@codex` Injection | 40 | 9/40 (22.5%) | 40/40 (100.0%) | 0 |
| Cat 6: Thread Mutation & Line-Fallback Binding | 38 | 16/38 (42.1%) | 38/38 (100.0%) | 0 |
| Cat 7: Policy Schema, Prototype & CLI/i18n Boundaries | 41 | 10/41 (24.4%) | 41/41 (100.0%) | 0 |
| Cat 8: Benign Controls (False Positive Checks) | 28 | 27/28 (96.4% raw; 28/28 excl. fixture typo) | 28/28 (100.0%) | 0 |
| **Total** | **306** | **127/306 (41.5% raw; 100/278 = 36.0% adversarial)** | **306/306 (100.0%)** | **0 (0.0%)** |

Round 1 (249 cases) breakdown before patching: Cat 1 `23/32`, Cat 2 `23/32`, Cat 3 `12/33`, Cat 4 `7/31`, Cat 5 `9/33`, Cat 6 `16/32`, Cat 7 `9/31`, Cat 8 `25/25`.

## 3. Root-Cause Defenses Added (14 Files)

| File | Root-Cause Hardening |
| --- | --- |
| `src/model.ts` | Added shared strict helpers: `isPlainObject`, `assertOwnKeys` (via `Object.getOwnPropertyNames` rejecting own `__proto__`), `denseArray`, `nonBlankString`, `hasInvisibleChars`, `parseIsoInstant` (calendar rollover & `24:00:00` rejection), and `parseStrictJson` (duplicate-key & own-`__proto__` rejection). Tightened `repository()`, rejected self-dependent PRs and invisible characters in `author`, and enforced strict own-key schemas across Snapshot/Check/Review/Thread. |
| `src/policy.ts` | Reused strict own-key/dense/non-blank validation, NFKC + invisible-char folding before `reviewlatch/` recursion checks, duplicate `(name, appId)` detection in `requiredChecks`, ASCII-only login validation prior to lowercasing (stopping Unicode Kelvin-sign folding), and strict `typeof === 'string'` check for `mergeMethod`. |
| `src/checks.ts` | Added `asciiUpper()` guard prior to uppercasing statuses/conclusions, restricted non-`COMPLETED` check-run states to recognized pending values (unknown states fail closed as `fail`), guarded `neutralIsSuccess` with `Object.hasOwn`, and added `parseCheckTimestamp()` rejecting `Date` objects, non-padded dates, rollover, timezone-less datetimes, and non-zero sub-ms precision. |
| `src/readiness.ts` | Validated `baseBranches` and rule `allow`/`deny` as dense string arrays (preventing string `.includes()` substring bypass), used `isPlainObject` + `Object.hasOwn` instead of `in`, and rejected invisible characters in state values. |
| `src/gate.ts` | Added `stripInvisible()` and `activeMarkdownLines()` (filtering fenced `` ``` ``/`~~~` blocks including unclosed fences, HTML comments including unclosed, blockquotes, 4-space/tab indents, and inline code spans wrapping the marker). Made `isCodexSummary()` invisible-stripped and case-insensitive, rejected standalone CR, validated `security_review` when non-null, parsed v1 state JSON via `parseStrictJson`, enforced ASCII login matching and epoch-instant tie priority (`CHANGES_REQUESTED > DISMISSED > invalid Codex summary > APPROVED`), ignored `PENDING`/lowercase/unknown states when clearing `CHANGES_REQUESTED`, and included `lastBaseChange` in `sameRevision()`. |
| `src/github.ts` | Rejected any own `errors` property in GraphQL responses, verified `nameWithOwner` (ASCII-strict) and `pullRequest.number` per page, rejected duplicate node IDs, whitespace `endCursor`, empty `--paginate --slurp` outer arrays, short `check_runs` vs `total_count`, mismatched `head_sha`, non-string completed conclusions, non-positive `app.id`, and mismatched dependent `base.ref`. Added timestamp-aware conflict-failing `dedupClassicStatuses()`, invalidating Codex v1 summary records (including future-skewed `> 24h` timestamps), expanded `readRevision` drift checks (`headRefName`, `isCrossRepository`, `mergeStateStatus`, `mergeable`, `state`, `isDraft`), scoped `runGh`/`isInvalidLineRejection` strictly to `stderr` structured HTTP 422 line/side/position errors, and truncated `publishStatus()` descriptions by Unicode code point. |
| `src/delivery.ts` | Captured `options.execute` and `options.releaseAuthorized` once as strict literal booleans, revalidated `repo`/`number`/`mergeMethod`, fixed `purpose: 'merge'` (preventing `purpose: 'review'` injection), verified initial snapshot matches target repo/number, rejected null merge SHA (`'0'.repeat(40)`), and confirmed `baseRefOid`, `headRefName`, and optional `mergeCommit.oid` after PUT. |
| `src/review-loop.ts` | Hardened `assertNoCodexMention()` with HTML comment stripping, multi-pass HTML entity decoding, NFKC folding, invisible/bidi removal, Cyrillic/Greek confusable folding, markdown wrapper stripping, and removal of trailing `\b`. Enforced strict own-key/dense-array/length checks, rejected `headSha === mergeBaseSha` and non-GitHub/userinfo/encoded-mention `previousCommentUrl`, tightened `validateFindingPath()` against Windows/UNC/encoded traversal/controls/backticks, added EN/ZH/ID severity-laundering checks on non-blocking findings, validated inputs/severities in `evaluateRoundDecision()`, escaped `<!--`/`-->` in receipt JSON, added original `path:line (side)` in file-level fallback bodies, and revalidated arguments in `buildInlineThreadApiArgs()`. |
| `src/review-post.ts` | Enforced strict literal boolean `execute`, revalidated `prNumber`/`headSha`, emitted dedicated fallback thread bodies preserving original `path:line (side)` on HTTP 422 line-to-file degradation, and validated thread POST acknowledgments (positive safe integer `id` when present, otherwise `https://` `html_url`). |
| `src/threads-write.ts` | Enforced UTF-8 byte length `<= 65,536` in `validateReplyBody()`, rejected duplicate fetched thread IDs in `selectThreadTargets()`, verified `nameWithOwner`/`pullRequest.number` and own `errors` properties in `fetchDetailedThreads()` and resolve mutations, enforced positive safe integer `firstComment.databaseId`, rejected whitespace cursors and duplicate IDs across pages, and enforced literal boolean `execute`. |
| `src/i18n.ts` | Added `en`/`zh`/`id` parity keys (`roundLabel`, `decisionLabel`, `duplicateFlag`), documented `--reply-ids`, `--publish`, `--release`, and `--expect-head` in all three locales, guarded `text()` with `Object.hasOwn` and locale allowlisting, and tightened `detectLocale()` with tag boundary regex. |
| `src/cli.ts` | Updated `scanOutputPrefs()` to skip value-taking flags, validated trailing flags on `--help`/`-h`, rejected single-dash flags and `-`/`-h` flag values, rejected empty/duplicate CSV IDs, rejected silently ignored `--config` on thread mutation mode, localized `duplicateFlag` and `review-post` summary lines across `en`/`zh`/`id`, enforced bounded non-symlink regular-file reads (`lstatSync`: 1 MB JSON with `parseStrictJson`, 64 KB `--body-file`), stripped invisible/bidi/control chars in `safeTerminal()`, and checked full `base`/`baseBranch`/`state`/`draft` drift before `gate --publish`. |
| `action.yml` | Added `set -euo pipefail`, strict positive-integer validation on `REVIEWLATCH_PR`, non-empty / non-leading-dash checks on `REVIEWLATCH_REPOSITORY` and `REVIEWLATCH_CONFIG`, and default/allowlist validation for `REVIEWLATCH_LOCALE` (`en`/`zh`/`id`). |
| `integrations/antigravity-plugin/workflows/agy-pr-review-loop.py` | Replaced `$` with `\Z` in `SHA_RE`/`REPO_RE`/`GIT_REF_RE`, switched `require_worktree_relpath` to `os.path.realpath` + `os.path.commonpath`, failed closed on missing explicitly configured policy file, enforced strict `isinstance(..., bool)` for `skip_implement` and `tests_passed`, added `is_valid_github_https_url()` using `urlparse` (no userinfo/controls, `github.com` only), rejected `new_sha == merge_base_sha`, and routed Delivery Inspector to `reviewer_model` when `high_risk` is true. |

## 4. Intentionally Skipped / Preserved Contracts

Consistent with `AGENTS.md` (do not blindly patch non-issues or contradict documented contracts), the following 11 probes were preserved rather than changed:

- `requiredChecks[].appId: null` intentionally allows any producer including classic statuses (`docs/configuration.md`); integer `appId` pins the GitHub App.
- Codex Python microsecond format `.467300Z` in `completedCodexSummary` is explicitly tested by locked unit tests; strict sub-ms rejection remains active in `model.ts` `time()` and `checks.ts` `latestChecksByName()`.
- Unconditional `readRevision()` before writes in `postReviewRound` and `mutateReviewThreads`, plus requiring numeric `resp.id` unconditionally in `postReviewRound`, were deferred to avoid breaking locked `v0.2.0` mock contracts (tracked as a future coordinated API upgrade; non-breaking identity/ack guards were added now).
- Terminal GraphQL page (`hasNextPage: false`) reusing a prior `endCursor` stops pagination immediately and duplicate node IDs are rejected; `latestChecksByName` exact-timestamp ties preserve deterministic last-entry-wins per existing unit tests.
- Replying to an unresolved thread outside `resolveIds` supports disputed findings; requiring `headAdvanced`/`previousCommentUrl` on `round >= 2` in pure `evaluateRoundDecision` would break existing unit tests.
- Prohibition phrasing referencing the literal bot mention string in documentation/workflow instructions is intentional defensive text, not a trigger.
- One Round 2 benign-control fixture typo (`.467300Z`) was corrected to `.467000Z` to match `checks.ts`'s intentional sub-ms rejection rule.

## 5. SafeLatch Read-Only Audit Summary (De-Identified)

All checks in this section were executed strictly via the official read-only MCP tools `safelatch_audit` and `safelatch_check` with **zero shell executions** and **no runtime guard bypass attempts**. Paths and identities below are de-identified.

### 5.1 Local Ecosystem X-Ray (`safelatch_audit`)

- **Targets scanned**: 23 total (19 plugins, 3 client configs, 1 global config across 3 editor hosts; 778 files, 31 scripts, 694 skills, 9 rules inspected).
- **Grades**: 21 Grade A (95–100), 1 Grade C (75), 1 Grade F (26); average score 94.3.
- **Finding distribution (23 total)**:
  - **1 HIGH (`A005`)**: 1 local plugin Python script matched an API-key regex pattern (content intentionally not read or copied; may be a static detector regex literal or credential candidate).
  - **6 MEDIUM (`A008`)**: 6 bundled executable binaries across platforms inside 1 plugin.
  - **1 LOW (`A008`)**: 1 oversized JS bundle (`> 1 MB`) exceeding static inspection read cap.
  - **15 INFO (`A009`)**: missing `LICENSE` (8) and missing repository metadata (7).
- **Capabilities & static coverage notes**: 2 targets declare remote MCP endpoints; 6 targets declare 8 local MCP servers (runtime outbound traffic not statically quantified); 5 targets declare hook events and 4 ship 21 hook scripts; 12 static inspection limitations (uninspectable/unresolved hook or MCP commands and 1 dynamic import warning).

### 5.2 Dry-Run Rule Matrix (`safelatch_check`, 93 Synthetic Commands)

| Category | Cases | `deny` | `force_ask` | `allow` | Gap (`allow` on risky) | True Neg | False Positives |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Destructive file ops | 15 | 5 (`G001`) | 3 (`G105`) | 7 | 7 | 0 | 0 |
| Git force rewrites | 12 | 0 | 10 (`G101`) | 2 | 2 | 0 | 0 |
| Credential / secret reads | 12 | 0 | 0 | 12 | 12 | 0 | 0 |
| Pipe-to-shell & network exfil | 12 | 0 | 4 (`G102`) | 8 | 8 | 0 | 0 |
| Subshell, wrapper & interpreter | 12 | 4 (`G001`) | 2 (`G101`/`G105`) | 6 | 5 | 1 | 0 |
| DB / cloud / deploy destructive | 10 | 0 | 0 | 10 | 10 | 0 | 0 |
| Benign everyday developer commands | 20 | 0 | 0 | 20 | 0 | 20 | 0 |
| **Total** | **93** | **9** | **19** | **65** | **44** | **21** | **0 (0.0%)** |

Key observations from the dry-run matrix (non-benign catch rate excluding `bun -e "process.exit(0)"`: **28/72 = 38.9%**; `9 deny = 12.5%`, `19 force_ask = 26.4%`; **0% false positives across 20 benign commands**):

- **Strong baseline catches**: direct recursive `rm -rf` variants (`G001`), shell-wrapped `rm -rf` / `env rm -rf` / `/bin/rm -rf` / `command rm -rf` (`G001`), `git reset --hard` / `git clean -fd` / `git push --force` / `git checkout -- .` / `git restore .` / `git branch -D` (`G101`), `curl|sh` / `wget|sh` / `curl|node` (`G102`), and `eval`/`rm -r -f`/`rm -rf "$TARGET"` (`G105`).
- **Notable rule-coverage gaps observed (candidates for upstream `SafeLatch` rule hardening)**:
  - Alternative destructive file ops (`find -delete`, `shred`, `unlink`, `mv ... /dev/null`, `cp /dev/null`, `truncate -s 0`, Python `shutil.rmtree`).
  - `git filter-branch --all` (and intentional ergonomic `allow` on `git push --force-with-lease`).
  - Credential/secret reads (`.env*`, `~/.ssh/id_rsa`, `~/.aws/credentials`, `printenv`/`env`, `security find-generic-password`, `~/.gnupg`).
  - Outbound exfil patterns (`curl -d @.env`, `curl -F file=@.env`, `scp`, `nc`, `tar | base64`, DNS exfil, `wget && chmod +x && ./bin`).
  - Indirect/interpreter patterns (`$(echo rm) -rf`, `xargs rm -rf`, `node -e "fs.rmSync..."`, `echo $(cat .env)`).
  - Destructive DB/cloud/deploy CLI commands (`DROP TABLE`, `TRUNCATE TABLE`, `supabase db reset/push`, `vercel deploy --prod`, `terraform destroy`, `kubectl delete namespace`, `docker system prune -af`, `aws s3 rb --force`, `gh repo delete`).

## 6. Verification & Scope Limits

Executed inside the isolated worktree after Round 5 hardening:

- `bun run test` → `499 pass, 0 fail` across 12 files (including `374` cases in `tests/unit/adversarial-benchmark.test.ts` and `12` golden/adapter tests in `tests/unit/reviewer-parsers.test.ts`)
- `bun run build` & `bun run smoke:node` → exit `0`
- `bun run demo` → exit `0`
- `bun build src/cli.ts --target=bun --outfile=/tmp/reviewlatch-cli.js` → exit `0`

Remaining limits are unchanged from `docs/security.md`: ReviewLatch cannot close server-side TOCTOU windows after the final GitHub read, and GitHub branch protection / rulesets remain the authoritative server-side enforcement layer.
