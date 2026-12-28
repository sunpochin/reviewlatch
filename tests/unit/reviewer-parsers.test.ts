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
  isInlineCountReviewKind,
  parseClaudeReview,
  parseCodeRabbitReview,
  parseCopilotReview,
  parsePolicy,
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

describe('live adapter & auditHistory integration for CodeRabbit, Claude, Copilot', () => {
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
