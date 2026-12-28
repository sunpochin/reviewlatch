/*
檔案用途：驗證 CodeRabbit、Claude Code Review、GitHub Copilot 與 Gemini 審查摘要解析器的黃金標準測試；所在層：單元測試。
主要關聯：src/gate.ts、src/policy.ts、src/github.ts、src/history.ts；僅使用合成與去識別資料。
*/
import { describe, expect, test } from 'bun:test';
import {
  auditHistory,
  evaluate,
  isCleanBotReviewForKind,
  isCleanClaudeReview,
  isCleanCodeRabbitReview,
  isCleanCopilotReview,
  isCleanGeminiReview,
  isClaudeFailure,
  isClaudeReview,
  isCodeRabbitFailure,
  isCodeRabbitReview,
  isCopilotFailure,
  isCopilotReview,
  isGeminiFailure,
  isGeminiReview,
  isInlineCountReviewKind,
  parseClaudeReview,
  parseCodeRabbitReview,
  parseCopilotReview,
  parseGeminiReview,
  parsePolicy,
  reviewedCommit,
} from '../../src/index.ts';
import { collectMergedHistory, collectSnapshot, type Runner } from '../../src/github.ts';
import { UNKNOWN_COMMIT_SHA } from '../../src/model.ts';
import { BASE, fakeGitHub, HEAD, policy, snapshot } from '../fixtures.ts';

const OTHER_HEAD = 'c'.repeat(40);
const OTHER_BASE = 'd'.repeat(40);
const AT_CLEAN = '2026-01-02T00:00:00.000Z';
const AT_LATER = '2026-01-02T00:05:00.000Z';

function botPolicy(kind: 'coderabbit' | 'claude' | 'copilot' | 'gemini', login: string) {
  return parsePolicy({
    ...policy(),
    review: { kind, logins: [login], minimum: 1 },
  });
}

// ── 合成黃金樣本（對齊 2026 年真實 GitHub PR 審查格式，不含任何真實專案識別資訊）──

function coderabbitCleanBody(options: { includeCommits?: boolean; batch?: string; withCrlf?: boolean } = {}): string {
  const lines = [
    '<!-- coderabbit-ai-generated:v1 -->',
    '',
    '**Actionable comments posted: 0**',
    '',
    '<details>',
    '<summary>Review details</summary>',
    '',
    '**Configuration used: CodeRabbit UI**',
    '**Review profile: CHILL**',
    '',
  ];
  if (options.includeCommits !== false) {
    lines.push(
      '<details>',
      '<summary>Commits</summary>',
      '',
      `Files that changed from the base of the PR and between ${BASE} and ${HEAD}.`,
      '',
      '</details>',
      '',
    );
  }
  lines.push(
    '<details>',
    '<summary>Files selected for processing (2)</summary>',
    '',
    '* src/example.ts (1 hunks)',
    '* tests/example.test.ts (1 hunks)',
    '',
    '</details>',
    '',
    '</details>',
    '',
    '<!-- This is an auto-generated comment by CodeRabbit for review status -->',
  );
  if (options.batch) {
    lines.push('', `<!-- coderabbit-review-publication v1 publication=11111111-1111-1111-1111-111111111111 attempt=22222222-2222-2222-2222-222222222222 batch=${options.batch} -->`);
  }
  return lines.join(options.withCrlf ? '\r\n' : '\n');
}

function coderabbitFindingsBody(actionable = 2, outsideDiff = 0): string {
  const parts = [
    '<!-- coderabbit-ai-generated:v1 -->',
    '',
    `**Actionable comments posted: ${actionable}**`,
    '',
    '---',
    '',
    '<details>',
    '<summary>Commits</summary>',
    '',
    `Files that changed from the base of the PR and between ${BASE} and ${HEAD}.`,
    '',
    '</details>',
  ];
  if (outsideDiff > 0) {
    parts.push(
      '',
      '<details>',
      `<summary>Outside diff range comments (${outsideDiff})</summary>`,
      '',
      '* src/other.ts:12 — synthetic outside diff finding.',
      '',
      '</details>',
    );
  }
  parts.push('', '<!-- This is an auto-generated comment by CodeRabbit for review status -->');
  return parts.join('\n');
}

function claudeCleanLgtmBody(): string {
  return [
    'LGTM. This adds deterministic validation for synthetic inputs and keeps boundaries intact.',
    '',
    'What was reviewed:',
    '- Checked input parsing paths in `src/example.ts`.',
    '- Verified regression tests cover boundary conditions.',
    '',
    '<details>',
    '<summary>Extended reasoning...</summary>',
    '',
    'The change adds pure checks with no I/O side effects. No findings were identified.',
    '',
    '</details>',
    '',
    `<!-- bhfs:${'1'.repeat(48)} -->`,
    '',
    `<!-- bhrv:${'2'.repeat(16)} -->`,
  ].join('\n');
}

function claudeNothingBlockingBody(withAdditionalOptional = false): string {
  const lines = [
    '**Nothing blocking.** The comments below are optional suggestions. There is no need to push a fix for them before merging.',
    '',
  ];
  if (withAdditionalOptional) {
    lines.push(
      '**Additional findings** (outside the current diff — GitHub can\'t attach inline comments there):',
      '',
      '- 🟡 `src/example.ts` — nit: consider clarifying this comment.',
      '',
    );
  }
  lines.push(
    `<!-- bhfs:${'3'.repeat(48)} -->`,
    '',
    `<!-- bhrv:${'4'.repeat(16)} -->`,
  );
  return lines.join('\n');
}

function claudeHeadingBody(prose = 'Reviewed the updated module and found no blocking defects.'): string {
  return [
    '## Claude Code Review',
    '',
    prose,
    '',
    `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``,
  ].join('\n');
}

function copilotV2CleanBody(): string {
  return [
    '<!-- ccr-overview-v2 -->',
    '',
    '### 🟢 Approval recommended',
    '',
    'No active review issues are identified for the configuration and parser updates.',
    '',
    '**No open issues** 🎉',
    '',
    '<details>',
    '<summary><strong>What changed in this PR</strong></summary>',
    '',
    '| File | Description |',
    '| ---- | ----------- |',
    '| src/example.ts | Updates pure parsing helpers. |',
    '',
    '</details>',
  ].join('\n');
}

function copilotV2FindingsBody(openIssues = 2): string {
  const label = openIssues === 1 ? '1 open issue' : `${openIssues} open issues`;
  return [
    '<!-- ccr-overview-v2 -->',
    '',
    '### 🟡 Changes recommended',
    '',
    'Missing error-handling branch leaves malformed inputs unvalidated.',
    '',
    '<details open>',
    `<summary><strong>${label}</strong></summary>`,
    '',
    '- [Handle malformed boundary](https://github.com/example/project/pull/7#discussion_r101) · New',
    '',
    '</details>',
  ].join('\n');
}

function copilotV1CleanBody(reviewed = 3, total = 3): string {
  return [
    '## Pull request overview',
    '',
    'Adds deterministic validation and unit tests.',
    '',
    '### Reviewed changes',
    '',
    `Copilot reviewed ${reviewed} out of ${total} changed files in this pull request and generated no comments.`,
    '',
    '| File | Description |',
    '| ---- | ----------- |',
    '| `src/example.ts` | Adds helper. |',
  ].join('\n');
}

function copilotV1FindingsBody(reviewed = 2, total = 3, comments = 1): string {
  const unit = comments === 1 ? 'comment' : 'comments';
  return [
    '## Pull request overview',
    '',
    'Updates configuration parser.',
    '',
    '### Reviewed changes',
    '',
    `Copilot reviewed ${reviewed} out of ${total} changed files in this pull request and generated ${comments} ${unit}.`,
  ].join('\n');
}

describe('policy review.kind expansion (#19, #20)', () => {
  test('accepts all supported review kinds and rejects invalid or folded variants', () => {
    for (const kind of ['approval', 'codex', 'gemini', 'coderabbit', 'claude', 'copilot'] as const) {
      const parsed = parsePolicy({ ...policy(), review: { kind, logins: ['bot-example[bot]'], minimum: 1 } });
      expect(parsed.review.kind).toBe(kind);
    }
    expect(isInlineCountReviewKind('coderabbit')).toBe(true);
    expect(isInlineCountReviewKind('claude')).toBe(true);
    expect(isInlineCountReviewKind('copilot')).toBe(true);
    expect(isInlineCountReviewKind('gemini')).toBe(true);
    expect(isInlineCountReviewKind('codex')).toBe(false);
    expect(isInlineCountReviewKind('approval')).toBe(false);

    for (const badKind of ['CodeRabbit', ' coderabbit ', 'copilot\u200b', 'unknown', '', 123, null]) {
      expect(() => parsePolicy({
        ...policy(),
        review: { kind: badKind, logins: ['bot-example[bot]'], minimum: 1 },
      })).toThrow();
    }
  });
});

describe('CodeRabbit parser golden tests (#19)', () => {
  const p = botPolicy('coderabbit', 'coderabbitai[bot]');

  test('accepts clean CodeRabbit summary with 0 actionable, 0 inline, and matching commit SHA', () => {
    const body = coderabbitCleanBody({ batch: '1/1', withCrlf: true });
    const parsed = parseCodeRabbitReview(body);
    expect(parsed).toEqual({
      actionableCount: 0,
      statedCommit: HEAD,
      outsideDiffCount: 0,
      batchIncomplete: false,
    });
    expect(isCodeRabbitReview(body)).toBe(true);

    const s = snapshot();
    s.reviews = [{
      login: 'coderabbitai[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body,
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(isCleanCodeRabbitReview(s.reviews[0]!)).toBe(true);
    expect(evaluate(s, p)).toEqual({ ready: true, reasons: [], reviewers: ['coderabbitai[bot]'] });
  });

  test('rejects actionable findings, outside-diff comments, inline comments, missing inlineCommentCount, and incomplete batch', () => {
    const s = snapshot();

    // Actionable comments > 0
    s.reviews = [{
      login: 'coderabbitai[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: coderabbitFindingsBody(2, 0),
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // Outside diff range comments > 0 即使 actionable === 0 仍須阻擋
    s.reviews = [{
      login: 'coderabbitai[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: coderabbitFindingsBody(0, 1),
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // 行內留言 > 0 或缺少 inlineCommentCount 時必須 fail closed
    s.reviews = [{
      login: 'coderabbitai[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: coderabbitCleanBody(),
      at: AT_CLEAN,
      inlineCommentCount: 1,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    s.reviews = [{
      login: 'coderabbitai[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: coderabbitCleanBody(),
      at: AT_CLEAN,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // batch=1/2 代表分段審查尚未完全送達，必須 fail closed
    const batchBody = coderabbitCleanBody({ batch: '1/2' });
    expect(isCodeRabbitFailure(batchBody)).toBe(true);
    s.reviews = [{
      login: 'coderabbitai[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: batchBody,
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);
  });

  test('fails closed on rate-limit/skip banners, stale/mismatched SHA, retarget, untrusted login, and self-author', () => {
    const rateLimited = [
      '<!-- coderabbit-ai-generated:v1 -->',
      '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->',
      '> [!WARNING]',
      '> ## Review limit reached',
    ].join('\n');
    const skipped = '<!-- This is an auto-generated comment: skip review by coderabbit.ai -->\nReview skipped.';
    expect(isCodeRabbitFailure(rateLimited)).toBe(true);
    expect(isCodeRabbitFailure(skipped)).toBe(true);

    // 較晚的限流通知必須覆寫較早的乾淨審查
    const s = snapshot();
    s.reviews = [
      {
        login: 'coderabbitai[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: coderabbitCleanBody(),
        at: AT_CLEAN,
        inlineCommentCount: 0,
      },
      {
        login: 'coderabbitai[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: rateLimited,
        at: AT_LATER,
        inlineCommentCount: 0,
      },
    ];
    expect(evaluate(s, p).ready).toBe(false);

    // 內文 between SHA 與 review.commit 不一致時不可通過
    const mismatchedShaBody = coderabbitCleanBody().replace(HEAD, OTHER_HEAD);
    s.reviews = [{
      login: 'coderabbitai[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: mismatchedShaBody,
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // 舊 commit、UNKNOWN_COMMIT_SHA、retarget、非受信任帳號與作者自審均須拒絕
    for (const mutate of [
      (snap: ReturnType<typeof snapshot>) => { snap.reviews[0]!.commit = OTHER_HEAD; },
      (snap: ReturnType<typeof snapshot>) => { snap.reviews[0]!.commit = UNKNOWN_COMMIT_SHA; },
      (snap: ReturnType<typeof snapshot>) => { snap.lastBaseChange = AT_LATER; },
      (snap: ReturnType<typeof snapshot>) => { snap.reviews[0]!.login = 'other-bot[bot]'; },
      (snap: ReturnType<typeof snapshot>) => { snap.author = 'coderabbitai[bot]'; },
    ]) {
      const caseSnap = snapshot();
      caseSnap.reviews = [{
        login: 'coderabbitai[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: coderabbitCleanBody(),
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      mutate(caseSnap);
      expect(evaluate(caseSnap, p).ready).toBe(false);
    }
  });
});

describe('Claude Code Review parser golden tests (#20)', () => {
  const p = botPolicy('claude', 'claude[bot]');

  test('accepts clean LGTM, Nothing blocking (+ optional findings), and explicit heading formats with 0 inline comments', () => {
    for (const body of [
      claudeCleanLgtmBody(),
      claudeNothingBlockingBody(false),
      claudeNothingBlockingBody(true),
      claudeHeadingBody(),
    ]) {
      expect(isClaudeReview(body)).toBe(true);
      expect(parseClaudeReview(body)).not.toBeNull();
      const s = snapshot();
      s.reviews = [{
        login: 'claude[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(isCleanClaudeReview(s.reviews[0]!)).toBe(true);
      expect(evaluate(s, p)).toEqual({ ready: true, reasons: [], reviewers: ['claude[bot]'] });
    }
  });

  test('rejects blocking signals, optional-without-nothing-blocking trick, inline comments, and skipped/usage-limit banners', () => {
    // 僅寫 "Findings marked 🟡 are optional suggestions" 但未宣告 "**Nothing blocking.**" 搭配行內 🔴（實際案例模式）必須阻擋
    const sneakyOptionalOnly = [
      'Findings marked 🟡 are optional suggestions and need no follow-up push.',
      '',
      `<!-- bhfs:${'a'.repeat(48)} -->`,
      `<!-- bhrv:${'b'.repeat(16)} -->`,
    ].join('\n');
    expect(parseClaudeReview(sneakyOptionalOnly)?.hasBlockingSignal).toBe(true);

    const s = snapshot();
    s.reviews = [{
      login: 'claude[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: sneakyOptionalOnly,
      at: AT_CLEAN,
      inlineCommentCount: 3,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // 空白主體搭配行內留言（如 🔴 Security）不得通過且須覆寫先前乾淨審查
    s.reviews = [
      {
        login: 'claude[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: claudeCleanLgtmBody(),
        at: AT_CLEAN,
        inlineCommentCount: 0,
      },
      {
        login: 'claude[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: '',
        at: AT_LATER,
        inlineCommentCount: 1,
      },
    ];
    expect(evaluate(s, p).ready).toBe(false);

    // **Nothing blocking.** 內若仍夾帶 🔴 或 **Additional findings** 未配合 **Nothing blocking.**，皆須阻擋
    const redInNothingBlocking = claudeNothingBlockingBody(true).replace('🟡', '🔴');
    expect(parseClaudeReview(redInNothingBlocking)?.hasBlockingSignal).toBe(true);
    s.reviews = [{
      login: 'claude[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: redInNothingBlocking,
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // Skipped / no extra usage / fork disabled 訊息必須判定為失敗並作廢舊審查
    const skippedQuota = [
      '⚠️ **Code review skipped** — your organization has no extra usage available to pay for this review.',
      '',
      '<!-- code-review-skipped-automatic -->',
    ].join('\n');
    const forkDisabled = [
      '## Claude Code Review',
      '',
      'This pull request is from a fork — automated review is disabled. A repository maintainer can comment `@claude review` to run a one-time review.',
    ].join('\n');
    expect(isClaudeFailure(skippedQuota)).toBe(true);
    expect(isClaudeFailure(forkDisabled)).toBe(true);

    s.reviews = [
      {
        login: 'claude[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: claudeCleanLgtmBody(),
        at: AT_CLEAN,
        inlineCommentCount: 0,
      },
      {
        login: 'claude[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: skippedQuota,
        at: AT_LATER,
        inlineCommentCount: 0,
      },
    ];
    expect(evaluate(s, p).ready).toBe(false);

    // 若標題式審查帶有過時 **Reviewed commit:**，必須 fail closed
    const staleMarkerBody = claudeHeadingBody().replace(HEAD.slice(0, 10), OTHER_HEAD.slice(0, 10));
    s.reviews = [{
      login: 'claude[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: staleMarkerBody,
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);
  });
});

describe('GitHub Copilot parser golden tests (#20)', () => {
  const p = botPolicy('copilot', 'copilot-pull-request-reviewer[bot]');

  test('accepts clean ccr-overview-v2 and complete v1 overview with 0 comments and 0 inline comments', () => {
    for (const body of [copilotV2CleanBody(), copilotV1CleanBody(3, 3)]) {
      expect(isCopilotReview(body)).toBe(true);
      expect(parseCopilotReview(body)?.cleanSignal).toBe(true);
      const s = snapshot();
      s.reviews = [{
        login: 'copilot-pull-request-reviewer[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(isCleanCopilotReview(s.reviews[0]!)).toBe(true);
      expect(evaluate(s, p)).toEqual({ ready: true, reasons: [], reviewers: ['copilot-pull-request-reviewer[bot]'] });
    }
  });

  test('rejects v2 Changes recommended / open issues, v1 generated comments, partial file coverage, and quota errors', () => {
    const s = snapshot();

    // v2 Changes recommended
    s.reviews = [{
      login: 'copilot-pull-request-reviewer[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: copilotV2FindingsBody(3),
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // v1 generated > 0 comments
    s.reviews = [{
      login: 'copilot-pull-request-reviewer[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: copilotV1FindingsBody(3, 3, 2),
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // v1 部分檔案未覆蓋（2 out of 5）即使 generated no comments 仍必須 fail closed
    const partialCoverage = copilotV1CleanBody(2, 5);
    expect(parseCopilotReview(partialCoverage)?.cleanSignal).toBe(false);
    s.reviews = [{
      login: 'copilot-pull-request-reviewer[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: partialCoverage,
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(s, p).ready).toBe(false);

    // Copilot quota limit / unable to review 必須覆寫較早的乾淨審查
    const quotaError = 'Copilot was unable to review this pull request because the user who requested the review has reached their quota limit.';
    expect(isCopilotFailure(quotaError)).toBe(true);
    s.reviews = [
      {
        login: 'copilot-pull-request-reviewer[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: copilotV2CleanBody(),
        at: AT_CLEAN,
        inlineCommentCount: 0,
      },
      {
        login: 'copilot-pull-request-reviewer[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: quotaError,
        at: AT_LATER,
        inlineCommentCount: 0,
      },
    ];
    expect(evaluate(s, p).ready).toBe(false);
  });
});

function geminiCleanBody(options: { withCommit?: boolean; withSecurityNote?: boolean; withEmptyFindingsSection?: boolean; withCrlf?: boolean } = {}): string {
  const lines = [
    '## Code Review',
    '',
    'This synthetic change updates pure parser boundaries and adds regression tests. As there are no review comments provided, I have no further feedback to offer.',
  ];
  if (options.withEmptyFindingsSection) {
    lines.push('', '### Summary of Findings', '', 'No findings.');
  }
  if (options.withSecurityNote) {
    lines.push('', '<sub>**Note:** Security Review did not run due to the size of the PR.</sub>');
  }
  if (options.withCommit) {
    lines.push('', `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``);
  }
  return lines.join(options.withCrlf ? '\r\n' : '\n');
}

function geminiFindingsBody(): string {
  return [
    '## Code Review',
    '',
    'This pull request introduces an example handler, but incomplete error paths remain.',
    '',
    '### Summary of Findings',
    '* **Missing Validation**: Malformed inputs bypass schema checks in `src/example.ts`.',
    '* **High**: Unhandled rejection when adapter returns null.',
    '',
    '### Merge Readiness',
    'The pull request is not ready for merging due to the missing validation. I am unable to approve this pull request until these issues are addressed.',
  ].join('\n');
}

describe('Gemini Code Assist parser golden tests (#20)', () => {
  test('accepts clean ## Code Review summary (with benign security note, CRLF, or clean Summary of Findings) and 0 inline comments', () => {
    const cleanVariants = [
      geminiCleanBody(),
      geminiCleanBody({ withSecurityNote: true }),
      geminiCleanBody({ withCrlf: true }),
      geminiCleanBody({ withCommit: true }),
      geminiCleanBody({ withEmptyFindingsSection: true }),
      '## Code Review\n\nThis PR fixes a critical bug in the parser and has no further feedback to provide.',
    ];

    const p = botPolicy('gemini', 'gemini-code-assist[bot]');
    for (const body of cleanVariants) {
      const parsed = parseGeminiReview(body);
      expect(parsed).not.toBeNull();
      expect(parsed?.hasBlockingSignal).toBe(false);
      expect(isGeminiReview(body)).toBe(true);
      expect(isGeminiFailure(body)).toBe(false);

      const s = snapshot();
      s.reviews = [{
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(isCleanGeminiReview(s.reviews[0]!)).toBe(true);
      expect(evaluate(s, p).ready).toBe(true);
    }
  });

  test('rejects Summary of Findings items, Merge Readiness blockers, severity badges, inline comments, and missing inlineCommentCount', () => {
    const p = botPolicy('gemini', 'gemini-code-assist[bot]');

    const blockingBodies = [
      geminiFindingsBody(),
      '## Code Review\n\n### Summary of Findings\n',
      '## Code Review\n\nOverview.\n\n### Merge Readiness\nNot ready for merging.',
      '## Code Review\n\nOverview.\n\n### Merge Readiness\nI am unable to approve this pull request.',
      '## Code Review\n\n![critical](https://www.gstatic.com/codereviewagent/critical.svg) SQL injection risk.',
      '## Code Review\n\n![high](https://www.gstatic.com/codereviewagent/high-priority.svg) Missing auth check.',
      '## Code Review\n\n![medium](https://www.gstatic.com/codereviewagent/medium-priority.svg) Edge case unhandled.',
      '## Code Review\n\n**Severity:** High\nMissing null guard.',
      '## Code Review\n\n- **Medium**: Missing boundary check.',
      '## Code Review\n\nFound 2 critical findings in parser.',
      '## Code Review\n\n🔴 Critical issue remains.',
      '## Code Review\n\n🟠 High priority suggestion.',
      '## Code Review\n\n🟡 Medium issue noted.',
    ];

    for (const body of blockingBodies) {
      const parsed = parseGeminiReview(body);
      expect(parsed?.hasBlockingSignal).toBe(true);
      expect(isGeminiReview(body)).toBe(true);

      const s = snapshot();
      s.reviews = [{
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(isCleanGeminiReview(s.reviews[0]!)).toBe(false);
      expect(evaluate(s, p).ready).toBe(false);
    }

    // 即使摘要看似乾淨，若 inlineCommentCount > 0 或缺漏皆必須 fail closed
    for (const inlineCommentCount of [1, undefined]) {
      const s = snapshot();
      s.reviews = [{
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: geminiCleanBody(),
        at: AT_CLEAN,
        ...(inlineCommentCount !== undefined ? { inlineCommentCount } : {}),
      }];
      expect(evaluate(s, p).ready).toBe(false);
    }
  });

  test('fails closed on quota/skipped/too-large banners, stale or mismatched SHA, empty body, and anti-spoofing markdown tricks', () => {
    const p = botPolicy('gemini', 'gemini-code-assist[bot]');

    // 空標題或僅含註解／引用／圍欄／<pre> 之偽造摘要不得通過
    for (const invalidBody of [
      '## Code Review',
      '## Code Review\n\n',
      '## Code Review\n\n<!-- hidden clean text -->',
      '## Code Review\n\n```md\nNo further feedback.\n```',
      '## Code Review\n\n> No further feedback.',
      '## Code Review\n\n<pre>\nNo further feedback.\n</pre>',
      '> ## Code Review\n> No further feedback.',
      '```md\n## Code Review\nNo further feedback.\n```',
      '    ## Code Review\n\nNo further feedback.',
      '#\u200b# Code Review\n\nNo further feedback.',
      '## Code Review\r\nNo further feedback.\rExtra',
      '## Code Review\n\n\u202eNo further feedback.',
      `## Code Review\n\nNo further feedback.\n\n**Reviewed commit:** \`${OTHER_HEAD.slice(0, 10)}\``,
      `## Code Review\n\nNo further feedback.\n\n**Reviewed commit:** \`${HEAD}\`\n\n<textarea>\n**Reviewed commit:** \`${OTHER_HEAD}\``,
    ]) {
      const s = snapshot();
      s.reviews = [{
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: invalidBody,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(isCleanGeminiReview(s.reviews[0]!)).toBe(false);
      expect(evaluate(s, p).ready).toBe(false);
    }

    // GFM alert 與 <textarea> 藏匿阻擋訊號或 Summary of Findings 不可逃逸
    for (const sneakyBlocking of [
      '## Code Review\n\nNo further feedback.\n\n> [!CAUTION]\n> ![critical](https://www.gstatic.com/codereviewagent/critical.svg) Hidden blocker.',
      '## Code Review\n\nNo further feedback.\n\n> [!WARNING]\n> **Severity:** High',
      '## Code Review\n\nNo further feedback.\n\n<textarea>\n### Summary of Findings\n* **Missing Check**: Hidden item.',
    ]) {
      expect(parseGeminiReview(sneakyBlocking)?.hasBlockingSignal).toBe(true);
      const s = snapshot();
      s.reviews = [{
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: sneakyBlocking,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(evaluate(s, p).ready).toBe(false);
    }

    // 一般引文或圍欄內的範例 Summary of Findings 與 inline code 不應誤殺乾淨審查
    const benignWithExample = [
      '## Code Review',
      '',
      'As there are no review comments provided, I have no further feedback to offer.',
      '',
      '> Earlier note mentioned `### Summary of Findings` format.',
      '',
      '```md',
      '![high](https://www.gstatic.com/codereviewagent/high.svg) example badge',
      '```',
    ].join('\n');
    expect(parseGeminiReview(benignWithExample)?.hasBlockingSignal).toBe(false);

    // 失敗／配額／超限／暫時無法使用等訊息必須 fail closed 並覆寫先前乾淨審查
    for (const failureBanner of [
      'You have reached your daily quota limit.',
      'Maximum number of reviews reached for today.',
      'Gemini Code Assist is currently unavailable.',
      'Unable to review this pull request because the diff exceeds the maximum limit.',
      'Code review was skipped due to configuration.',
    ]) {
      expect(isGeminiFailure(failureBanner)).toBe(true);
      const s = snapshot();
      s.reviews = [
        { login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: geminiCleanBody(), at: AT_CLEAN, inlineCommentCount: 0 },
        { login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: failureBanner, at: AT_LATER, inlineCommentCount: 0 },
      ];
      expect(evaluate(s, p).ready).toBe(false);
    }

    // 舊 commit、UNKNOWN_COMMIT_SHA、改過 base、未受信任與作者自審皆不可通過
    const stale = snapshot();
    stale.reviews = [{ login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: OTHER_HEAD, body: geminiCleanBody(), at: AT_CLEAN, inlineCommentCount: 0 }];
    expect(evaluate(stale, p).ready).toBe(false);

    const missingCommit = snapshot();
    missingCommit.reviews = [{ login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: UNKNOWN_COMMIT_SHA, body: geminiCleanBody(), at: AT_CLEAN, inlineCommentCount: 0 }];
    expect(evaluate(missingCommit, p).ready).toBe(false);

    const retargeted = snapshot();
    retargeted.lastBaseChange = AT_LATER;
    retargeted.reviews = [{ login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: geminiCleanBody(), at: AT_CLEAN, inlineCommentCount: 0 }];
    expect(evaluate(retargeted, p).ready).toBe(false);

    const untrusted = snapshot();
    untrusted.reviews = [{ login: 'untrusted-bot[bot]', state: 'COMMENTED', commit: HEAD, body: geminiCleanBody(), at: AT_CLEAN, inlineCommentCount: 0 }];
    expect(evaluate(untrusted, p).ready).toBe(false);

    const selfAuthor = snapshot();
    selfAuthor.author = 'gemini-code-assist[bot]';
    selfAuthor.reviews = [{ login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: geminiCleanBody(), at: AT_CLEAN, inlineCommentCount: 0 }];
    expect(evaluate(selfAuthor, p).ready).toBe(false);
  });
});

describe('live adapter & auditHistory integration for CodeRabbit, Claude, Copilot, Gemini', () => {
  test.each([
    {
      kind: 'coderabbit' as const,
      login: 'coderabbitai[bot]',
      cleanBody: coderabbitCleanBody(),
      failureIssueBody: '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n## Review limit reached',
    },
    {
      kind: 'claude' as const,
      login: 'claude[bot]',
      cleanBody: claudeCleanLgtmBody(),
      failureIssueBody: '<!-- code-review-skipped-automatic -->\nCode review skipped — no extra usage available.',
    },
    {
      kind: 'copilot' as const,
      login: 'copilot-pull-request-reviewer[bot]',
      cleanBody: copilotV2CleanBody(),
      failureIssueBody: 'Copilot was unable to review this pull request because the user who requested the review has reached their quota limit.',
    },
    {
      kind: 'gemini' as const,
      login: 'gemini-code-assist[bot]',
      cleanBody: geminiCleanBody(),
      failureIssueBody: 'You have reached your daily quota limit. Unable to complete code review.',
    },
  ])('$kind adapter populates inlineCommentCount, fails closed on missing IDs, and invalidates on trusted issue failure', ({ kind, login, cleanBody, failureIssueBody }) => {
    const p = botPolicy(kind, login);
    const s = snapshot();
    s.reviews = [
      { login, state: 'COMMENTED', commit: HEAD, body: cleanBody, at: AT_CLEAN },
    ];

    // 1. 0 inline comments -> ready: true
    const cleanFake = fakeGitHub(s, { reviewComments: [] });
    const cleanSnap = collectSnapshot(cleanFake.run, 'example/project', 7, p);
    expect(cleanFake.calls.some((a) => a[0]!.includes('/pulls/7/comments?'))).toBe(true);
    expect(cleanSnap.reviews[0]!.inlineCommentCount).toBe(0);
    expect(evaluate(cleanSnap, p).ready).toBe(true);

    // 2. 1 inline comment tied to review id -> ready: false
    const inlineFake = fakeGitHub(s, {
      reviewComments: [{ id: 501, pull_request_review_id: 1, user: { login } }],
    });
    const inlineSnap = collectSnapshot(inlineFake.run, 'example/project', 7, p);
    expect(inlineSnap.reviews[0]!.inlineCommentCount).toBe(1);
    expect(evaluate(inlineSnap, p).ready).toBe(false);

    // 3. Trusted issue comment failure invalidates earlier clean review
    const issueFailureFake = fakeGitHub(s, {
      issueComments: [{
        user: { login },
        body: failureIssueBody,
        created_at: AT_LATER,
        updated_at: AT_LATER,
      }],
    });
    expect(evaluate(collectSnapshot(issueFailureFake.run, 'example/project', 7, p), p).ready).toBe(false);

    // 4. Untrusted issue comment failure cannot invalidate clean review
    const untrustedFake = fakeGitHub(s, {
      issueComments: [{
        user: { login: 'untrusted-example' },
        body: failureIssueBody,
        created_at: AT_LATER,
      }],
    });
    expect(evaluate(collectSnapshot(untrustedFake.run, 'example/project', 7, p), p).ready).toBe(true);

    // 5. Missing review.id on trusted review fails closed
    const missingIdRun: Runner = (args) => {
      if (args[0]!.includes('/reviews?')) {
        return [[{ user: { login }, state: 'COMMENTED', commit_id: HEAD, body: cleanBody, submitted_at: AT_CLEAN }]];
      }
      return fakeGitHub(s).run(args);
    };
    expect(() => collectSnapshot(missingIdRun, 'example/project', 7, p)).toThrow('github');
  });

  test('auditHistory and collectMergedHistory classify clean, staleReview, unreviewedHead, and post-merge edit across all 4 bots', () => {
    const cases: Array<{ kind: 'coderabbit' | 'claude' | 'copilot' | 'gemini'; login: string; cleanBody: string }> = [
      { kind: 'coderabbit', login: 'coderabbitai[bot]', cleanBody: coderabbitCleanBody() },
      { kind: 'claude', login: 'claude[bot]', cleanBody: claudeCleanLgtmBody() },
      { kind: 'copilot', login: 'copilot-pull-request-reviewer[bot]', cleanBody: copilotV2CleanBody() },
      { kind: 'gemini', login: 'gemini-code-assist[bot]', cleanBody: '## Code Review\n\nNo further feedback.' },
    ];

    for (const { kind, login, cleanBody } of cases) {
      const p = botPolicy(kind, login);

      const cleanMerged = snapshot();
      cleanMerged.number = 10;
      cleanMerged.state = 'MERGED';
      cleanMerged.reviews = [{ login, state: 'COMMENTED', commit: HEAD, body: cleanBody, at: AT_CLEAN, inlineCommentCount: 0 }];

      const staleMerged = snapshot();
      staleMerged.number = 11;
      staleMerged.state = 'MERGED';
      staleMerged.reviews = [{ login, state: 'COMMENTED', commit: OTHER_HEAD, body: cleanBody.replace(HEAD, OTHER_HEAD), at: AT_CLEAN, inlineCommentCount: 0 }];

      const unreviewedMerged = snapshot();
      unreviewedMerged.number = 12;
      unreviewedMerged.state = 'MERGED';
      unreviewedMerged.reviews = [];

      const report = auditHistory([cleanMerged, staleMerged, unreviewedMerged], p);
      expect(report.pullRequests.find((pr) => pr.number === 10)?.clean).toBe(true);
      expect(report.pullRequests.find((pr) => pr.number === 11)?.findings).toContainEqual({ code: 'staleReview' });
      expect(report.pullRequests.find((pr) => pr.number === 12)?.findings).toContainEqual({ code: 'unreviewedHead' });

      // collectMergedHistory：合併後才被編輯的信任 bot issue comment 必須強制失效（fail closed）
      const mergedAt = '2026-01-03T00:00:00.000Z';
      const makeLiveRunner = (editedPostMerge: boolean): Runner => (args) => {
        const endpoint = args[0]!;
        if (endpoint === 'graphql') {
          const query = args.find((a) => a.startsWith('query='))!;
          if (query.includes('states:[MERGED]')) {
            return {
              data: {
                repository: {
                  nameWithOwner: 'example/project',
                  pullRequests: {
                    nodes: [{ id: 'pr-10', number: 10, mergedAt, updatedAt: '2026-01-04T00:00:00.000Z' }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            };
          }
        }
        if (endpoint.includes('/reviews?')) {
          return [[{ id: 1, user: { login }, state: 'COMMENTED', commit_id: HEAD, body: cleanBody, submitted_at: AT_CLEAN }]];
        }
        if (endpoint.includes('/pulls/10/comments?')) return [[]];
        if (endpoint.includes('/issues/10/comments?')) {
          return [editedPostMerge ? [{
            user: { login },
            body: 'Status updated later.',
            created_at: AT_CLEAN,
            updated_at: '2026-01-04T00:00:00.000Z',
          }] : []];
        }
        if (endpoint.includes('/check-runs?')) {
          return [{ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 }, started_at: AT_CLEAN, completed_at: AT_CLEAN }] }];
        }
        const mergedFake = fakeGitHub({ ...cleanMerged, base: OTHER_BASE });
        return mergedFake.run(args);
      };
      const cleanLive = collectMergedHistory(makeLiveRunner(false), 'example/project', { limit: 1, policy: p });
      expect(auditHistory(cleanLive, p).pullRequests[0]?.clean).toBe(true);

      const editedLive = collectMergedHistory(makeLiveRunner(true), 'example/project', { limit: 1, policy: p });
      expect(auditHistory(editedLive, p).pullRequests[0]?.findings).toEqual([{ code: 'unreviewedHead' }]);
    }
  });
});

describe('parser security regression tests (PR #27 review fixes)', () => {
  test('Claude blocking/actionable counts match emphasis around colons, counts, and newlines without false-blocking zero', () => {
    const p = botPolicy('claude', 'claude[bot]');
    const blockingLabels = [
      '**Blocking issues:** 1',
      '**Blocking issues**: 1',
      'Blocking issues: **1**',
      '**Blocking issues:** **1**',
      '**Blocking issues:**\n1',
      '**Blocking issues:**\n**1**',
      '**Blocking issues: 1**',
      '*Blocking issues:* 1',
      '**Critical bug:** 2',
      '**Actionable findings:** 1',
      '**Unresolved issues**: 2',
      'Actionable comments: **1**',
      '**Unresolved finding:**\n1',
      'Blocking\u200b issues: 1',
    ];
    for (const label of blockingLabels) {
      const body = `## Claude Code Review\n\n${label}`;
      expect(parseClaudeReview(body)?.hasBlockingSignal).toBe(true);
      const s = snapshot();
      s.reviews = [{
        login: 'claude[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(evaluate(s, p).ready).toBe(false);
    }

    // 明確為 0 的計數不可誤判為阻擋訊號
    for (const cleanLabel of ['**Blocking issues:** 0', '**Actionable findings:** 0', '**Unresolved issues**: **0**']) {
      const body = `## Claude Code Review\n\n${cleanLabel}`;
      expect(parseClaudeReview(body)?.hasBlockingSignal).toBe(false);
      const s = snapshot();
      s.reviews = [{
        login: 'claude[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body,
        at: AT_CLEAN,
        inlineCommentCount: 0,
      }];
      expect(evaluate(s, p).ready).toBe(true);
    }

    // **Additional findings** 夾帶 \u200b 時仍須識別為額外問題
    const invisibleAdditional = claudeNothingBlockingBody(true)
      .replace('**Nothing blocking.** The comments below are optional suggestions. There is no need to push a fix for them before merging.\n\n', '')
      .replace('**Additional findings**', '**Additional\u200b findings**');
    expect(parseClaudeReview(invisibleAdditional)?.hasAdditionalFindings).toBe(true);
    const sAdd = snapshot();
    sAdd.reviews = [{
      login: 'claude[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: invisibleAdditional,
      at: AT_CLEAN,
      inlineCommentCount: 0,
    }];
    expect(evaluate(sAdd, p).ready).toBe(false);
  });

  test('isClaudeReview recognizes zero-space, tab, multi-space, and newline bhfs/bhrv receipts to invalidate stale clean reviews', () => {
    const p = botPolicy('claude', 'claude[bot]');
    const receiptVariants = [
      `<!--bhfs:${'1'.repeat(48)} -->\n<!--bhrv:${'2'.repeat(16)} -->`,
      `<!--\tbhfs:${'1'.repeat(48)} -->\n<!--\tbhrv:${'2'.repeat(16)} -->`,
      `<!--   bhfs:${'1'.repeat(48)} -->`,
      `<!--\nbhfs:${'1'.repeat(48)} -->`,
      `<!--\nbhrv:${'2'.repeat(16)} -->`,
      `<!--bhrv:${'2'.repeat(16)} -->`,
      `<!-- BHFS:${'1'.repeat(48)} -->`,
    ];
    for (const invalidBody of receiptVariants) {
      expect(parseClaudeReview(invalidBody)).toBeNull();
      expect(isClaudeReview(invalidBody)).toBe(true);
      const s = snapshot();
      s.reviews = [
        {
          login: 'claude[bot]',
          state: 'COMMENTED',
          commit: HEAD,
          body: claudeCleanLgtmBody(),
          at: AT_CLEAN,
          inlineCommentCount: 0,
        },
        {
          login: 'claude[bot]',
          state: 'COMMENTED',
          commit: HEAD,
          body: invalidBody,
          at: AT_LATER,
          inlineCommentCount: 0,
        },
      ];
      expect(evaluate(s, p)).toEqual({ ready: false, reasons: [{ code: 'reviewMissing' }], reviewers: [] });
    }
  });

  test('lazy blockquote continuations are excluded across CodeRabbit, Copilot v1/v2, Claude app-markers, HTML comments, and Codex', () => {
    // 1. CodeRabbit
    const crLazy = '> A previous review said:\n**Actionable comments posted: 0**';
    expect(parseCodeRabbitReview(crLazy)).toBeNull();
    const crSnap = snapshot();
    crSnap.reviews = [{ login: 'coderabbitai[bot]', state: 'COMMENTED', commit: HEAD, body: crLazy, at: AT_CLEAN, inlineCommentCount: 0 }];
    expect(evaluate(crSnap, botPolicy('coderabbit', 'coderabbitai[bot]')).ready).toBe(false);

    // 跨過縮排續行後仍屬於同一引用段落
    const crLazyIndented = '> A previous review said:\n    still quoted\n**Actionable comments posted: 0**';
    expect(parseCodeRabbitReview(crLazyIndented)).toBeNull();

    // 2. Copilot v2 (正文與 HTML comment 標記)
    const cpV2LazyNoOpen = [
      '<!-- ccr-overview-v2 -->',
      '### 🟢 Approval recommended',
      '> Quoted:',
      '**No open issues**',
    ].join('\n');
    expect(parseCopilotReview(cpV2LazyNoOpen)?.cleanSignal).toBe(false);

    const cpV2LazyMarker = [
      '> Quoted:',
      'prefix <!-- ccr-overview-v2 -->',
      '',
      '### 🟢 Approval recommended',
      '**No open issues**',
    ].join('\n');
    expect(parseCopilotReview(cpV2LazyMarker)).toBeNull();

    // 3. Copilot v1
    const cpV1Lazy = [
      '## Pull request overview',
      '',
      '> Previous:',
      'Copilot reviewed 3 out of 3 changed files in this pull request and generated no comments.',
    ].join('\n');
    expect(parseCopilotReview(cpV1Lazy)).toBeNull();

    // 4. Claude app-markers (LGTM 與 HTML comment 收據)
    const claudeLazyLgtm = [
      '> Quoted:',
      'LGTM',
      '',
      `<!-- bhfs:${'1'.repeat(48)} -->`,
      `<!-- bhrv:${'2'.repeat(16)} -->`,
    ].join('\n');
    expect(parseClaudeReview(claudeLazyLgtm)).toBeNull();

    const claudeLazyMarkers = [
      '> Quoted:',
      `prefix <!-- bhfs:${'1'.repeat(48)} -->`,
      `prefix <!-- bhrv:${'2'.repeat(16)} -->`,
      '',
      'LGTM',
    ].join('\n');
    expect(parseClaudeReview(claudeLazyMarkers)).toBeNull();

    // 5. Codex reviewedCommit
    expect(reviewedCommit(`> Quoted:\n**Reviewed commit:** \`${HEAD}\``)).toBeNull();

    // 正向對照：空白行或空引用列 `>` 之後的合法乾淨摘要仍須通過
    expect(parseCodeRabbitReview('> Prior note.\n\n**Actionable comments posted: 0**')?.actionableCount).toBe(0);
    expect(parseCodeRabbitReview('> Prior note.\n>\n**Actionable comments posted: 0**')?.actionableCount).toBe(0);
    expect(reviewedCommit(`> Prior note.\n\n**Reviewed commit:** \`${HEAD}\``)).toBe(HEAD);
    expect(parseCodeRabbitReview('    indented code\n**Actionable comments posted: 0**')?.actionableCount).toBe(0);
    expect(reviewedCommit(`    > not a blockquote\n**Reviewed commit:** \`${HEAD}\``)).toBe(HEAD);
  });

  test('paragraph-interrupting blocks and non-paragraph blockquotes do not swallow subsequent blocking signals or markers', () => {
    const assertBlocked = (
      kind: 'claude' | 'copilot' | 'coderabbit',
      login: string,
      body: string,
    ) => {
      const s = snapshot();
      s.reviews = [{ login, state: 'COMMENTED', commit: HEAD, body, at: AT_CLEAN, inlineCommentCount: 0 }];
      expect(evaluate(s, botPolicy(kind, login)).ready).toBe(false);
    };

    // 1–5. Claude：`> Previous note` 後接 CommonMark 可中斷段落的區塊，不可誤吞後續阻擋計數
    const claudeInterruptions = [
      ['heading', '### Prior heading'],
      ['bullet list', '- prior item'],
      ['thematic break', '---'],
      ['HTML comment', '<!-- prior comment -->'],
      ['ordered list', '1. prior item'],
    ] as const;
    for (const [, interruptLine] of claudeInterruptions) {
      const body = [
        '## Claude Code Review',
        '',
        'Summary.',
        '',
        '> Previous note',
        interruptLine,
        '**Blocking issues**: 1',
      ].join('\n');
      expect(parseClaudeReview(body)?.hasBlockingSignal).toBe(true);
      assertBlocked('claude', 'claude[bot]', body);
    }

    // 6–9. Claude：引用內為非段落區塊時不得開啟引用段落狀態，否則會誤吞緊隨的阻擋計數
    const claudeQuotedBlocks = [
      ['quoted heading', '> # Prior heading'],
      ['quoted hr', '> ---'],
      ['quoted fence', '> ```'],
      ['quoted comment', '> <!-- prior comment -->'],
    ] as const;
    for (const [, quotedLine] of claudeQuotedBlocks) {
      const body = [
        '## Claude Code Review',
        '',
        'Summary.',
        '',
        quotedLine,
        '**Blocking issues**: 1',
      ].join('\n');
      expect(parseClaudeReview(body)?.hasBlockingSignal).toBe(true);
      assertBlocked('claude', 'claude[bot]', body);
    }

    // 10–11. Copilot v2：`> Previous note` 後的重複標記與變更建議標題仍須被偵測並 fail closed
    const cpDup = `${copilotV2CleanBody()}\n\n> Previous note\n<!-- ccr-overview-v2 -->`;
    expect(parseCopilotReview(cpDup)).toBeNull();
    assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpDup);

    const cpChanges = `${copilotV2CleanBody()}\n\n> Previous note\n### 🔴 Changes recommended`;
    expect(parseCopilotReview(cpChanges)?.cleanSignal).toBe(false);
    assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpChanges);

    // 12–13. CodeRabbit：`> Previous note\n### Details` 後的 diff 外意見數與衝突 SHA 仍須攔下
    const crHeader = [
      '<!-- coderabbit-ai-generated:v1 -->',
      '',
      '**Actionable comments posted: 0**',
      '',
      `Files that changed from the base of the PR and between ${BASE} and ${HEAD}.`,
      '',
      '> Previous note',
      '### Details',
    ];
    const crOutside = [...crHeader, 'Outside diff range comments (2)'].join('\n');
    expect(parseCodeRabbitReview(crOutside)?.outsideDiffCount).toBe(2);
    assertBlocked('coderabbit', 'coderabbitai[bot]', crOutside);

    const crConflict = [...crHeader, `**Reviewed Commit:** \`${OTHER_HEAD}\``].join('\n');
    expect(parseCodeRabbitReview(crConflict)).toBeNull();
    assertBlocked('coderabbit', 'coderabbitai[bot]', crConflict);

    // 對照驗證：真正的 lazy blockquote continuation 仍須 fail closed
    const lazyCr = '> Quoted:\n**Actionable comments posted: 0**';
    expect(parseCodeRabbitReview(lazyCr)).toBeNull();
    assertBlocked('coderabbit', 'coderabbitai[bot]', lazyCr);

    // CommonMark §4.6 第 1 類 <textarea> 亦可中斷引用段落，不得誤吞後續阻擋訊號或重複標記
    const claudeTextarea = [
      '## Claude Code Review',
      '',
      'Summary.',
      '',
      '> Previous note',
      '<textarea>',
      '**Blocking issues**: 1',
    ].join('\n');
    expect(parseClaudeReview(claudeTextarea)?.hasBlockingSignal).toBe(true);
    assertBlocked('claude', 'claude[bot]', claudeTextarea);

    const cpTextareaDup = `${copilotV2CleanBody()}\n\n> Previous note\n<textarea>\n<!-- ccr-overview-v2 -->`;
    expect(parseCopilotReview(cpTextareaDup)).toBeNull();
    assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpTextareaDup);

    // 有效前導零起始編號 1 的非空有序清單可中斷引用段落（CommonMark §5.2）
    const claudeLeadingZeroOne = [
      '## Claude Code Review',
      '',
      'Summary.',
      '',
      '> Previous note',
      '01. prior item',
      '**Blocking issues**: 1',
    ].join('\n');
    expect(parseClaudeReview(claudeLeadingZeroOne)?.hasBlockingSignal).toBe(true);
    assertBlocked('claude', 'claude[bot]', claudeLeadingZeroOne);

    // 引用開頭即為縮排程式碼（非段落延續中）時，不得開啟引用段落誤吞後續阻擋訊號
    const claudeOpeningQuotedIndent = [
      '## Claude Code Review',
      '',
      'Summary.',
      '',
      '>     code',
      '**Blocking issues**: 1',
    ].join('\n');
    expect(parseClaudeReview(claudeOpeningQuotedIndent)?.hasBlockingSignal).toBe(true);
    assertBlocked('claude', 'claude[bot]', claudeOpeningQuotedIndent);
  });

  test('quoted list items and non-interrupting lines keep lazy blockquote continuations rejected across all parsers', () => {
    const assertBlocked = (
      kind: 'claude' | 'copilot' | 'coderabbit',
      login: string,
      body: string,
    ) => {
      const s = snapshot();
      s.reviews = [{ login, state: 'COMMENTED', commit: HEAD, body, at: AT_CLEAN, inlineCommentCount: 0 }];
      expect(evaluate(s, botPolicy(kind, login)).ready).toBe(false);
    };

    const assertLazyPrefixRejected = (prefixLines: string[]) => {
      const prefix = prefixLines.join('\n');

      // CodeRabbit
      const crBody = `${prefix}\n**Actionable comments posted: 0**`;
      expect(parseCodeRabbitReview(crBody)).toBeNull();
      assertBlocked('coderabbit', 'coderabbitai[bot]', crBody);

      // Copilot v1
      const cpV1Body = [
        '## Pull request overview',
        '',
        prefix,
        'Copilot reviewed 3 out of 3 changed files in this pull request and generated no comments.',
      ].join('\n');
      expect(parseCopilotReview(cpV1Body)).toBeNull();
      assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpV1Body);

      // Copilot v2 正文與 HTML comment 標記
      const cpV2NoOpen = [
        '<!-- ccr-overview-v2 -->',
        '### 🟢 Approval recommended',
        prefix,
        '**No open issues**',
      ].join('\n');
      expect(parseCopilotReview(cpV2NoOpen)?.cleanSignal).toBe(false);
      assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpV2NoOpen);

      const cpV2Marker = [
        prefix,
        'prefix <!-- ccr-overview-v2 -->',
        '',
        '### 🟢 Approval recommended',
        '**No open issues**',
      ].join('\n');
      expect(parseCopilotReview(cpV2Marker)).toBeNull();
      assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpV2Marker);

      // Claude app-markers（LGTM 與 HTML comment 收據）
      const claudeLgtm = [
        prefix,
        'LGTM',
        '',
        `<!-- bhfs:${'1'.repeat(48)} -->`,
        `<!-- bhrv:${'2'.repeat(16)} -->`,
      ].join('\n');
      expect(parseClaudeReview(claudeLgtm)).toBeNull();
      assertBlocked('claude', 'claude[bot]', claudeLgtm);

      const claudeMarkers = [
        prefix,
        `prefix <!-- bhfs:${'1'.repeat(48)} -->`,
        `prefix <!-- bhrv:${'2'.repeat(16)} -->`,
        '',
        'LGTM',
      ].join('\n');
      expect(parseClaudeReview(claudeMarkers)).toBeNull();
      assertBlocked('claude', 'claude[bot]', claudeMarkers);

      // Codex reviewedCommit
      expect(reviewedCommit(`${prefix}\n**Reviewed commit:** \`${HEAD}\``)).toBeNull();
    };

    // 引用內清單項可開啟段落，後續無引用列皆為 lazy continuation
    const quotedListOpeners = [
      ['> - Quoted:'],
      ['> * x'],
      ['> + x'],
      ['> 1. x'],
      ['> 2. x'],
      ['> > -'],
    ];
    for (const prefixLines of quotedListOpeners) {
      assertLazyPrefixRejected(prefixLines);
    }

    // 不可中斷段落的清單行（2. x、10 位數 0000000001. x、空 -、空 1.）與段落內引用縮排程式碼皆不得結束引用段落
    const nonInterruptingContinuations = [
      ['> Quoted:', '2. x'],
      ['> Quoted:', '0000000001. x'],
      ['> Quoted:', '-'],
      ['> Quoted:', '1.'],
      ['> Quoted:', '>     code'],
    ];
    for (const prefixLines of nonInterruptingContinuations) {
      assertLazyPrefixRejected(prefixLines);
    }

    // 依 CommonMark §2.2，引用標記後 Tab 未達 4 欄縮排時仍開啟段落，後續無引用列皆為 lazy continuation
    const tabIndentParagraphOpeners = [
      ['> \tfoo'],
      [' > \tfoo'],
      ['   > \tfoo'],
      ['>\tfoo'],
      ['   >\tfoo'],
    ];
    for (const prefixLines of tabIndentParagraphOpeners) {
      assertLazyPrefixRejected(prefixLines);
    }

    // 依 CommonMark §4.6 第 1 類，閉合或自閉合 textarea 標籤不可中斷引用段落，後續無引用列須維持 lazy continuation
    const nonInterruptingType1Tags = [
      ['> Previous note', '</textarea>'],
      ['> Previous note', '<textarea/>'],
    ];
    for (const prefixLines of nonInterruptingType1Tags) {
      assertLazyPrefixRejected(prefixLines);
    }
  });

  test('deeper nested blockquote indented code interrupts outer blockquote paragraph across parsers', () => {
    const assertBlocked = (
      kind: 'claude' | 'copilot' | 'coderabbit',
      login: string,
      body: string,
    ) => {
      const s = snapshot();
      s.reviews = [{ login, state: 'COMMENTED', commit: HEAD, body, at: AT_CLEAN, inlineCommentCount: 0 }];
      expect(evaluate(s, botPolicy(kind, login)).ready).toBe(false);
    };

    const nestedIndentPrefixes = [
      ['> Quoted:', '> >     nested code'],
      ['> > Quoted:', '> > >     code'],
    ];

    for (const prefixLines of nestedIndentPrefixes) {
      const prefix = prefixLines.join('\n');

      // Claude：內層巢狀縮排程式碼結束外層引用段落，後續阻擋訊號須保持有效
      const claudeBody = [
        '## Claude Code Review',
        '',
        'Summary.',
        '',
        prefix,
        '**Blocking issues**: 1',
      ].join('\n');
      expect(parseClaudeReview(claudeBody)?.hasBlockingSignal).toBe(true);
      assertBlocked('claude', 'claude[bot]', claudeBody);

      // Copilot v2：後續重複標記（HTML 註解掃描）不可被吞掉
      const cpDupBody = `${copilotV2CleanBody()}\n\n${prefix}\n<!-- ccr-overview-v2 -->`;
      expect(parseCopilotReview(cpDupBody)).toBeNull();
      assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpDupBody);

      // CodeRabbit：後續範圍外意見與衝突 SHA 不可被吞掉
      const crOutsideBody = `${coderabbitCleanBody()}\n\n${prefix}\nOutside diff range comments (2)`;
      expect(parseCodeRabbitReview(crOutsideBody)?.outsideDiffCount).toBe(2);
      assertBlocked('coderabbit', 'coderabbitai[bot]', crOutsideBody);

      const crDupBatchBody = `${coderabbitCleanBody()}\n\n${prefix}\n<!-- coderabbit-review-publication v1 publication=1 attempt=1 batch=1/2 -->`;
      expect(parseCodeRabbitReview(crDupBatchBody)?.batchIncomplete).toBe(true);
      assertBlocked('coderabbit', 'coderabbitai[bot]', crDupBatchBody);
    }

    // 對照：較淺層 lazy continuation 後同原深度的縮排程式碼仍須 fail closed，不可誤判為中斷
    const shallowThenSameDepth = '> > Quoted:\n> foo\n> >     code\n**Actionable comments posted: 0**';
    expect(parseCodeRabbitReview(shallowThenSameDepth)).toBeNull();
    assertBlocked('coderabbit', 'coderabbitai[bot]', shallowThenSameDepth);

    const shallowNonInterrupting = '> > Quoted:\n> foo\n> >     code';
    const cpV2ShallowMarker = [
      shallowNonInterrupting,
      'prefix <!-- ccr-overview-v2 -->',
      '',
      '### 🟢 Approval recommended',
      '**No open issues**',
    ].join('\n');
    expect(parseCopilotReview(cpV2ShallowMarker)).toBeNull();
    assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpV2ShallowMarker);

    const claudeShallowLgtm = [
      shallowNonInterrupting,
      'LGTM',
      '',
      `<!-- bhfs:${'1'.repeat(48)} -->`,
      `<!-- bhrv:${'2'.repeat(16)} -->`,
    ].join('\n');
    expect(parseClaudeReview(claudeShallowLgtm)).toBeNull();
    assertBlocked('claude', 'claude[bot]', claudeShallowLgtm);

    // 較淺層可中斷清單項依 CommonMark §5.1–§5.2 會關閉內層引用並於較淺層開啟新段落，後續較深縮排程式碼須結束引用段落
    const shallowInterruptingListPrefixes = [
      ['> > Quoted:', '> - item', '> >     code'],
      ['> > Quoted:', '> 1. item', '> >     code'],
      ['> > Quoted:', '> * item', '> >     code'],
      ['> > Quoted:', '> + item', '> >     code'],
      ['> > Quoted:', '> 1) item', '> >     code'],
      ['> > Quoted:', '> 000000001. item', '> >     code'],
      ['> > Quoted:', '> \t- item', '> >     code'],
      ['> > > Quoted:', '> > 1. item', '> > >     code'],
    ];

    for (const prefixLines of shallowInterruptingListPrefixes) {
      const prefix = prefixLines.join('\n');

      // Claude：阻擋訊號不可被吞掉
      const claudeBody = [
        '## Claude Code Review',
        '',
        'Summary.',
        '',
        prefix,
        '**Blocking issues**: 1',
      ].join('\n');
      expect(parseClaudeReview(claudeBody)?.hasBlockingSignal).toBe(true);
      assertBlocked('claude', 'claude[bot]', claudeBody);

      // Copilot v2：後續重複 HTML 註解標記不可被吞掉
      const cpDupBody = `${copilotV2CleanBody()}\n\n${prefix}\n<!-- ccr-overview-v2 -->`;
      expect(parseCopilotReview(cpDupBody)).toBeNull();
      assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpDupBody);

      // CodeRabbit：後續範圍外意見與未完成 batch 標記皆須保持有效
      const crOutsideBody = `${coderabbitCleanBody()}\n\n${prefix}\nOutside diff range comments (2)`;
      expect(parseCodeRabbitReview(crOutsideBody)?.outsideDiffCount).toBe(2);
      assertBlocked('coderabbit', 'coderabbitai[bot]', crOutsideBody);

      const crDupBatchBody = `${coderabbitCleanBody()}\n\n${prefix}\n<!-- coderabbit-review-publication v1 publication=1 attempt=1 batch=1/2 -->`;
      expect(parseCodeRabbitReview(crDupBatchBody)?.batchIncomplete).toBe(true);
      assertBlocked('coderabbit', 'coderabbitai[bot]', crDupBatchBody);
    }

    // 對照：> Previous note\n<textarea> 開頭標籤仍維持中斷語意
    const claudeTextarea = [
      '## Claude Code Review',
      '',
      'Summary.',
      '',
      '> Previous note',
      '<textarea>',
      '**Blocking issues**: 1',
    ].join('\n');
    expect(parseClaudeReview(claudeTextarea)?.hasBlockingSignal).toBe(true);
    assertBlocked('claude', 'claude[bot]', claudeTextarea);
  });

  test('activeHtmlCommentMarkers keeps trailing markers after --> on blank-line closed HTML comments', () => {
    for (const sep of ['    ', '\t', '> ']) {
      // Copilot v2：不得藉 `-->    <!-- ccr-overview-v2 -->` 吞掉第二個衝突標記
      const dupCopilot = `${copilotV2CleanBody()}\n<!-- outer\n\n-->${sep}<!-- ccr-overview-v2 -->`;
      expect(parseCopilotReview(dupCopilot)).toBeNull();

      // Claude：不得藉 `-->    <!-- bhfs:... -->` 吞掉第二個重複收據
      const dupClaude = `${claudeCleanLgtmBody()}\n<!-- outer\n\n-->${sep}<!-- bhfs:${'f'.repeat(48)} -->`;
      expect(parseClaudeReview(dupClaude)).toBeNull();

      // CodeRabbit：尾隨在 `-->` 後的未完成 batch 標記仍須進入 activeComments 被攔下
      const dupCrBatch = `${coderabbitCleanBody()}\n<!-- outer\n\n-->${sep}<!-- coderabbit-review-publication v1 publication=1 attempt=1 batch=1/2 -->`;
      expect(parseCodeRabbitReview(dupCrBatch)?.batchIncomplete).toBe(true);
    }
  });

  test('CodeRabbit publication trailing attributes, invisible negative checks, GFM alerts, and linear-time scanning', () => {
    // 尾隨屬性：partial=true 或 batch=1/2 必須阻擋，batch=1/1 partial=false 仍可通過
    const partialBatch = `${coderabbitCleanBody()}\n<!-- coderabbit-review-publication v1 publication=1 attempt=1 batch=1/2 partial=true -->`;
    expect(isCodeRabbitFailure(partialBatch)).toBe(true);
    expect(parseCodeRabbitReview(partialBatch)?.batchIncomplete).toBe(true);

    const partialOneOfOne = `${coderabbitCleanBody()}\n<!-- coderabbit-review-publication v1 publication=1 attempt=1 batch=1/1 partial=true -->`;
    expect(isCodeRabbitFailure(partialOneOfOne)).toBe(true);
    expect(parseCodeRabbitReview(partialOneOfOne)?.batchIncomplete).toBe(true);

    const malformedPub = `${coderabbitCleanBody()}\n<!-- coderabbit-review-publication v1 publication=1 -->`;
    expect(isCodeRabbitFailure(malformedPub)).toBe(true);
    expect(parseCodeRabbitReview(malformedPub)?.batchIncomplete).toBe(true);

    const completeExtraAttr = `${coderabbitCleanBody()}\n<!-- coderabbit-review-publication v1 publication=1 attempt=1 batch=1/1 partial=false -->`;
    expect(isCodeRabbitFailure(completeExtraAttr)).toBe(false);
    expect(parseCodeRabbitReview(completeExtraAttr)?.batchIncomplete).toBe(false);

    // CodeRabbit 負向／SHA 衝突檢查須忽略隱形字元
    const invisibleOutside = `${coderabbitCleanBody()}\nOutside diff range comments\u200b (2)`;
    expect(parseCodeRabbitReview(invisibleOutside)?.outsideDiffCount).toBe(2);
    const invisibleBetween = coderabbitCleanBody().replace(`between ${BASE} and ${HEAD}`, `between ${BASE} and\u200b ${OTHER_HEAD}`);
    expect(parseCodeRabbitReview(invisibleBetween)?.statedCommit).toBe(OTHER_HEAD);

    // Copilot 負向計數須忽略隱形字元
    const invisibleCopilot = `${copilotV2CleanBody()}\n<strong>2\u200b open issues</strong>`;
    expect(parseCopilotReview(invisibleCopilot)?.openIssueCount).toBe(2);
    expect(parseCopilotReview(invisibleCopilot)?.cleanSignal).toBe(false);

    // Claude GFM alert 引用區塊中的阻擋訊號不可被一般引用剝除吞掉；程式碼圍欄與一般引用不誤報
    const cautionAlert = '## Claude Code Review\n\nSummary.\n\n> [!CAUTION]\n> 🔴 Critical security bug found.';
    expect(parseClaudeReview(cautionAlert)?.hasBlockingSignal).toBe(true);
    const warningAlert = '## Claude Code Review\n\nSummary.\n\n> [!WARNING]\n> **Blocking issues:** 1';
    expect(parseClaudeReview(warningAlert)?.hasBlockingSignal).toBe(true);
    const fencedAlert = '## Claude Code Review\n\nSummary.\n\n```md\n> [!CAUTION]\n> 🔴 example\n```';
    expect(parseClaudeReview(fencedAlert)?.hasBlockingSignal).toBe(false);
    const plainQuoteRed = '## Claude Code Review\n\nSummary.\n\n> Earlier review noted 🔴 already fixed.';
    expect(parseClaudeReview(plainQuoteRed)?.hasBlockingSignal).toBe(false);

    // 線性時間防護（114 KB 重複前綴與 81 KB 不同長度反引號序列）
    const repeatedPrefix = '<!-- coderabbit-review-publication v1 '.repeat(3000);
    const t0 = performance.now();
    expect(isCodeRabbitFailure(repeatedPrefix)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(100);

    const distinctTicks = Array.from({ length: 400 }, (_, i) => '`'.repeat(i + 1)).join(' ');
    const t1 = performance.now();
    expect(parseCodeRabbitReview(`${distinctTicks}\n\n**Actionable comments posted: 0**`)?.actionableCount).toBe(0);
    expect(performance.now() - t1).toBeLessThan(100);
  });

  test('CommonMark type 1 HTML blocks (<pre>/<script>/<style>/<textarea>) are excluded from clean review evidence', () => {
    const assertBlocked = (
      kind: 'claude' | 'copilot' | 'coderabbit',
      login: string,
      body: string,
    ) => {
      const s = snapshot();
      s.reviews = [{ login, state: 'COMMENTED', commit: HEAD, body, at: AT_CLEAN, inlineCommentCount: 0 }];
      expect(evaluate(s, botPolicy(kind, login)).ready).toBe(false);
    };

    const htmlWrappers: Array<[string, string]> = [
      ['<pre>', '</pre>'],
      ['<PRE class="code">', '</PRE>'],
      ['<script>', '</script>'],
      ['<style>', '</style>'],
      ['<textarea>', '</textarea>'],
      ['Note\n<pre>', '</pre>'],
    ];

    for (const [open, close] of htmlWrappers) {
      // CodeRabbit：多行與單行 HTML 程式碼區塊不可滿足乾淨審查證據
      const crBody = `${open}\n**Actionable comments posted: 0**\n${close}`;
      expect(parseCodeRabbitReview(crBody)).toBeNull();
      assertBlocked('coderabbit', 'coderabbitai[bot]', crBody);

      // Copilot v2：HTML 區塊內的 marker 與核准文字皆不可通過
      const cpV2Body = `${open}\n${copilotV2CleanBody()}\n${close}`;
      expect(parseCopilotReview(cpV2Body)).toBeNull();
      assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpV2Body);

      // Copilot v1：標題外的 review 計數包在 HTML 區塊內不可通過
      const cpV1Body = [
        '## Pull request overview',
        '',
        open,
        'Copilot reviewed 2 out of 2 changed files in this pull request and generated no comments.',
        close,
      ].join('\n');
      expect(parseCopilotReview(cpV1Body)).toBeNull();
      assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpV1Body);

      // Claude：app-markers 收據包在 HTML 區塊內不可通過
      const claudeBody = [
        open,
        'LGTM',
        `<!-- bhfs:${'1'.repeat(48)} -->`,
        `<!-- bhrv:${'2'.repeat(16)} -->`,
        close,
      ].join('\n');
      expect(parseClaudeReview(claudeBody)).toBeNull();
      assertBlocked('claude', 'claude[bot]', claudeBody);

      // reviewedCommit：HTML 區塊內的 commit 宣告不可採信
      expect(reviewedCommit(`${open}\n**Reviewed commit:** \`${HEAD}\`\n${close}`)).toBeNull();
    }

    // 單行與未閉合 <pre> 皆須 fail closed
    expect(parseCodeRabbitReview('<pre>**Actionable comments posted: 0**</pre>')).toBeNull();
    expect(parseCodeRabbitReview('<pre>\n**Actionable comments posted: 0**')).toBeNull();
    assertBlocked('coderabbit', 'coderabbitai[bot]', '<pre>**Actionable comments posted: 0**</pre>');
    assertBlocked('coderabbit', 'coderabbitai[bot]', '<pre>\n**Actionable comments posted: 0**');

    // 對照：合法審查內含 <pre> 範例後，區塊閉合後的真實阻擋訊號與有效標記仍須正常生效
    const claudeWithPreThenBlocking = [
      '## Claude Code Review',
      '',
      'Summary.',
      '',
      '<pre>',
      'example code',
      '</pre>',
      '**Blocking issues:** 1',
    ].join('\n');
    expect(parseClaudeReview(claudeWithPreThenBlocking)?.hasBlockingSignal).toBe(true);
    assertBlocked('claude', 'claude[bot]', claudeWithPreThenBlocking);

    const crCleanWithPreExample = `${coderabbitCleanBody()}\n\n<pre>\nconst ok = true;\n</pre>`;
    expect(parseCodeRabbitReview(crCleanWithPreExample)?.actionableCount).toBe(0);
    const crSameLinePreThenOutside = `${coderabbitCleanBody()}\n\n<pre>const x = 1;</pre>\nOutside diff range comments (1)`;
    expect(parseCodeRabbitReview(crSameLinePreThenOutside)?.outsideDiffCount).toBe(1);
    assertBlocked('coderabbit', 'coderabbitai[bot]', crSameLinePreThenOutside);

    // GFM §6.11 禁用標籤（textarea/script/style）後方負向訊號、重複標記、衝突 SHA、GFM alert 與跨標籤閉合（CommonMark §4.6）皆須 fail closed
    const cpTextareaChanges = `${copilotV2CleanBody()}\n\n<textarea>\n### 🔴 Changes recommended\n**2 open issues**`;
    expect(parseCopilotReview(cpTextareaChanges)?.cleanSignal).toBe(false);
    expect(parseCopilotReview(cpTextareaChanges)?.openIssueCount).toBe(2);
    assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpTextareaChanges);

    const cpScriptOpenIssues = `${copilotV2CleanBody()}\n\n<script>\n**2 open issues**`;
    expect(parseCopilotReview(cpScriptOpenIssues)?.cleanSignal).toBe(false);
    expect(parseCopilotReview(cpScriptOpenIssues)?.openIssueCount).toBe(2);
    assertBlocked('copilot', 'copilot-pull-request-reviewer[bot]', cpScriptOpenIssues);

    const crCrossTagClose = '**Actionable comments posted: 0**\n\n<pre>\n<textarea>\n</script>\nOutside diff range comments (2)\n</pre>';
    expect(parseCodeRabbitReview(crCrossTagClose)?.outsideDiffCount).toBe(2);
    assertBlocked('coderabbit', 'coderabbitai[bot]', crCrossTagClose);

    const crCrossTagBatch = '**Actionable comments posted: 0**\n\n<pre>\n<textarea>\n</script>\n<!-- coderabbit-review-publication v1 publication=1 attempt=1 batch=1/2 -->\n</pre>';
    expect(parseCodeRabbitReview(crCrossTagBatch)?.batchIncomplete).toBe(true);
    assertBlocked('coderabbit', 'coderabbitai[bot]', crCrossTagBatch);

    const otherSha = 'f'.repeat(40);
    const claudeConflictSha = `## Claude Code Review\n\n**Nothing blocking.**\n\n**Reviewed commit:** \`${HEAD}\`\n\n<textarea>\n**Reviewed commit:** \`${otherSha}\``;
    expect(parseClaudeReview(claudeConflictSha)).toBeNull();
    assertBlocked('claude', 'claude[bot]', claudeConflictSha);

    const claudeDupMarker = `${claudeCleanLgtmBody()}\n\n<textarea>\n<!-- bhfs:${'f'.repeat(48)} -->`;
    expect(parseClaudeReview(claudeDupMarker)).toBeNull();
    assertBlocked('claude', 'claude[bot]', claudeDupMarker);

    const claudeAdditional = '## Claude Code Review\n\nSummary.\n\n<textarea>\n**Additional findings**\n- Bug';
    expect(parseClaudeReview(claudeAdditional)?.hasAdditionalFindings).toBe(true);
    assertBlocked('claude', 'claude[bot]', claudeAdditional);

    const claudeTextareaAlert = '## Claude Code Review\n\n**Nothing blocking.**\n\n<textarea>\n> [!CAUTION]\n> **Blocking issues**: 1';
    expect(parseClaudeReview(claudeTextareaAlert)?.hasBlockingSignal).toBe(true);
    assertBlocked('claude', 'claude[bot]', claudeTextareaAlert);
  });
});
