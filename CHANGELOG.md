<!-- 檔案用途：公開版本變更；所在層：根目錄；主要關聯：README.md、package.json。 -->
# Changelog

## 0.3.0 — History X-ray, adversarial hardening, and Node/npx distribution

- Add `audit-history` read-only CLI and `auditHistory` pure API for scanning merged pull requests (`en`/`zh`/`id`, baseline and policy modes, merge-time snapshot reconstruction).
- Support `gemini` review gate mode (`gemini-code-assist[bot]`) alongside `approval` and `codex`, and publish the anonymized 25-repository (500 merged PRs) empirical audit report (`docs/empirical-oss-audit.md`).
- Add `handoff-plan` (`agy-review-state:v1` receipt tracking) and opt-in cross-vendor re-review with bounded `authorize_new_cycle` support in the Antigravity plugin.
- Harden pure decision core, GitHub adapter, CLI, and review-loop validation against 326 adversarial bypass probes (0% false positives).
- Add zero-dependency Node.js (`>=18`) + Bun (`>=1.4.2`) `npx` packaging (`src/bin.ts` -> `dist/cli.mjs` and `dist/index.mjs` via `prepack`) and GitHub Actions Marketplace `branding` metadata.

## 0.2.0 — Composable pure API

- Export PR-state and thread-completeness inspection plus check-rollup classification and latest-result selection.
- Keep compatibility options explicit; the complete evaluator and CLI retain strict defaults.
- Reject malformed rules, missing states and non-boolean opt-ins; compare check timestamps chronologically and stop on unparseable, unrepresentable or ambiguous duplicate evidence.
- Document immutable source vendoring and the caller's remaining evidence and authorization responsibilities.

## 0.1.0 — Initial extraction

- Configurable exact-head review and merge policy, including trusted reviewers and check App IDs.
- Paginated GitHub evidence collection and offline replay.
- Read-only status/thread commands, opt-in review-status publication, and head-locked guarded merge.
- English, Traditional Chinese, and Indonesian CLI messages.
- Synthetic regression tests, a composite GitHub Action, and a portable agent workflow.

Initial public implementation; npm distribution and automatic review orchestration are not included.
