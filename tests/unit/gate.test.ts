/* 檔案用途：驗證放行與失效邊界；所在層：單元測試；主要關聯：gate.ts。 */
import { describe, expect, test } from 'bun:test';
import { latestChecksByName } from '../../src/checks.ts';
import { completedCodexSummary, evaluate, isCleanGeminiReview, isGeminiFailure, isGeminiReview, reviewedCommit } from '../../src/gate.ts';
import { parsePolicy } from '../../src/policy.ts';
import { parseSnapshot, parseStrictJson } from '../../src/model.ts';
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

describe('fail-closed invariants', () => {
  test('parseStrictJson rejects duplicate JSON keys and own __proto__', () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow();
    expect(() => parseStrictJson('{"__proto__":{"polluted":true}}')).toThrow();
    expect(parseStrictJson('{"a":1,"b":"ok"}')).toEqual({ a: 1, b: 'ok' });
  });

  test('parseSnapshot and parsePolicy reject sparse arrays, unknown keys, own __proto__, calendar rollover, and 24:00:00Z', () => {
    const sparseChecks = new Array(1);
    expect(() => parseSnapshot({ ...snapshot(), checks: sparseChecks })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), extraField: true })).toThrow();
    const withProto = JSON.parse('{"schemaVersion":1,"__proto__":{"x":1}}') as Record<string, unknown>;
    expect(() => parsePolicy({ ...policy(), ...withProto })).toThrow();
    const rollover = snapshot();
    rollover.lastBaseChange = '2026-02-30T00:00:00Z';
    expect(() => parseSnapshot(rollover)).toThrow();
    const hour24 = snapshot();
    hour24.lastBaseChange = '2026-01-02T24:00:00Z';
    expect(() => parseSnapshot(hour24)).toThrow();
  });

  test('equal-timestamp review tie-breaking fails closed and PENDING/lowercase cannot clear CHANGES_REQUESTED', () => {
    const sameTime = '2026-01-02T00:00:00.000Z';
    const tie = snapshot();
    tie.reviews = [
      { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '', at: sameTime },
      { login: 'reviewer-example', state: 'DISMISSED', commit: HEAD, body: '', at: sameTime },
      { login: 'reviewer-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: sameTime },
    ];
    const tieReasons = evaluate(tie, policy()).reasons.map((r) => r.code);
    expect(tieReasons).toContain('changesRequested');
    expect(tieReasons).toContain('reviewMissing');

    const dismissedTie = snapshot();
    dismissedTie.reviews = [
      { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '', at: sameTime },
      { login: 'reviewer-example', state: 'DISMISSED', commit: HEAD, body: '', at: sameTime },
    ];
    expect(evaluate(dismissedTie, policy()).reasons.map((r) => r.code)).toContain('reviewMissing');

    const nonClearing = snapshot();
    nonClearing.reviews = [
      { login: 'reviewer-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' },
      { login: 'reviewer-example', state: 'PENDING', commit: HEAD, body: '', at: '2026-01-02T00:01:00.000Z' },
      { login: 'reviewer-example', state: 'approved', commit: HEAD, body: '', at: '2026-01-02T00:02:00.000Z' },
    ];
    expect(evaluate(nonClearing, policy()).reasons.map((r) => r.code)).toContain('changesRequested');
  });

  test('latestChecksByName rejects non-zero sub-millisecond timestamps and ambiguous null startedAt duplicates', () => {
    expect(() =>
      latestChecksByName([{ name: 'test', startedAt: '2026-01-02T00:00:00.1234Z' }]),
    ).toThrow(RangeError);
    expect(() =>
      latestChecksByName([
        { name: 'test', startedAt: '2026-01-02T00:00:00.000Z' },
        { name: 'test', startedAt: null },
      ]),
    ).toThrow('ambiguous-check-timestamps');
  });

  test('solo mode (review.minimum: 0) allows empty logins while enforcing checks, threads, and CHANGES_REQUESTED', () => {
    const soloPolicy = parsePolicy({
      ...policy(),
      review: { kind: 'approval', logins: [], minimum: 0 },
    });
    expect(soloPolicy.review).toEqual({ kind: 'approval', logins: [], minimum: 0 });
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: [], minimum: 1 } })).toThrow('review.minimum');
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: [], minimum: -1 } })).toThrow('review.minimum');

    // 無正式 APPROVED 時，只要 CI、討論串與 PR 狀態乾淨即可放行。
    const clean = snapshot();
    clean.reviews = [];
    expect(evaluate(clean, soloPolicy)).toEqual({ ready: true, reasons: [], reviewers: [] });

    // 帶有 logins 亦可搭配 minimum: 0。
    const withLogin = parsePolicy({
      ...policy(),
      review: { kind: 'approval', logins: ['reviewer-example'], minimum: 0 },
    });
    expect(evaluate(clean, withLogin)).toEqual({ ready: true, reasons: [], reviewers: [] });

    // 即使 minimum: 0，任何 CHANGES_REQUESTED、未解討論串或缺漏/失敗 check 仍須阻擋。
    const withCr = snapshot();
    withCr.reviews = [{ login: 'other-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' }];
    expect(evaluate(withCr, soloPolicy).reasons).toContainEqual({ code: 'changesRequested' });

    const withThread = snapshot();
    withThread.reviews = [];
    withThread.threads = [{ id: 't1', resolved: false, path: 'src/index.ts' }];
    expect(evaluate(withThread, soloPolicy).reasons).toContainEqual({ code: 'threads', detail: '1' });

    const withFailedCheck = snapshot();
    withFailedCheck.reviews = [];
    withFailedCheck.checks = [{ name: 'test', state: 'FAILURE', appId: 15368 }];
    expect(evaluate(withFailedCheck, soloPolicy).reasons).toContainEqual({ code: 'checkFailed', detail: 'test' });
  });
});
