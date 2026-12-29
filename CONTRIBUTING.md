<!-- 檔案用途：人類貢獻者指南與快速上手；所在層：根目錄；主要關聯：AGENTS.md、TECHNICAL.md、tests/。 -->
# Contributing to ReviewLatch

Thank you for helping keep ReviewLatch sharp, lean, and reliable! ReviewLatch has **zero runtime or dev dependencies**, requires **no GitHub token** for unit tests, and runs its full test suite in Bun in seconds.

Before proposing changes, read our **Anti-Bloat Constitution** in [AGENTS.md](AGENTS.md).

## Quick Start

1. Install [Bun](https://bun.sh/) `>=1.4.2` (and optionally Node.js `>=18` to test the `npx` bundle).
2. Fork and clone the repository, then run:
   ```sh
   bun run test
   bun run build
   bun run demo
   bun run smoke:node
   ```
3. Read [TECHNICAL.md](TECHNICAL.md) and only the module area you are changing.

## Core Architecture Rules

- **Two-layer strictly read-only isolation** (enforced mechanically by `tests/unit/history-and-contracts.test.ts`):
  - **Pure decision core** (`src/index.ts`, `src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/history.ts`): zero I/O, zero `Bun.*`, zero `process.*`, zero `fetch` / `spawnSync`.
  - **Read-only GitHub adapter & CLI** (`src/github.ts`, `src/cli.ts`, `src/bin.ts`, `src/messages.ts`): invokes `gh api` with argv arrays only (never shell strings), paginates completely, fails closed on missing/ambiguous evidence, and performs zero GitHub mutations or filesystem writes.
- **English-only CLI runtime**: Add user-facing CLI strings in `src/messages.ts` in English only. `README.md` is the Single Source of Truth; `README.zh-TW.md` is synced in batches after specs stabilize.
- **Synthetic test data only**: Never copy real private repos, PRs, operational IDs, or credentials into tests or fixtures. Use `example/project`, `author-example`, `reviewer-example`, and mocked `Runner` callbacks.
- **Navigation header**: Human-maintained source, doc, and issue-template files include a brief header comment containing `檔案用途：` in lines 1–5 (verified by `tests/unit/history-and-contracts.test.ts`).

## Pull Request Checklist

- [ ] Work on a feature branch off `main`.
- [ ] Confirm the change passes the Anti-Bloat Review Checklist in [AGENTS.md](AGENTS.md).
- [ ] Run `bun run test`, `bun run build`, `bun run demo`, and `bun run smoke:node` after your final edit.
- [ ] Explain **why** in your PR description and report exact test outputs (note when only mocks/offline fixtures ran).
- [ ] Disclose any AI assistance and keep the PR scoped to an agreed issue.
