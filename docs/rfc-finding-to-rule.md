<!-- 檔案用途：「Review 糾正 → 確定性規則」自動沉澱閉環設計 RFC（對應 #41）；所在層：設計文件；主要關聯：TECHNICAL.md、scripts/finding-to-rule.mjs、tests/unit/finding-to-rule.test.ts、docs/security.md、docs/agent-workflow.md。 -->
# RFC: Recurring Review Finding → Deterministic Rule Compiler

- **Status**: Phase 1 & Phase 2 Implemented (standalone zero-dependency proposal compiler, `--from-gh-reviews` offline review/audit-history ingestion, and built-in deterministic detectors; pure core untouched)
- **Tracking issue**: [#41](https://github.com/sunpochin/reviewlatch/issues/41)
- **Implementation**: `scripts/finding-to-rule.mjs`, `tests/unit/finding-to-rule.test.ts`
- **Trust-boundary classification**: Proposal-only offline tooling. Generated rule stubs require human review before adoption and are never auto-committed or auto-enabled as blocking checks.

> All repositories, pull request identifiers, rule keys, paths, and review findings in this document are fictitious synthetic examples.

## 1. Motivation: The Inverted Pyramid of Agent Guardrails

Coding agents read prose instructions (`AGENTS.md`, `CLAUDE.md`, pull-request review comments) at the start of a task, but prose reliability degrades over long context windows, multi-round repair loops, and session handoffs:

1. **Attention dilution**: As a repository accumulates dozens of prose rules in Markdown, adherence drops on subtle mechanical invariants (such as banning unsafe type casts, bounding file reads with `O_NOFOLLOW`, or blocking accidental bot slash triggers).
2. **Repeated review tax**: Human maintainers and AI reviewers spend tokens and review rounds repeating identical corrections across pull requests without permanently closing the failure class.
3. **Opaque check failures**: Even when teams add ad-hoc lint checks, terse errors like `Assertion failed` tell an agent *what* broke without explaining *how* to fix it safely.

Inspired by Lauren Tan's `pstack` harness architecture and OpenAI's Codex Harness Engineering guidelines, ReviewLatch models agent guardrails as an **inverted pyramid**:

| Layer | Representation | Context Cost | Determinism | Best Role |
| --- | --- | --- | --- | --- |
| Top (broadest, most fragile) | Prose instructions (`AGENTS.md`, PR comments) | Paid on every turn | Probabilistic | Architecture intent, novel trade-offs, first-time feedback |
| Middle (signal filter) | Normalized recurring findings (`distinctPrCount >= 2`) | Offline batch JSON | Deterministic grouping | Separating cross-PR patterns from one-off PR noise |
| Base (narrowest, strongest) | Executable checks (`eslint-rule`, `contract-test`, `cli-check`) + agent remediation messages | Zero until violated | 100% deterministic | Mechanical invariants with concrete repair instructions |

```mermaid
flowchart TD
  A["PR Review Findings (Prose Corrections)"] --> B["Normalized Finding Bundle (schemaVersion: 1)"]
  B --> C["scripts/finding-to-rule.mjs (Pure Offline Grouping)"]
  C -->|"distinctPrCount < minCount (or same-PR repeat)"| D["Skipped (No Rule Bloat)"]
  C -->|"distinctPrCount >= minCount (default: 2)"| E["Deterministic Proposal Stubs + Remediation Guidance"]
  E --> F{"Mandatory Human Trust Gate"}
  F -->|"Rejected / Refined"| D
  F -->|"Human completes predicate & approves PR"| G["Blocking ESLint Rule / Contract Test / CLI Check"]
```

## 2. Finding Taxonomy, Input Schema, and Recurrence Threshold

### 2.1 Strict Input Bundle (`schemaVersion: 1`)

`scripts/finding-to-rule.mjs` consumes a bounded regular JSON file (`<= 1,048,576` bytes) validated with a bounded `readSync` loop (`maxBytes + 1`, `O_NOFOLLOW | O_NONBLOCK`, strict UTF-8 decoding), a single-pass duplicate-key / `__proto__` / depth (`<= 64`) detector (`parseStrictJson`), and strict own-key allowlists (`assertOwnKeys`):

```json
{
  "schemaVersion": 1,
  "repository": "acme-synth/demo-app",
  "findings": [
    {
      "prId": "#101",
      "ruleKey": "require-bounded-file-read",
      "targetKind": "cli-check",
      "severity": "P1",
      "category": "io-safety",
      "title": "Unbounded readFileSync without symlink and byte-limit guard",
      "remediation": "Check lstatSync(path) to reject symlinks and files exceeding MAX_BYTES, then open with O_NOFOLLOW before reading.",
      "patternHint": "readFileSync(",
      "filePath": "src/loader.ts"
    },
    {
      "prId": "#108",
      "ruleKey": "require-bounded-file-read",
      "targetKind": "cli-check",
      "severity": "P1",
      "category": "io-safety",
      "title": "Unbounded readFileSync without symlink and byte-limit guard",
      "remediation": "Check lstatSync(path) to reject symlinks and files exceeding MAX_BYTES, then open with O_NOFOLLOW before reading.",
      "patternHint": "readFileSync(",
      "filePath": "src/config-reader.ts"
    }
  ]
}
```

### 2.2 Field Validation Contracts

| Field | Required | Validation Rule | Security / Determinism Rationale |
| --- | --- | --- | --- |
| `schemaVersion` | Yes | Exact integer `1` | Explicit schema evolution; unknown versions fail closed |
| `repository` | No | Canonical ASCII `owner/repo` (supports EMU `_` owners and leading `.`/`_` repo names while rejecting `.`, `..`, and `.git`) | Binds bare `#N` / `PR-N` references to a single canonical repository |
| `findings` | Yes | Dense array (`<= 10,000` records, no sparse holes) | Blocks sparse-array `map`/`every` bypasses and memory abuse |
| `finding.prId` | Yes | Positive-integer PR ref (`"101"`, `"#101"`, `"PR-101"`, or `"owner/repo#101"`), no leading zeros, no control/ignorable chars | When `repository` is set, all forms fold to `<repo>#<n>` and conflicting repos fail closed; when `repository` is omitted, mixing bare `#N` with `owner/repo#N` or mixing multiple repos fails closed so one PR can never count twice |
| `finding.ruleKey` | Yes | `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, length `3..64`, not reserved (`prototype`, `constructor`, `tostring`, `valueof`) | Eliminates `../` path traversal, extension spoofing, uppercase collisions, and prototype keys |
| `finding.targetKind` | Yes | `'eslint-rule' \| 'contract-test' \| 'cli-check'` | Closed allowlist of deterministic check shapes |
| `finding.severity` | No | `'P0' \| 'P1' \| 'P2'` (default `'P1'`) | Orders canonical summary selection (`P0` precedes `P1` precedes `P2`) |
| `finding.category` | No | `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, length `2..48` (default `'general'`) | Machine-sortable taxonomy tag (`type-safety`, `io-safety`, `trust-boundary`, `bot-hygiene`) |
| `finding.title` | Yes | Non-blank `1..200` Unicode code points; `\n` allowed; any `\r` (including `\r\n`), C0/C1 controls, and Unicode Default_Ignorable / format / bidi / filler chars rejected (`--from-gh-reviews` normalizes `\r\n` -> `\n` and `\t` -> `' '` while still rejecting bare `\r`) | Summarizes *what* invariant failed without terminal, Tag-smuggling, lone-surrogate truncation, or Trojan Source spoofing |
| `finding.remediation` | Yes | Non-blank `1..600` Unicode code points; `\n` allowed; any `\r` (including `\r\n`), C0/C1 controls, and Unicode Default_Ignorable / format / bidi / filler chars rejected | Instructs the coding agent *how* to fix the violation and *why* |
| `finding.patternHint` | No | Non-blank `1..200` chars; same control/ignorable rejection | Inert hint for human rule authors; never passed to `eval` or `new RegExp` |
| `finding.filePath` | No | Relative POSIX path `1..240` chars; no leading `/`, `..` segments, `\`, `\n`, controls, or ignorables | Records historical violation sites without path traversal |

### 2.3 Distinct-PR Recurrence Grouping & Order Independence

1. **Grouping key**: `(ruleKey, targetKind)`. The same `ruleKey` targeting two different check layers remains cleanly separated.
2. **Same-PR deduplication**: Multiple findings within the same pull request count as **1** distinct PR occurrence (`distinctPrIds` records up to `50` PR references sorted numerically by `(repoLower, BigInt(prNumber))` while `distinctPrCount` tracks the exact total). When `distinctPrCount < minCount`, `reason` is `"single_pr_repeat"` strictly when `distinctPrCount === 1 && totalOccurrences >= minCount`, and `"below_min_count"` otherwise (for example, `2` distinct PRs under `--min-count 3`).
3. **Total-order canonicalization**: Within each group, member records are sorted by severity rank (`P0` < `P1` < `P2`), numeric `canonicalPrKey`, and a complete chain of UTF-16 code-unit tie-breakers (`category`, `title`, `remediation`, `filePath`, `patternHint`, `prId`) rather than host-dependent `localeCompare`. Permuting the input `findings` array yields **byte-identical** JSON and file outputs.

## 3. Emitted Rule Targets, 6-Locale Parity, and Agent Remediation Contract

Every promoted check embeds a frozen metadata record `RULE_SPEC` and surfaces **agent-actionable remediation guidance** (`remediation`) directly in its failure output, while all user-facing CLI text supports ReviewLatch's six locales (`en`, `zh`, `id`, `ja`, `ko`, `es`):

1. **`eslint-rule` (`<ruleKey>.eslint-rule.mjs`)**:
   - Zero-dependency flat-config ESLint rule module exporting `RULE_SPEC`, `eslintRule`, `flatConfigPlugin`, and `default`.
   - `eslintRule.meta.messages.violation` includes `[<ruleKey>] <title> | Remediation: <remediation>` with consecutive braces escaped (`{` before `{` -> `{ `, `}` before `}` -> `} `) so neither `{{placeholder}}` nor `{{{triple}}}` leaves any `{{` or `}}` sequence inside ESLint.
   - `create(context)` ships an inert visitor scaffold with `reportViolation(context, node)` ready for human AST predicate wiring.
2. **`contract-test` (`<ruleKey>.contract.test.mjs`)**:
   - Zero-dependency ESM test using built-in `node:test` and `node:assert/strict` (runnable under both `node --test` and `bun test`).
   - Exports `formatAgentRemediation(locations)` and `evaluateContract(candidates)` so contract failures output exact repair instructions alongside offending file/line locations.
   - Registers its default test case with `{ todo: true }` so an unreviewed stub never claims false green coverage before a human implements the check predicate.
3. **`cli-check` (`<ruleKey>.cli-check.mjs`)**:
   - Zero-dependency Node/Bun script exporting `runCliCheck(options = {}, write = console.log)` where `options` accepts `{ configured, violations, locale }`.
   - **Fail-closed unconfigured default & gated execution**: `PROPOSAL_CONFIGURED` starts as `false`, CLI argv validation rejects unknown `-*`/`--*` flags with exit code `2` (supporting `--locale en|zh|id|ja|ko|es`), and `detectViolations(...)` is gated behind `PROPOSAL_CONFIGURED ? detectViolations(...) : []`. Running an unreviewed stub directly never walks arbitrary filesystem paths and exits `1` with `"status": "unconfigured_proposal"`, `"actionRequired": "configure_detector"`, and a localized `nextStep` message rather than silently exiting `0`.
   - Once human-reviewed and configured (`configured: true`), exits `0` (`"status": "pass"`) when `violations` is empty, exits `1` (`"status": "fail"`) with structured JSON remediation guidance when violations are found, and exits `2` fail-closed on invalid CLI flags, symbolic links, or files exceeding `1,048,576` bytes.

## 4. Trust Boundary & Architectural Invariants

- **Proposals, never auto-enforcement**: Review comments on pull requests can be authored by external contributors or compromised bots. Automatically compiling review comments into active CI scripts or auto-committing generated code would turn PR comments into a remote code execution vector. `scripts/finding-to-rule.mjs` therefore defaults to stdout JSON dry-run, rejects mutation flags such as `--execute` or `--commit`, writes mode `0o600` (non-executable) files only when `--out-dir` is explicitly supplied, and requires a human-reviewed PR to wire and enable any rule.
- **Pure core untouched**: None of ReviewLatch's pure decision modules (`src/index.ts`, `src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/review-loop.ts`, `src/history.ts`) are modified or coupled to filesystem rule generation.
- **Zero dependencies, zero subprocesses, zero network**: `scripts/finding-to-rule.mjs` imports only `node:fs`, `node:path`, and `node:url`. It performs no `child_process` calls and no network I/O.

## 5. Safe Template Serialization & Injection Defense

Because `title`, `remediation`, and `patternHint` originate from untrusted review text, code generation enforces three defense-in-depth layers:

1. **Input rejection (fail closed)**:
   - `lstatSync` + `O_NOFOLLOW | O_NONBLOCK` + `fstatSync` + bounded `readSync` (`maxBytes + 1`) rejects symbolic links, FIFOs/devices, malformed UTF-8, and inputs exceeding `1,048,576` bytes (including files concurrently appended after `fstatSync`).
   - `parseStrictJson` rejects duplicate JSON keys, own `"__proto__"` keys, and nesting deeper than `64` levels (`MAX_JSON_DEPTH`) with `InputError` before `JSON.parse`.
   - Unicode `/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0\u17b4\u17b5]/u` blocks Tag-block ASCII smuggling (`U+E0000`–`U+E007F`), variation selectors (`U+FE00`–`U+FE0F`, `U+E0100`–`U+E01EF`), bidi overrides/isolates (`U+202A`–`U+202E`, `U+2066`–`U+2069`, `U+061C`), zero-width/filler characters (`U+034F`, `U+180E`, `U+200B`–`U+200F`, Hangul/Khmer fillers), private-use/lone-surrogate code units, and `U+2028`/`U+2029`, alongside bare `\r` and C0/C1 control codes.
2. **Data-only codegen (`serializeInertJson`)**:
   - Untrusted prose is **never** interpolated into JS comments (`// ...`, `/* ... */`), template literals (`` `...` ``), identifiers, or `RegExp` constructors. File headers interpolate only the validated `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` `ruleKey` and closed-enum `targetKind`.
   - All finding metadata is serialized through `JSON.stringify` and then post-escaped so `` ` `` (`\u0060`), `$` (`\u0024`), `<` (`\u003c`), `>` (`\u003e`), `/*` (`\u002f*`), `*/` (`*\u002f`), `\u2028`, and `\u2029` never appear as raw token sequences in emitted source files while decoding to the exact original strings at runtime.
3. **Pre-validated staging, per-file atomic `renameSync`, and output directory containment (`--out-dir`)**:
   - Pre-renders and byte-checks every stub (`<= 262,144` bytes) and bounded `proposals.manifest.json` (`<= 1,048,576` bytes, capping `skipped` at `200` entries with `skippedOmittedCount`) in memory and pre-checks all target paths via bounded `O_NOFOLLOW | O_NONBLOCK` file-descriptor reads (`readBoundedRegularFile`, failing closed if an existing stub exceeds `262,144` bytes) before opening any temporary file, refusing to overwrite an already-configured stub (`PROPOSAL_CONFIGURED = true`) unless `--overwrite-configured` is explicitly supplied.
   - Rejects symbolic-link, non-owner (`uid !== process.getuid()`), or group/world-writable (`mode & 0o022`) output directories, verifies `statSync(realOutDir)` matches `(dev, ino)` of `lstatSync(outDir)`, writes each file to a fresh exclusive `0o600` temp descriptor (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`), re-verifies that the destination path has not been swapped to a symlink, multi-hardlink (`nlink > 1`), oversize file, or newly configured stub, and replaces each file atomically via `renameSync` (noting that full multi-file transactionality across sudden `ENOSPC` mid-batch or kernel-level directory-fd `openat` remains outside Node's portable `node:fs` surface).

## 6. CLI Usage, Phase 2 Review Ingestion & Built-in Detectors, and Honest Boundaries

```bash
# Dry-run (default): emit deterministic JSON proposal bundle to stdout, zero disk writes
node scripts/finding-to-rule.mjs --input examples-or-exported-findings.json

# Phase 2: Ingest exported GitHub PR review / inline comment / audit-history JSON directly
node scripts/finding-to-rule.mjs --input gh-reviews.json --from-gh-reviews --repo acme-synth/demo-app

# Localized help and summary messages (en | zh | id | ja | ko | es)
node scripts/finding-to-rule.mjs --help --locale zh
node scripts/finding-to-rule.mjs --input findings.json --min-count 3 --format json --locale ja

# Write mode 0600 proposal stubs + manifest into an explicit non-symlink directory
node scripts/finding-to-rule.mjs --input findings.json --format files --out-dir ./tmp-rule-proposals
```

**Phase 2 capabilities & remaining human-review boundaries**:

- **Offline GitHub review & `audit-history` ingestion (`--from-gh-reviews`)**: `ingestGitHubReviewsToBundle` normalizes `\r\n` to `\n` and `\t` to `' '` (while rejecting bare `\r` and Unicode bidi/ignorable characters), strictly accepts only HTTPS `github.com/<owner>/<repo>/pull/<n>` and `api.github.com/repos/<owner>/<repo>/pulls/<n>` PR URLs (rejecting non-GitHub hosts, userinfo/ports, and standalone `/issues/<n>` URLs while preserving `<owner>/<repo>#<n>` provenance so cross-repo PRs never conflate), combines coexisting `reviews` and `comments` arrays under `MAX_FINDINGS_COUNT`, truncates prose by full Unicode code points, pins built-in rule metadata (`title`, `remediation`, `severity`) to `REVIEW_HEURISTIC_RULES` so untrusted `[rule:<builtin>]` comments cannot hijack remediation text, and emits validated `schemaVersion: 1` bundles without live network/subprocess calls.
- **Built-in working detectors with mandatory human enablement & lexical/FS hardening**: Promoted `cli-check` stubs for `no-ts-type-assertion`, `no-bot-mention`, and `require-navigation-header` ship zero-dependency `detectViolations(targetPaths)` scanners (`HAS_BUILTIN_DETECTOR = true`) backed by `O_NOFOLLOW | O_NONBLOCK` bounded reads (`<= 1,048,576` bytes, failing closed on symlinks and oversize files), token-aware JS/TS lexing (catching `export const`/`export default` assertions, block-comment-adjacent `raw/*c*/as T`, template `${raw as T}` expressions, post-regex `/'/` assertions, and `as (...)`/`as {...}`/`as [...]` types while permitting `import`/`export` specifier aliases and `as const`), and ANSI/control/bidi/Tag-stripped snippets. Notice that token-based scanning remains a lightweight heuristic rather than a full TypeScript typechecker (`tsc` / `@typescript-eslint`), so stubs still default `PROPOSAL_CONFIGURED = false` on disk until human review enables enforcement.
