---
name: Feature or Adapter Proposal
about: Propose a new pure-core check, output format, locale, or host adapter while preserving zero deps and fail-closed invariants
title: "[feat] "
labels: ["enhancement"]
---
<!-- 檔案用途：功能與 Adapter 提案模板；所在層：GitHub 模板；主要關聯：CONTRIBUTING.md、TECHNICAL.md。 -->

## Problem & Motivation

Describe the delivery gap or workflow pain point this solves, and why it belongs inside ReviewLatch rather than in a project-local script or GitHub ruleset.

## Layer Impact

Check every layer affected (pure core must stay zero-I/O):

- [ ] Pure decision / policy (`src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/review-loop.ts`, `src/history.ts`)
- [ ] Read-only GitHub adapter (`src/github.ts`)
- [ ] Explicit write adapter (`src/delivery.ts`, `src/review-post.ts`, `src/threads-write.ts`)
- [ ] CLI & localization (`src/cli.ts`, `src/i18n.ts`)
- [ ] Action / integration / docs (`action.yml`, `integrations/`, `docs/`)

## Fail-Closed & Trust Boundary Impact

- How does this behave when evidence is missing, truncated, or ambiguous?
- Does it add or alter any write mutation, credential path, or Actions permission? If yes, describe the dry-run default and opt-in flag.
- Does it preserve **zero runtime dependencies**?

## Trilingual (`en` / `zh` / `id`) Checklist

- [ ] User-facing CLI messages will include `en`, `zh`, and `id` strings in the same PR (or N/A: machine-readable format / docs only).

## Synthetic Test Plan

List the offline unit tests and negative cases (using fictitious identities only) that will verify this change under `bun run test`.
