<!-- 檔案用途：外部貢獻者開發、測試與提交指南；所在層：根目錄；主要關聯：AGENTS.md、TECHNICAL.md。 -->
# Contributing to ReviewLatch

Thank you for helping tighten the last mile of AI-assisted pull request delivery. Before opening a branch, read [AGENTS.md](AGENTS.md) and the relevant section of [TECHNICAL.md](TECHNICAL.md).

## 1. Local Setup & Zero-Token Verification

ReviewLatch has **zero runtime and development dependencies** and runs offline against synthetic fixtures—no GitHub token or paid API calls are needed for development or testing.

- **Prerequisite**: [Bun](https://bun.sh/) `1.4.2` or newer.
- **Run full isolated test suite**:
  ```sh
  bun run test
  ```
- **Run offline demos**:
  ```sh
  bun run demo          # exits 0 (ready snapshot)
  bun run demo:audit    # exits 1 (sample merged-history audit)
  bun src/cli.ts check --config examples/reviewlatch.json --snapshot examples/stale.json  # exits 1
  ```
- **Build smoke check**:
  ```sh
  bun build src/cli.ts --target=bun --outfile=/tmp/reviewlatch-cli.js
  ```

## 2. Core Architectural Invariants

Contributions must preserve the strict separation across three layers:

| Layer | Files | Rule |
| --- | --- | --- |
| **Pure decision & policy** | `src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/review-loop.ts`, `src/history.ts` | Zero I/O, zero `Bun.*` / `process.*` / `fetch()` / `spawnSync` calls (enforced mechanically by `tests/unit/history-and-contracts.test.ts`). |
| **Read-only GitHub adapter** | `src/github.ts` | Invokes `gh api` with argv arrays only (never shell interpolation), validates pagination and repository/PR identity, and fails closed on missing evidence. |
| **Explicit writes** | `src/delivery.ts`, `src/review-post.ts`, `src/threads-write.ts` | Dry-run by default; mutations require explicit opt-in (`--execute` / `--publish`), never waive missing evidence, and never auto-merge, resolve silently, or request reviews. |

If your change touches mutation safety, review trust, credential handling, or GitHub Actions permissions, call it out explicitly in the PR description so it receives independent review.

## 3. Trilingual CLI Parity (`en` / `zh` / `id`)

Every user-facing CLI message added or modified in `src/i18n.ts` or `src/cli.ts` **must ship with English (`en`), Traditional Chinese (`zh`), and Indonesian (`id`) translations in the same PR**. Guard dynamic lookups with `Object.hasOwn` and keep error exit codes consistent (`0` pass, `1` blocked/gap, `2` invalid input or adapter error).

## 4. Synthetic-Only Test Data

All tests, fixtures, and issue reproductions must use **fictitious identities and synthetic data** (e.g., `octocat-bot`, `owner@example.com`, fake 40-hex SHAs, mocked `gh` runners).

- Never copy private project histories, operational identifiers, tokens, or captured real-world snapshots into tests or issues.
- Add regression tests in the matching file under `tests/unit/` (or `tests/unit/adversarial-benchmark.test.ts` for bypass probes; see [docs/adversarial-benchmark.md](docs/adversarial-benchmark.md) for the 8 attack categories).

## 5. Conventions & Pull Request Checklist

- **Navigation headers**: Start every human-maintained code, doc, and SVG file with a `檔案用途：` / `所在層：` / `主要關聯：` comment in the first 5 lines (strict JSON and standard license text are exempt).
- **Comments**: Explain non-obvious *why* decisions, traps, and ordering invariants concisely in Traditional Chinese.
- **Zero new dependencies**: Do not introduce npm packages without a concrete, documented need.
- **Branch & PR**: Work on an isolated branch, explain *why* in commit messages and the PR body, and report the actual commands you ran (never claim a real merge was tested when only mocks ran).
- **Server-side authority**: GitHub branch protection and rulesets remain the authoritative enforcement boundary.

## Good Places to Start

Look for issues labeled `good first issue` or `help wanted`—including pure-core adversarial bypass cases, additional CLI locales, Markdown step-summary formatting, and SARIF export for `audit-history`.
