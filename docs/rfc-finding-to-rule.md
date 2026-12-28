<!-- 檔案用途：「Review 糾正 → 確定性規則」自動沉澱閉環設計 RFC（對應 #41）；所在層：設計文件；主要關聯：scripts/finding-to-rule.mjs、tests/unit/finding-to-rule.test.ts、docs/security.md、docs/agent-workflow.md。 -->
# RFC: Recurring Review Finding → Deterministic Rule Compiler

- **Status**: Phase 1 Implemented (standalone zero-dependency proposal compiler; pure core untouched)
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

`scripts/finding-to-rule.mjs` consumes a bounded regular JSON file (`<= 1,048,576` bytes) validated with a single-pass duplicate-key and `__proto__` detector (`parseStrictJson`) plus strict own-key allowlists (`assertOwnKeys`):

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
| `repository` | No | Canonical ASCII `owner/repo` | Enables canonical cross-format `prId` normalization |
| `findings` | Yes | Dense array (`<= 10,000` records, no sparse holes) | Blocks sparse-array `map`/`every` bypasses and memory abuse |
| `finding.prId` | Yes | Positive-integer PR ref (`"101"`, `"#101"`, `"PR-101"`, or `"owner/repo#101"` matching `repository` when set), no leading zeros, no control/invisible chars | Normalized case-insensitively (`101`, `#101`, `pr-101`, and `ACME-SYNTH/DEMO-APP#101` map to one canonical PR key; `0101` and conflicting repos fail closed) |
| `finding.ruleKey` | Yes | `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, length `3..64`, not reserved (`prototype`, `constructor`, `tostring`, `valueof`) | Eliminates `../` path traversal, extension spoofing, uppercase collisions, and prototype keys |
| `finding.targetKind` | Yes | `'eslint-rule' \| 'contract-test' \| 'cli-check'` | Closed allowlist of deterministic check shapes |
| `finding.severity` | No | `'P0' \| 'P1' \| 'P2'` (default `'P1'`) | Orders canonical summary selection (`P0` precedes `P1` precedes `P2`) |
| `finding.category` | No | `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, length `2..48` (default `'general'`) | Machine-sortable taxonomy tag (`type-safety`, `io-safety`, `trust-boundary`, `bot-hygiene`) |
| `finding.title` | Yes | Non-blank `1..200` chars; `\n` allowed; bare `\r`, C0/C1 controls, and bidi/invisible chars rejected | Summarizes *what* invariant failed without terminal or Trojan Source spoofing |
| `finding.remediation` | Yes | Non-blank `1..600` chars; `\n` allowed; bare `\r`, C0/C1 controls, and bidi/invisible chars rejected | Instructs the coding agent *how* to fix the violation and *why* |
| `finding.patternHint` | No | Non-blank `1..200` chars; same control/bidi rejection | Inert hint for human rule authors; never passed to `eval` or `new RegExp` |
| `finding.filePath` | No | Relative POSIX path `1..240` chars; no leading `/`, `..` segments, `\`, `\n`, controls, or invisibles | Records historical violation sites without path traversal |

### 2.3 Distinct-PR Recurrence Grouping & Order Independence

1. **Grouping key**: `(ruleKey, targetKind)`. The same `ruleKey` targeting two different check layers remains cleanly separated.
2. **Same-PR deduplication**: Multiple findings within the same pull request count as **1** distinct PR occurrence. A noisy PR with five inline comments on the same anti-pattern yields `totalOccurrences: 5, distinctPrCount: 1` and is skipped with `reason: "single_pr_repeat"` when `--min-count` is `2`.
3. **Order-independent canonicalization**: Within each group, member records are sorted by severity rank (`P0` < `P1` < `P2`) and deterministic UTF-16 code-unit tie-breakers (`canonicalPrKey`, `title`, `remediation`, `filePath`, `patternHint`) rather than host-dependent `localeCompare`. Permuting the input `findings` array yields **byte-identical** JSON and file outputs.

## 3. Emitted Rule Targets & Agent Remediation Contract

Every promoted check embeds a frozen metadata record `RULE_SPEC` and surfaces **agent-actionable remediation guidance** (`remediation`) directly in its failure output:

1. **`eslint-rule` (`<ruleKey>.eslint-rule.mjs`)**:
   - Zero-dependency flat-config ESLint rule module exporting `RULE_SPEC`, `eslintRule`, `flatConfigPlugin`, and `default`.
   - `eslintRule.meta.messages.violation` includes `[<ruleKey>] <title> | Remediation: <remediation>` with ESLint `{{` / `}}` placeholders escaped (`{ {` / `} }`), ensuring untrusted finding prose cannot trigger missing-placeholder runtime errors inside ESLint.
   - `create(context)` ships an inert visitor scaffold with `reportViolation(context, node)` ready for human AST predicate wiring.
2. **`contract-test` (`<ruleKey>.contract.test.mjs`)**:
   - Zero-dependency ESM test using built-in `node:test` and `node:assert/strict` (runnable under both `node --test` and `bun test`).
   - Exports `formatAgentRemediation(locations)` and `evaluateContract(candidates)` so contract failures output exact repair instructions alongside offending file/line locations.
   - Registers its default test case with `{ todo: true }` so an unreviewed stub never claims false green coverage before a human implements the check predicate.
3. **`cli-check` (`<ruleKey>.cli-check.mjs`)**:
   - Zero-dependency Node/Bun script exporting `runCliCheck({ configured, violations }, write)`.
   - **Fail-closed unconfigured default**: `PROPOSAL_CONFIGURED` starts as `false`. Running an unreviewed stub directly exits `1` with `"status": "unconfigured_proposal"` rather than silently exiting `0`.
   - Once human-reviewed and configured (`configured: true`), exits `0` (`"status": "pass"`) when `violations` is empty and exits `1` (`"status": "fail"`) with structured JSON remediation guidance when violations are found.

## 4. Trust Boundary & Architectural Invariants

- **Proposals, never auto-enforcement**: Review comments on pull requests can be authored by external contributors or compromised bots. Automatically compiling review comments into active CI scripts or auto-committing generated code would turn PR comments into a remote code execution vector. `scripts/finding-to-rule.mjs` therefore defaults to stdout JSON dry-run, rejects mutation flags such as `--execute` or `--commit`, writes mode `0o600` (non-executable) files only when `--out-dir` is explicitly supplied, and requires a human-reviewed PR to wire and enable any rule.
- **Pure core untouched**: None of ReviewLatch's pure decision modules (`src/index.ts`, `src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/review-loop.ts`, `src/history.ts`) are modified or coupled to filesystem rule generation.
- **Zero dependencies, zero subprocesses, zero network**: `scripts/finding-to-rule.mjs` imports only `node:fs`, `node:path`, and `node:url`. It performs no `child_process` calls and no network I/O.

## 5. Safe Template Serialization & Injection Defense

Because `title`, `remediation`, and `patternHint` originate from untrusted review text, code generation enforces three defense-in-depth layers:

1. **Input rejection (fail closed)**:
   - `lstatSync` + `O_NOFOLLOW` + `fstatSync` rejects symbolic links, FIFOs/devices, and inputs larger than `1,048,576` bytes.
   - `parseStrictJson` rejects duplicate JSON keys and own `"__proto__"` keys at every nesting depth before `JSON.parse`.
   - Bidi overrides/isolates (`U+202A`–`U+202E`, `U+2066`–`U+2069`, `U+061C`), zero-width/format characters (`U+00AD`, `U+200B`–`U+200F`, `U+2060`–`U+206F`, `U+FEFF`), JS line separators (`U+2028`, `U+2029`), bare `\r`, and C0/C1 control codes are rejected with `InputError`.
2. **Data-only codegen (`serializeInertJson`)**:
   - Untrusted prose is **never** interpolated into JS comments (`// ...`, `/* ... */`), template literals (`` `...` ``), identifiers, or `RegExp` constructors. File headers interpolate only the validated `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` `ruleKey` and closed-enum `targetKind`.
   - All finding metadata is serialized through `JSON.stringify` and then post-escaped so `` ` `` (`\u0060`), `$` (`\u0024`), `<` (`\u003c`), `>` (`\u003e`), `/*` (`\u002f*`), `*/` (`*\u002f`), `\u2028`, and `\u2029` never appear as raw token sequences in emitted source files while decoding to the exact original strings at runtime.
3. **Output directory containment (`--out-dir`)**:
   - Rejects symbolic-link output directories (`lstatSync(outDir).isSymbolicLink()`), validates generated filenames against `/^[a-z0-9]+(?:-[a-z0-9]+)*\.(?:eslint-rule\.mjs|contract\.test\.mjs|cli-check\.mjs)$/` (plus `proposals.manifest.json`), checks `realpathSync(dirname(target)) === realpathSync(outDir)`, and opens each file with `O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW` (`0o600`).

## 6. CLI Usage & Honest Phase 1 Limitations

```bash
# Dry-run (default): emit deterministic JSON proposal bundle to stdout, zero disk writes
node scripts/finding-to-rule.mjs --input examples-or-exported-findings.json

# Custom recurrence threshold (require >= 3 distinct PRs before proposing promotion)
node scripts/finding-to-rule.mjs --input findings.json --min-count 3 --format json

# Write mode 0600 proposal stubs + manifest into an explicit non-symlink directory
node scripts/finding-to-rule.mjs --input findings.json --format files --out-dir ./tmp-rule-proposals
```

**Phase 1 limitations & Phase 2 directions**:

- **Normalized input boundary**: Phase 1 consumes normalized `schemaVersion: 1` finding bundles rather than scraping free-form GitHub review prose directly via `gh api`. A future read-only exporter can extract structured finding records from resolved review threads and `agy-review-state:v1` receipts without touching pure-core decision logic.
- **Predicate completion remains human-authored**: Generated stubs intentionally ship inert/fail-closed detection predicates (`TODO` AST hook, `{ todo: true }` test, `PROPOSAL_CONFIGURED = false`) so human reviewers author and verify the exact AST/regex check before turning a proposal into a blocking gate.
