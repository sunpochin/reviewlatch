<!-- 檔案用途：人類貢獻者指南與快速上手；所在層：根目錄；主要關聯：AGENTS.md、TECHNICAL.md、tests/。 -->
# Contributing to ReviewLatch

Thank you for helping tighten the last mile of AI-assisted delivery! ReviewLatch has **zero runtime or dev dependencies**, requires **no GitHub token** for unit tests, and runs its full 420+ test suite in under 1 second.

## 15-Minute Quick Start

1. Install [Bun](https://bun.sh/) `>=1.4.2` (and optionally Node.js `>=18` to test the `npx` bundle).
2. Fork and clone the repository, then run:
   ```sh
   bun run test
   bun run demo
   bun run smoke:node
   ```
3. Read [TECHNICAL.md](TECHNICAL.md) and only the module area you are changing.

## Core Architecture Rules (Must Keep)

- **Three-layer isolation**:
  - **Pure decision core** (`src/index.ts`, `src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/review-loop.ts`, `src/history.ts`): zero I/O, zero `Bun.*`, zero `process.*`, zero `fetch` / `spawnSync` (enforced mechanically by `tests/unit/history-and-contracts.test.ts`).
  - **GitHub read adapter** (`src/github.ts`): invokes `gh api` with argv arrays only (never shell strings), paginates completely, and fails closed on missing/ambiguous evidence.
  - **Explicit writes & CLI** (`src/delivery.ts`, `src/review-post.ts`, `src/threads-write.ts`, `src/cli.ts`, `src/bin.ts`): dry-run by default; mutations require explicit flags (`--execute`, `--publish`, `--expect-head`).
- **Synthetic test data only**: Never copy real private repos, PRs, operational IDs, or credentials into tests or fixtures. Use `example/project`, `author-example`, `reviewer-example`, and mocked `Runner` callbacks.
- **Six-locale CLI parity**: Any user-facing message key added to `src/i18n.ts` must include `en`, `zh`, `id`, `ja`, `ko`, and `es`.
- **Navigation header**: Human-maintained source, doc, and issue-template files include a brief header comment containing `檔案用途：` in lines 1–5 (verified for `src/*.ts`, `docs/*.md`, root markdown docs, and `assets/hero-latch-flow.svg` by `tests/unit/history-and-contracts.test.ts`).

## High-Impact Ways to Contribute (Great First PRs)

1. **AI Reviewer Summary Parsers**: Extend `src/gate.ts` / `src/policy.ts` to recognize **CodeRabbit**, **Gemini Code Assist**, **Claude Code Review**, or **GitHub Copilot** exact-commit markers with strict fail-closed spoofing guards.
2. **CLI Locales (`src/i18n.ts`)**: Add additional community translations beyond `en`, `zh`, `id`, `ja`, `ko`, and `es`.
3. **Output Formats (`src/cli.ts`)**: Add `--format markdown` (for `$GITHUB_STEP_SUMMARY`) or SARIF output without breaking `--json` schema `1`.
4. **Adversarial Bypass Challenge**: Try to break the pure decision core with a new purely synthetic exploit vector in `tests/unit/adversarial-benchmark.test.ts` — use the [Adversarial Bypass Challenge](.github/ISSUE_TEMPLATE/adversarial-bypass-challenge.yml) issue form or open a PR with the failing test case.

## AI-Assisted Contributions

**AI-assisted PRs must be disclosed, verified locally, and scoped to an agreed issue.**

- Disclose which AI tools or models were used in your PR description.
- Run `bun run test` and `bun run smoke:node` locally on your final commit and include the exact command results (never submit unverified generated code).
- Keep changes tightly scoped to an agreed issue—avoid drive-by refactors, speculative abstractions, or unrequested edits.

## Pull Request Checklist

- [ ] Work on a feature branch off `main`.
- [ ] Run `bun run test` and `bun run smoke:node` after your final edit.
- [ ] Explain **why** in your PR description and summarize what tests ran.
- [ ] Disclose any AI assistance and confirm the PR is scoped to an agreed issue.
