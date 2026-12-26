---
name: Adversarial Bypass Challenge
about: Report a synthetic bypass probe or edge case against ReviewLatch's pure-core gate or review-loop trust boundary
title: "[bypass] "
labels: ["help wanted"]
---
<!-- 檔案用途：外部紅隊對抗繞過案例回報模板；所在層：GitHub 模板；主要關聯：docs/adversarial-benchmark.md、tests/unit/adversarial-benchmark.test.ts。 -->

## Safety Reminder

Use **fictitious identities and purely synthetic data only** (`owner/example`, `octocat-bot`, fake 40-hex SHAs). Do **not** post real tokens, private repo histories, or production incident data.

## Attack Category

Select the closest category from [`docs/adversarial-benchmark.md`](../../docs/adversarial-benchmark.md):

- [ ] Cat 1: Pagination & Incomplete Evidence
- [ ] Cat 2: Identity Spoofing & Check Provenance
- [ ] Cat 3: TOCTOU, SHA & State-Machine Races
- [ ] Cat 4: Review Loop & Markdown/Unicode Spoofing
- [ ] Cat 5: Severity Laundering & Bot Mention Injection
- [ ] Cat 6: Thread Mutation & Line-Fallback Binding
- [ ] Cat 7: Policy Schema, Prototype & CLI/i18n Boundaries
- [ ] Cat 8: Benign Control (False Positive)

## Affected Module / Pure Contract

List the file(s) and function(s) (e.g., `src/gate.ts`, `src/review-loop.ts`, `src/history.ts`, `src/github.ts`).

## Minimal Synthetic Reproduction

```ts
// Paste a minimal failing bun test case or JSON snapshot with synthetic data only.
```

## Expected Fail-Closed Behavior vs Actual Behavior

- **Expected**: (e.g., exit `1` / reject as `staleReview` / ignore spoofed receipt)
- **Actual**: (what currently happens)

## Suggested Regression Test Target

- [ ] `tests/unit/adversarial-benchmark.test.ts`
- [ ] Other unit test file: `tests/unit/...`
