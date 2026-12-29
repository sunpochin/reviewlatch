/* 檔案用途：驗證放行與失效邊界；所在層：單元測試；主要關聯：gate.ts。 */
import { describe, expect, test } from 'bun:test';
import { completedCodexSummary, evaluate, isCleanGeminiReview, isGeminiFailure, isGeminiReview, reviewedCommit } from '../../src/gate.ts';
import { parsePolicy } from '../../src/policy.ts';
import { parseSnapshot } from '../../src/model.ts';
import { HEAD, policy, snapshot } from '../fixtures.ts';

describe('review evidence', () => {
  test('accepts a current approval and a successful check from its configured app', () => {
    expect(evaluate(snapshot(), policy())).toEqual({ ready: true, reasons: [], reviewers: ['reviewer-example'] });
  });
  test.each(['commit', 'author', 'retarget', 'dismissal', 'untrusted'])('rejects %s evidence', (kind) => {
    const s = snapshot();
    if (kind === 'commit') s.reviews[0]!.commit = 'c'.repeat(40);
    if (kind === 'author') s.author = 'reviewer-example';
    if (kind === 'retarget') s.lastBaseChange = '2026-01-03T00:00:00.000Z';
    if (kind === 'dismissal') s.reviews.push({ ...s.reviews[0]!, state: 'DISMISSED', at: '2026-01-03T00:00:00.000Z' });
    if (kind === 'untrusted') s.reviews[0]!.login = 'another-example';
    expect(evaluate(s, policy()).reasons).toContainEqual({ code: 'reviewMissing' });
  });
  test('does not invalidate approval for an ordinary later comment', () => {
    const s = snapshot(); s.reviews.push({ ...s.reviews[0]!, state: 'COMMENTED', at: '2026-01-03T00:00:00.000Z' });
    expect(evaluate(s, policy()).ready).toBe(true);
  });
  test('blocks an outstanding change request even from another reviewer', () => {
    const s = snapshot(); s.reviews.push({ ...s.reviews[0]!, login: 'another-example', state: 'CHANGES_REQUESTED' });
    expect(evaluate(s, policy()).reasons).toContainEqual({ code: 'changesRequested' });
  });
  test('Codex comments need a version statement tied to this head', () => {
    const s = snapshot(), p = policy(); p.review.kind = 'codex'; s.reviews[0]!.state = 'COMMENTED';
    expect(evaluate(s, p).ready).toBe(false);
    s.reviews[0]!.body = `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``;
    expect(evaluate(s, p).ready).toBe(true);
    s.reviews[0]!.body = '**Reviewed commit:** `ccccccc`';
    expect(evaluate(s, p).ready).toBe(false);
  });
  test('does not confuse a reaction or malformed marker with a review', () => {
    expect(reviewedCommit('👍 looks good')).toBeNull();
    expect(reviewedCommit('**Reviewed commit:** `123`')).toBeNull();
    const validSummary = [
      '<!-- codex-pull-request-review-summary -->',
      `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${HEAD}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->`,
      '| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-26T00:51:41.467300Z">2026-12-26T00:51:41.467300Z</relative-time> | `' + HEAD.slice(0, 7) + '` | PR opened |',
    ].join('\n');
    expect(completedCodexSummary(validSummary)?.sha).toBe(HEAD);
    expect(completedCodexSummary(validSummary.replace('"has_unresolved_findings":false', '"has_unresolved_findings":true'))).toBeNull();
    expect(completedCodexSummary(validSummary.replace(':v1 ', ':v2 '))).toBeNull();
  });
  test('counts distinct trusted reviewers', () => {
    const s = snapshot(), p = policy(); p.review.logins.push('second-example'); p.review.minimum = 2;
    s.reviews.push({ ...s.reviews[0]! });
    expect(evaluate(s, p).ready).toBe(false);
    s.reviews.push({ ...s.reviews[0]!, login: 'second-example' });
    expect(evaluate(s, p).ready).toBe(true);
  });
  test('Gemini mode requires current-head ## Code Review with 0 inline comments and no failure banner', () => {
    const p = parsePolicy({ ...policy(), review: { kind: 'gemini', logins: ['gemini-code-assist[bot]'], minimum: 1 } });
    const cleanBody = [
      '## Code Review',
      '',
      'This PR updates quota fallback and rate limit handling. As there are no review comments provided, I have no further feedback to offer.',
      '',
      '<sub>**Note:** Security Review did not run due to the size of the PR.</sub>',
    ].join('\n');

    const s = snapshot();
    s.reviews = [{
      login: 'gemini-code-assist[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: cleanBody,
      at: '2026-01-02T00:00:00.000Z',
      inlineCommentCount: 0,
    }];
    expect(isGeminiReview(cleanBody)).toBe(true);
    expect(isCleanGeminiReview(s.reviews[0]!)).toBe(true);
    expect(evaluate(s, p)).toEqual({ ready: true, reasons: [], reviewers: ['gemini-code-assist[bot]'] });

    // 缺少 inlineCommentCount 時必須 fail closed。
    const missingCount = snapshot();
    missingCount.reviews = [{
      login: 'gemini-code-assist[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: cleanBody,
      at: '2026-01-02T00:00:00.000Z',
    }];
    expect(evaluate(missingCount, p).ready).toBe(false);

    // 即使所有討論串都已結案，若該次審查附帶 inlineCommentCount > 0 仍不可放行。
    const withInline = snapshot();
    withInline.threads = [];
    withInline.reviews = [{
      login: 'gemini-code-assist[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: cleanBody,
      at: '2026-01-02T00:00:00.000Z',
      inlineCommentCount: 1,
    }];
    expect(evaluate(withInline, p).ready).toBe(false);

    // 配額耗盡或無法完成審查的訊息不可通過。
    const quotaError = snapshot();
    quotaError.reviews = [{
      login: 'gemini-code-assist[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: '## Code Review\n\nYou have reached your daily quota limit. Unable to complete code review.',
      at: '2026-01-02T00:00:00.000Z',
      inlineCommentCount: 0,
    }];
    expect(evaluate(quotaError, p).ready).toBe(false);

    // 空留言或單純回覆留言不能當成有效審查，但較新的失敗／含行內意見審查必須覆寫同時刻或較早的乾淨審查。
    const emptyReply = snapshot();
    emptyReply.reviews = [{
      login: 'gemini-code-assist[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: '',
      at: '2026-01-02T00:00:00.000Z',
      inlineCommentCount: 0,
    }];
    expect(evaluate(emptyReply, p).ready).toBe(false);

    const sameTimestampTie = snapshot();
    sameTimestampTie.reviews = [
      { ...s.reviews[0]! },
      { ...s.reviews[0]!, inlineCommentCount: 2 },
    ];
    expect(evaluate(sameTimestampTie, p).ready).toBe(false);

    // 較新的無標題失敗／配額審查必須作廢先前的乾淨審查（fail closed）。
    const newerHeadinglessFailure = snapshot();
    newerHeadinglessFailure.reviews = [
      { ...s.reviews[0]! },
      {
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: 'Unable to complete code review.',
        at: '2026-01-02T00:05:00.000Z',
        inlineCommentCount: 0,
      },
    ];
    expect(isGeminiFailure('Unable to complete code review.')).toBe(true);
    expect(evaluate(newerHeadinglessFailure, p).ready).toBe(false);

    const newerHeadinglessQuota = snapshot();
    newerHeadinglessQuota.reviews = [
      { ...s.reviews[0]! },
      {
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: 'You have reached your daily quota limit.',
        at: '2026-01-02T00:05:00.000Z',
        inlineCommentCount: 0,
      },
    ];
    expect(evaluate(newerHeadinglessQuota, p).ready).toBe(false);

    // 同時刻一筆乾淨審查與一筆無標題失敗審查必須 fail closed。
    const sameTimestampFailureTie = snapshot();
    sameTimestampFailureTie.reviews = [
      { ...s.reviews[0]! },
      {
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: 'Unable to complete code review.',
        at: '2026-01-02T00:00:00.000Z',
        inlineCommentCount: 0,
      },
    ];
    expect(evaluate(sameTimestampFailureTie, p).ready).toBe(false);

    // 單純非失敗回覆（無 ## Code Review 且 inlineCommentCount === 0）不得作廢先前乾淨審查。
    const benignReplyAfterClean = snapshot();
    benignReplyAfterClean.reviews = [
      { ...s.reviews[0]! },
      {
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: 'Thanks for the update!',
        at: '2026-01-02T00:05:00.000Z',
        inlineCommentCount: 0,
      },
    ];
    expect(evaluate(benignReplyAfterClean, p).ready).toBe(true);

    // 先前失敗審查後，若於更晚時間取得最新乾淨 ## Code Review（0 行內意見），仍可通過。
    const cleanAfterFailure = snapshot();
    cleanAfterFailure.reviews = [
      {
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: 'Unable to complete code review.',
        at: '2026-01-01T23:55:00.000Z',
        inlineCommentCount: 0,
      },
      { ...s.reviews[0]! },
    ];
    expect(evaluate(cleanAfterFailure, p).ready).toBe(true);

    // 舊 commit、改過 base 分支、未受信任帳號或作者自審皆不可通過。
    const staleCommit = snapshot();
    staleCommit.reviews = [{ ...s.reviews[0]!, commit: 'c'.repeat(40) }];
    expect(evaluate(staleCommit, p).ready).toBe(false);

    const retargeted = snapshot();
    retargeted.reviews = [{ ...s.reviews[0]! }];
    retargeted.lastBaseChange = '2026-01-03T00:00:00.000Z';
    expect(evaluate(retargeted, p).ready).toBe(false);

    const untrusted = snapshot();
    untrusted.reviews = [{ ...s.reviews[0]!, login: 'another-bot[bot]' }];
    expect(evaluate(untrusted, p).ready).toBe(false);

    const selfAuthor = snapshot();
    selfAuthor.author = 'gemini-code-assist[bot]';
    selfAuthor.reviews = [{ ...s.reviews[0]! }];
    expect(evaluate(selfAuthor, p).ready).toBe(false);
  });
});
describe('merge conditions', () => {
  test.each(['PENDING', 'FAILURE', 'NEUTRAL', 'SKIPPED', 'UNKNOWN'])('rejects a %s check', (state) => {
    const s = snapshot(); s.checks[0]!.state = state; expect(evaluate(s, policy()).ready).toBe(false);
  });
  test('a same-name status cannot impersonate a pinned app', () => {
    const s = snapshot(); s.checks[0]!.appId = null;
    expect(evaluate(s, policy()).reasons).toContainEqual({ code: 'checkMissing', detail: 'test' });
  });
  test('conflicting duplicate checks do not pass', () => {
    const s = snapshot(); s.checks.push({ ...s.checks[0]!, state: 'FAILURE' }); expect(evaluate(s, policy()).ready).toBe(false);
  });
  test.each(['draft', 'closed', 'base', 'mergeable', 'mergeState', 'threads', 'dependents'])('blocks %s', (condition) => {
    const s = snapshot();
    if (condition === 'draft') s.draft = true;
    if (condition === 'closed') s.state = 'CLOSED';
    if (condition === 'base') s.baseBranch = 'unknown';
    if (condition === 'mergeable') s.mergeable = 'UNKNOWN';
    if (condition === 'mergeState') s.mergeState = 'BLOCKED';
    if (condition === 'threads') s.threads.push({ id: 'thread-example', path: 'src/example.ts', resolved: false });
    if (condition === 'dependents') s.dependents.push(8);
    expect(evaluate(s, policy()).reasons.some((r) => r.code === condition)).toBe(true);
  });
  test('release branches require an explicit flag', () => {
    const p = policy(); p.releaseBranches = ['main'];
    expect(evaluate(snapshot(), p).ready).toBe(false);
    expect(evaluate(snapshot(), p, { releaseAuthorized: true }).ready).toBe(true);
  });
  test('review publication does not wait for CI or for its own green status', () => {
    const s = snapshot(); s.checks = []; s.mergeState = 'BLOCKED';
    expect(evaluate(s, policy(), { purpose: 'review' }).ready).toBe(true);
    s.threads.push({ id: 'thread-example', path: 'test.ts', resolved: false });
    expect(evaluate(s, policy(), { purpose: 'review' }).ready).toBe(false);
  });
});
describe('input boundary', () => {
  test('rejects misspelled policy and implicit check provenance', () => {
    expect(() => parsePolicy({ ...policy(), requiredCheck: [] })).toThrow();
    expect(() => parsePolicy({ ...policy(), requiredChecks: [{ name: 'test' }] })).toThrow();
  });
  test('rejects empty safety requirements and duplicate reviewers', () => {
    expect(() => parsePolicy({ ...policy(), requiredChecks: [] })).toThrow();
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: ['Example', 'example'], minimum: 1 } })).toThrow();
  });
  test('does not treat missing evidence as an empty successful response', () => {
    expect(() => parseSnapshot({ ...snapshot(), threads: undefined })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), head: 'aaaaaaa' })).toThrow();
  });
});

describe('external comments gate (#49)', () => {
  const ecPolicy = (overrides: Partial<ReturnType<typeof parsePolicy>['externalComments']> = {}) =>
    parsePolicy({
      ...policy(),
      externalComments: {
        enabled: true,
        trustedLogins: ['Maintainer-Example'],
        allowlistedBots: ['Ci-Bot[bot]'],
        includeLinkedIssues: true,
        ...overrides,
      },
    });

  const makeComment = (overrides: Record<string, unknown> = {}) => ({
    id: 'pr_comment:1',
    source: 'pr_comment',
    login: 'outside-contributor',
    authorType: 'User',
    at: '2026-01-02T01:00:00.000Z',
    url: 'https://github.com/example/project/pull/7#issuecomment-1',
    body: 'Please handle empty input.',
    ...overrides,
  });

  test('omitting externalComments preserves exact policy, snapshot, and decision shapes', () => {
    const p = parsePolicy(policy());
    const s = parseSnapshot(snapshot());
    expect('externalComments' in p).toBe(false);
    expect('externalComments' in s).toBe(false);
    expect(evaluate(s, p)).toEqual({ ready: true, reasons: [], reviewers: ['reviewer-example'] });
  });

  test('blocks external comments in both merge and review purposes and ignores disabled gate', () => {
    const s = parseSnapshot({
      ...snapshot(),
      externalComments: {
        complete: true,
        linkedIssueNumbers: [12],
        comments: [
          makeComment({ id: 'pr_comment:1', source: 'pr_comment' }),
          makeComment({ id: 'pr_review:2', source: 'pr_review', url: 'https://github.com/example/project/pull/7#pullrequestreview-2' }),
          makeComment({ id: 'pr_inline_comment:3', source: 'pr_inline_comment', url: 'https://github.com/example/project/pull/7#discussion_r3' }),
          makeComment({ id: 'linked_issue_comment:example/project#12:4', source: 'linked_issue_comment', issueNumber: 12, url: 'https://github.com/example/project/issues/12#issuecomment-4' }),
        ],
      },
    });

    const disabled = ecPolicy({ enabled: false });
    expect(evaluate(s, disabled)).toEqual({ ready: true, reasons: [], reviewers: ['reviewer-example'] });

    const enabled = ecPolicy();
    for (const purpose of ['merge', 'review'] as const) {
      const decision = evaluate({ ...s, checks: purpose === 'review' ? [] : s.checks }, enabled, { purpose });
      expect(decision.ready).toBe(false);
      expect(decision.reasons.map((r) => r.code)).toEqual([
        'externalHumanComment',
        'externalHumanComment',
        'externalHumanComment',
        'externalHumanComment',
      ]);
      expect(decision.externalCommentBlockers).toHaveLength(4);
    }

    // 正向控制：全部皆為信任帳號與 allowlisted bot 時放行且不附帶 blockers。
    const clean = parseSnapshot({
      ...snapshot(),
      externalComments: {
        complete: true,
        linkedIssueNumbers: [],
        comments: [
          makeComment({ id: 'pr_comment:10', login: 'Maintainer-Example', authorType: 'User' }),
          makeComment({ id: 'pr_comment:11', login: 'ci-bot[bot]', authorType: 'Bot' }),
        ],
      },
    });
    expect(evaluate(clean, enabled)).toEqual({ ready: true, reasons: [], reviewers: ['reviewer-example'] });
  });

  test('never implicitly trusts review.logins or PR author', () => {
    const s = parseSnapshot({
      ...snapshot(),
      externalComments: {
        complete: true,
        linkedIssueNumbers: [],
        comments: [
          makeComment({ id: 'pr_comment:1', login: 'reviewer-example', authorType: 'User' }),
          makeComment({ id: 'pr_comment:2', login: 'author-example', authorType: 'User' }),
        ],
      },
    });
    const decision = evaluate(s, ecPolicy({ trustedLogins: [] }));
    expect(decision.ready).toBe(false);
    expect(decision.externalCommentBlockers).toHaveLength(2);
  });

  test('fails closed on missing/incomplete evidence and malformed JS policy object', () => {
    expect(evaluate(snapshot(), ecPolicy()).reasons).toEqual([{ code: 'externalCommentsIncomplete' }]);
    const incomplete = parseSnapshot({
      ...snapshot(),
      externalComments: { complete: false, linkedIssueNumbers: [], comments: [] },
    });
    expect(evaluate(incomplete, ecPolicy()).reasons).toEqual([{ code: 'externalCommentsIncomplete' }]);
    const badPolicy = { ...policy(), externalComments: { enabled: 'true' } } as unknown as ReturnType<typeof parsePolicy>;
    expect(evaluate(snapshot(), badPolicy).reasons).toEqual([{ code: 'externalCommentsIncomplete' }]);
  });

  test('validates parsePolicy externalComments schema strictly', () => {
    const parsed = ecPolicy({ acknowledgedIds: ['pr_comment:1'] });
    expect(parsed.externalComments).toEqual({
      enabled: true,
      trustedLogins: ['maintainer-example'],
      allowlistedBots: ['ci-bot[bot]'],
      includeLinkedIssues: true,
      acknowledgedIds: ['pr_comment:1'],
    });
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: 'yes', trustedLogins: [], allowlistedBots: [], includeLinkedIssues: false } })).toThrow();
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: true, trustedLogins: [], allowlistedBots: [], includeLinkedIssues: 'false' } })).toThrow();
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: true, trustedLogins: ['Alice', 'alice'], allowlistedBots: [], includeLinkedIssues: false } })).toThrow();
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: true, trustedLogins: [], allowlistedBots: ['Bot', 'bot'], includeLinkedIssues: false } })).toThrow();
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: true, trustedLogins: ['\u212aelvin'], allowlistedBots: [], includeLinkedIssues: false } })).toThrow();
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: true, trustedLogins: [], allowlistedBots: [], includeLinkedIssues: false, extra: true } })).toThrow();
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: true, trustedLogins: [], allowlistedBots: [], includeLinkedIssues: false, acknowledgedIds: ['ok', 'ok'] } })).toThrow();
    expect(() => parsePolicy({ ...policy(), externalComments: { enabled: true, trustedLogins: [], allowlistedBots: [], includeLinkedIssues: false, acknowledgedIds: ['bad\u200bid'] } })).toThrow();
  });

  test('validates parseSnapshot externalComments schema strictly', () => {
    const valid = {
      complete: true,
      linkedIssueNumbers: [5],
      comments: [makeComment({ id: 'linked_issue_comment:example/project#5:9', source: 'linked_issue_comment', issueNumber: 5, url: 'https://github.com/example/project/issues/5#issuecomment-9' })],
    };
    expect(parseSnapshot({ ...snapshot(), externalComments: valid }).externalComments).toEqual(valid);

    // 拒絕多餘鍵、重複 ID、重複 issueNumber、錯誤 URL（http/port/userinfo/非 github.com/控制字元）、隱形字元與錯誤 issueNumber 搭配。
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, extra: 1 } })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, linkedIssueNumbers: [5, 5] } })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment(), makeComment()] } })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment({ issueNumber: 5 })] } })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment({ source: 'linked_issue_comment' })] } })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment({ id: 'id\u200b1' })] } })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment({ login: 'bad\u202elogin' })] } })).toThrow();
    for (const badUrl of [
      'http://github.com/example/project/pull/7#issuecomment-1',
      'https://github.com:443/example/project/pull/7#issuecomment-1',
      'https://user:pass@github.com/example/project/pull/7#issuecomment-1',
      'https://evil.example/example/project/pull/7#issuecomment-1',
      'https://github.com/',
      'https://github.com/example/project/pull/7\n',
      'https://github.com/example/project/pull/7\u009b31m',
      'https://github.com//',
      'https://github.com\\example/project/pull/7',
    ]) {
      expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment({ url: badUrl })] } })).toThrow();
    }
    expect(() => parseSnapshot({
      ...snapshot(),
      externalComments: {
        complete: true,
        linkedIssueNumbers: [],
        comments: [makeComment({ id: 'linked_issue_comment:example/project#5:9', source: 'linked_issue_comment', issueNumber: 5, url: 'https://github.com/example/project/issues/5#issuecomment-9' })],
      },
    })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment({ id: 'pr_comment:1\u001b[31m' })] } })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), externalComments: { ...valid, comments: [makeComment({ login: 'ext\u009b' })] } })).toThrow();
  });

  test('guards against getter TOCTOU on policy.externalComments in evaluate()', () => {
    let ecReads = 0;
    const toctouPolicy = {
      ...policy(),
      get externalComments() {
        ecReads++;
        return ecReads === 1
          ? { enabled: true, trustedLogins: [], allowlistedBots: [], includeLinkedIssues: true }
          : { enabled: false, trustedLogins: [], allowlistedBots: [], includeLinkedIssues: true };
      },
    } as unknown as ReturnType<typeof parsePolicy>;
    expect(evaluate(snapshot(), toctouPolicy).reasons).toEqual([{ code: 'externalCommentsIncomplete' }]);
    expect(ecReads).toBe(1);
  });
});

