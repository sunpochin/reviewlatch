/* 檔案用途：鎖住可組合 API 的嚴格預設與明示相容政策；所在層：單元測試；主要關聯：readiness.ts、checks.ts。 */
import { expect, test } from 'bun:test';
import {
  checkOutcome,
  latestChecksByName,
  inspectPrState,
  inspectThreads,
  extractLinkedIssueNumbers,
  inspectExternalComments,
  evaluate,
  type StateRule,
  type ExternalCommentsEvidence,
  type ExternalCommentsPolicy,
} from '../../src/index.ts';
import { policy, snapshot } from '../fixtures.ts';

test('strict state checks reject unknown states; review mode avoids its own CI dependency', () => {
  const facts = { ...snapshot(), mergeable: 'FUTURE', mergeState: 'FUTURE' };
  expect(inspectPrState(facts, { baseBranches: ['main'] })).toEqual([
    { code: 'mergeable', detail: 'FUTURE' }, { code: 'mergeState', detail: 'FUTURE' },
  ]);
  expect(inspectPrState(facts, { baseBranches: ['main'], purpose: 'review' })).toEqual([]);
  expect(evaluate(facts, policy()).ready).toBe(false);
});

test('compatibility policies are explicit and never change evaluate defaults', () => {
  const facts = { ...snapshot(), mergeState: 'UNSTABLE' };
  expect(inspectPrState(facts, { baseBranches: ['main'], mergeState: { deny: ['BLOCKED', 'BEHIND'] } })).toEqual([]);
  expect(evaluate(facts, policy()).reasons).toContainEqual({ code: 'mergeState', detail: 'UNSTABLE' });
  expect(inspectPrState({ ...facts, state: 'CLOSED', draft: true, baseBranch: 'other' }, { baseBranches: ['main'], purpose: 'review' }))
    .toEqual([{ code: 'closed' }, { code: 'draft' }, { code: 'base', detail: 'other' }]);
});

test('incomplete, negative and invalid thread counts never masquerade as zero', () => {
  expect(inspectThreads(0, true)).toEqual([]);
  expect(inspectThreads(2, false)).toEqual([{ code: 'threadsIncomplete' }, { code: 'threads', detail: '2' }]);
  for (const invalid of [-1, 0.5, NaN, Infinity]) expect(inspectThreads(invalid, true)).toEqual([{ code: 'threadsIncomplete' }]);
});

test('only literal true establishes thread completeness or neutral success', () => {
  const run = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'NEUTRAL' };
  // 模擬 JavaScript／JSON 呼叫端，不能因字串或數字為 truthy 就取得放行權。
  for (const invalid of [...JSON.parse('[false,"false","true",1,0,null,{},[]]'), undefined]) {
    expect(inspectThreads(0, invalid)).toEqual([{ code: 'threadsIncomplete' }]);
    expect(checkOutcome(run, { neutralIsSuccess: invalid })).toBe('fail');
  }
});

test('ambiguous and malformed state rules block instead of ignoring a restriction', () => {
  // 型別檢查也必須拒絕同時指定；執行期仍需防範未經型別檢查的 JSON。
  // @ts-expect-error allow and deny are mutually exclusive
  const ambiguous: StateRule = { allow: ['MERGEABLE', 'CLEAN'], deny: ['MERGEABLE', 'CLEAN'] };
  const invalidRules = [ambiguous, ...JSON.parse('[null, {}, {"allow":"MERGEABLE CLEAN"}, {"deny":[] ,"allow":null}, {"deny":[null]}]')];
  for (const rule of invalidRules) {
    expect(inspectPrState(snapshot(), { baseBranches: ['main'], mergeable: rule, mergeState: rule })).toEqual([
      { code: 'mergeable', detail: 'MERGEABLE' }, { code: 'mergeState', detail: 'CLEAN' },
    ]);
  }
});

test('compatibility deny rules cannot accept missing or malformed state evidence', () => {
  const compatibility = { baseBranches: ['main'], mergeable: { deny: ['CONFLICTING'] }, mergeState: { deny: ['BLOCKED'] } };
  for (const missing of [...JSON.parse('[null, "", " ", 0, false, {}, []]'), undefined]) {
    expect(inspectPrState({ ...snapshot(), mergeable: missing, mergeState: missing }, compatibility).map(reason => reason.code))
      .toEqual(['mergeable', 'mergeState']);
    if (missing !== false) expect(inspectPrState({ ...snapshot(), draft: missing }, compatibility).map(reason => reason.code)).toEqual(['draft']);
  }
});

test('rollups distinguish statuses, incomplete runs, skipped and explicit neutral policy', () => {
  const run = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'NEUTRAL' };
  expect(checkOutcome(run)).toBe('fail');
  expect(checkOutcome(run, { neutralIsSuccess: true })).toBe('pass');
  expect(checkOutcome({ ...run, conclusion: 'SKIPPED' })).toBe('skipped');
  expect(checkOutcome({ ...run, status: 'QUEUED', conclusion: 'SUCCESS' })).toBe('pending');
  expect(checkOutcome({ ...run, __typename: 'Unknown', conclusion: 'SUCCESS' })).toBe('fail');
  for (const state of ['PENDING', 'EXPECTED']) expect(checkOutcome({ __typename: 'StatusContext', state })).toBe('pending');
  for (const state of ['ERROR', 'FAILURE', 'UNKNOWN', 'NEUTRAL']) expect(checkOutcome({ __typename: 'StatusContext', state })).toBe('fail');
  expect(checkOutcome({ __typename: 'StatusContext', state: 'success' })).toBe('pass');
  for (const conclusion of ['CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'UNKNOWN']) expect(checkOutcome({ ...run, conclusion })).toBe('fail');
});

test('latest selection is deterministic, stable on ties and leaves input untouched', () => {
  const checks = [
    { name: 'z', startedAt: '2026-01-02', value: 'new' },
    { name: 'z', startedAt: '2026-01-01', value: 'old' },
    { name: 'a', startedAt: '2026-01-02', value: 'first' },
    { name: 'a', startedAt: '2026-01-02', value: 'last' },
  ];
  expect(latestChecksByName(checks)).toEqual([checks[3], checks[0]]);
  expect(checks.map((c) => c.value)).toEqual(['new', 'old', 'first', 'last']);
});

test('latest selection compares instants across offsets and fractional precision', () => {
  const checks = [
    { name: 'offset', startedAt: '2026-01-01T01:00:00+01:00', outcome: 'pass' },
    { name: 'offset', startedAt: '2026-01-01T00:30:00Z', outcome: 'fail' },
    { name: 'fraction', startedAt: '2026-01-01T00:00:00Z', outcome: 'pass' },
    { name: 'fraction', startedAt: '2026-01-01T00:00:00.100Z', outcome: 'fail' },
    { name: 'tie', startedAt: '2026-01-01T01:00:00+01:00', outcome: 'pass' },
    { name: 'tie', startedAt: '2026-01-01T00:00:00.000Z', outcome: 'fail' },
    { name: 'missing', startedAt: null, outcome: 'pending' },
  ];
  expect(latestChecksByName(checks)).toEqual([checks[3], checks[6], checks[1], checks[5]]);
});

test('duplicate runs with missing times are incomplete evidence in either order', () => {
  const success = { name: 'test', startedAt: '2026-01-01T00:00:00Z', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const queued = { name: 'test', startedAt: null, status: 'QUEUED', conclusion: null };
  // 尚未開始的重跑沒有時間；無法判定先後時，不能猜測它早於已完成的成功結果。
  for (const checks of [[success, queued], [queued, success], [queued, queued]]) {
    expect(() => latestChecksByName(checks)).toThrow('ambiguous-check-timestamps');
  }
  expect(latestChecksByName([queued]).map(check => checkOutcome({ __typename: 'CheckRun', ...check }))).toEqual(['pending']);
});

test('unparseable timestamps cannot silently discard failure evidence', () => {
  const success = { name: 'test', startedAt: '2026-01-01T00:00:00Z', outcome: 'pass' };
  for (const startedAt of ['', 'not-a-date']) {
    const failure = { name: 'test', startedAt, outcome: 'fail' };
    for (const checks of [[failure], [success, failure], [failure, success]]) {
      expect(() => latestChecksByName(checks)).toThrow('invalid-check-timestamp');
    }
  }
});

test('sub-millisecond instants cannot collapse into an input-order tie', () => {
  const failure = { name: 'test', startedAt: '2026-01-01T00:00:00.0009Z', outcome: 'fail' };
  const success = { name: 'test', startedAt: '2026-01-01T00:00:00.0001Z', outcome: 'pass' };
  // Date.parse 只保留毫秒；明確拒絕超出可表示精度的證據，不能假裝兩者同時。
  for (const checks of [[failure, success], [success, failure], [failure]]) {
    expect(() => latestChecksByName(checks)).toThrow('unsupported-check-timestamp-precision');
  }
  const exact = { ...success, startedAt: '2026-01-01T00:00:00.123000Z' };
  const equivalent = { ...failure, startedAt: '2026-01-01T01:00:00.123+01:00' };
  expect(latestChecksByName([exact, equivalent])).toEqual([equivalent]);
});

test('extractLinkedIssueNumbers parses keywords across formats while ignoring code blocks, inline code, HTML comments, and cross-repo refs', () => {
  const body = [
    'Fixes #12, closes: #5 and resolves #12',
    'Fixed example/project#20',
    'Closed EXAMPLE/PROJECT#21',
    'Resolved https://github.com/example/project/issues/30',
    'Refs https://github.com/example/project/issues/31#issuecomment-99, references #32',
    'Relates to #40 & #41',
    'Prefixes #999 unfixes #998 a/fixes #997',
    'Fixes other/repo#100',
    'Closes https://github.com/other/repo/issues/101',
    'Closes http://github.com/example/project/issues/102',
    '```markdown',
    'Fixes #200',
    '```',
    '~~~',
    'Closes #201',
    '~~~',
    'Inline `Fixes #202` and ``Resolves #203`` should be ignored.',
    '<!-- Fixes #204 --> Closes #50',
    '<!--',
    'Fixes #205',
    '-->',
    'Fixes #60\rRefs #61\r\nCloses #62',
    '> Fixes #70',
    '`` `Fixes #209` ``',
    '```js\nFixes #206\n````\nFixes #207',
    '````md\n```\nFixes #208\n```\n````\nFixes #75',
  ].join('\n');

  expect(extractLinkedIssueNumbers(body, 'example/project')).toEqual([
    5, 12, 20, 21, 30, 31, 32, 40, 41, 50, 60, 61, 62, 70, 75, 207,
  ]);
  expect(extractLinkedIssueNumbers('```md\nFixes #90\n```', 'example/project')).toEqual([]);
  expect(extractLinkedIssueNumbers('Fixes #99999999999999999999', 'example/project')).toEqual([]);
});

test('inspectExternalComments classifies trusted humans, allowlisted bots, external humans, ambiguous authors, and acknowledgements deterministically', () => {
  const ecPolicy: ExternalCommentsPolicy = {
    enabled: true,
    trustedLogins: ['owner-example'],
    allowlistedBots: ['ci-bot[bot]'],
    includeLinkedIssues: true,
    acknowledgedIds: ['pr_comment:ack'],
  };

  const disabledPolicy: ExternalCommentsPolicy = { ...ecPolicy, enabled: false };
  expect(inspectExternalComments(undefined, disabledPolicy)).toEqual({ reasons: [], blockers: [] });
  expect(inspectExternalComments(undefined, ecPolicy)).toEqual({ reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] });
  expect(inspectExternalComments({ complete: false, linkedIssueNumbers: [], comments: [] }, ecPolicy))
    .toEqual({ reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] });

  const evidence: ExternalCommentsEvidence = {
    complete: true,
    linkedIssueNumbers: [12],
    comments: [
      { id: 'pr_comment:bot-ok', source: 'pr_comment', login: 'CI-Bot[bot]', authorType: 'Bot', at: '2026-01-02T00:00:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-1', body: 'ok' },
      { id: 'pr_comment:owner-ok', source: 'pr_comment', login: 'Owner-Example', authorType: 'User', at: '2026-01-02T00:01:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-2', body: 'ok' },
      { id: 'pr_comment:ack', source: 'pr_comment', login: 'outside-ack', authorType: 'User', at: '2026-01-02T00:02:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-3', body: 'acked' },
      { id: 'pr_comment:b-tie', source: 'pr_comment', login: 'ext-human', authorType: 'User', at: '2026-01-02T00:10:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-4', body: 'h' },
      { id: 'pr_comment:a-tie', source: 'pr_comment', login: null, authorType: 'Unknown', at: '2026-01-02T00:10:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-5', body: 'deleted' },
      { id: 'pr_comment:mannequin', source: 'pr_comment', login: 'former-dev', authorType: 'Mannequin', at: '2026-01-02T00:11:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-6', body: 'm' },
      { id: 'pr_comment:org', source: 'pr_comment', login: 'some-org', authorType: 'Organization', at: '2026-01-02T00:12:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-7', body: 'o' },
      { id: 'pr_comment:spoof-bot', source: 'pr_comment', login: 'ci-bot[bot]', authorType: 'User', at: '2026-01-02T00:13:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-8', body: 'spoof' },
      { id: 'pr_comment:other-bot', source: 'pr_comment', login: 'other-bot[bot]', authorType: 'Bot', at: '2026-01-02T00:14:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-9', body: 'other' },
      { id: 'pr_comment:trusted-bot', source: 'pr_comment', login: 'owner-example', authorType: 'Bot', at: '2026-01-02T00:15:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-10', body: 'mismatch' },
      { id: 'pr_comment:kelvin', source: 'pr_comment', login: '\u212aelvin', authorType: 'User', at: '2026-01-02T00:16:00.000Z', url: 'https://github.com/example/project/pull/7#issuecomment-11', body: 'k' },
      { id: 'linked_issue_comment:example/project#12:1', source: 'linked_issue_comment', login: 'issue-author', authorType: 'User', at: '2026-01-02T00:05:00.000Z', url: 'https://github.com/example/project/issues/12#issuecomment-1', body: 'bug', issueNumber: 12 },
    ],
  };

  const result = inspectExternalComments(evidence, ecPolicy);
  expect(result.blockers.map((b) => ({ id: b.id, reason: b.reason }))).toEqual([
    { id: 'linked_issue_comment:example/project#12:1', reason: 'external_human' },
    { id: 'pr_comment:a-tie', reason: 'ambiguous_author' },
    { id: 'pr_comment:b-tie', reason: 'external_human' },
    { id: 'pr_comment:mannequin', reason: 'ambiguous_author' },
    { id: 'pr_comment:org', reason: 'ambiguous_author' },
    { id: 'pr_comment:spoof-bot', reason: 'ambiguous_author' },
    { id: 'pr_comment:other-bot', reason: 'ambiguous_author' },
    { id: 'pr_comment:trusted-bot', reason: 'ambiguous_author' },
    { id: 'pr_comment:kelvin', reason: 'ambiguous_author' },
  ]);
  expect(result.reasons[0]).toEqual({
    code: 'externalHumanComment',
    detail: 'linked_issue_comment#12 @issue-author (2026-01-02T00:05:00.000Z) https://github.com/example/project/issues/12#issuecomment-1',
  });
  expect(result.reasons[1]?.detail).toContain('@unknown');

  // 直接從 JS 呼叫時若傳入重複 ID 或非密集陣列，必須 fail closed。
  const dupResult = inspectExternalComments(
    { complete: true, linkedIssueNumbers: [], comments: [evidence.comments[3]!, evidence.comments[3]!] },
    ecPolicy,
  );
  expect(dupResult).toEqual({ reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] });
});

test('extractLinkedIssueNumbers resists escaped backticks, short/unclosed HTML comments, comment tails, and parses links/bold/adjacent keywords', () => {
  expect(extractLinkedIssueNumbers('Escaped backtick: \\`\nRefs #42\nAnother: `code`', 'example/project')).toEqual([42]);
  expect(extractLinkedIssueNumbers('\\` Refs #43 `', 'example/project')).toEqual([43]);
  expect(extractLinkedIssueNumbers('\\\\`Refs #210`', 'example/project')).toEqual([]);
  expect(extractLinkedIssueNumbers('<!-->\nRefs #44', 'example/project')).toEqual([44]);
  expect(extractLinkedIssueNumbers('<!--->\nRefs #45', 'example/project')).toEqual([45]);
  expect(extractLinkedIssueNumbers('hello <!--> Refs #46', 'example/project')).toEqual([46]);
  expect(extractLinkedIssueNumbers('hello <!-- unclosed\n\nRefs #47', 'example/project')).toEqual([47]);
  expect(extractLinkedIssueNumbers('<!-- comment -->`\nRefs #48\n`', 'example/project')).toEqual([48]);
  expect(extractLinkedIssueNumbers('<!-- comment -->\n```js\nRefs #211\n```\nRefs #49', 'example/project')).toEqual([49]);
  expect(extractLinkedIssueNumbers('Refs [#51](https://github.com/example/project/issues/51)', 'example/project')).toEqual([51]);
  expect(extractLinkedIssueNumbers('Refs [other](https://github.com/other/repo/issues/52)', 'example/project')).toEqual([]);
  expect(extractLinkedIssueNumbers('**Fixes:** #53', 'example/project')).toEqual([53]);
  expect(extractLinkedIssueNumbers('Fixes Fixes #54', 'example/project')).toEqual([54]);
  expect(extractLinkedIssueNumbers('Fixes Closes #55', 'example/project')).toEqual([55]);
  expect(() => extractLinkedIssueNumbers('Fixes #1', 'bad repo')).toThrow();
});

test('inspectExternalComments rejects invalid URLs, control chars, missing linkedIssueNumbers, [bot] in trustedLogins, and getter TOCTOU', () => {
  const ecPolicy: ExternalCommentsPolicy = {
    enabled: true,
    trustedLogins: ['owner-example', 'misconfigured-bot[bot]'],
    allowlistedBots: ['ci-bot[bot]'],
    includeLinkedIssues: true,
  };
  const baseComment = {
    id: 'pr_comment:1',
    source: 'pr_comment' as const,
    login: 'ext-human',
    authorType: 'User' as const,
    at: '2026-01-02T00:00:00.000Z',
    url: 'https://github.com/example/project/pull/7#issuecomment-1',
    body: 'hello',
  };

  // 非法網址、C0/C1 控制字元與缺少 linkedIssueNumbers 皆須 fail closed 為 externalCommentsIncomplete。
  for (const bad of [
    { ...baseComment, url: 'javascript:alert(1)' },
    { ...baseComment, url: 'https://github.com/example/project/pull/7\u009b31m' },
    { ...baseComment, url: 'https://github.com//' },
    { ...baseComment, id: 'pr_comment:1\u001b[31m' },
    { ...baseComment, login: 'ext\u001b[0m' },
  ]) {
    expect(inspectExternalComments({ complete: true, linkedIssueNumbers: [], comments: [bad] }, ecPolicy))
      .toEqual({ reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] });
  }
  expect(inspectExternalComments({ complete: true, comments: [] } as unknown as ExternalCommentsEvidence, ecPolicy))
    .toEqual({ reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] });

  // 即使政策誤將 [bot] 帳號放入 trustedLogins，也不得以 User 身分免檢放行。
  const spoofed = inspectExternalComments(
    { complete: true, linkedIssueNumbers: [], comments: [{ ...baseComment, login: 'misconfigured-bot[bot]', authorType: 'User' }] },
    ecPolicy,
  );
  expect(spoofed.blockers).toEqual([{
    id: 'pr_comment:1',
    source: 'pr_comment',
    reason: 'ambiguous_author',
    login: 'misconfigured-bot[bot]',
    authorType: 'User',
    at: '2026-01-02T00:00:00.000Z',
    url: baseComment.url,
  }]);

  // Getter TOCTOU：evidence.comments 與 policy.acknowledgedIds 僅讀取一次，不可在驗證後變換結果。
  let commentReads = 0;
  const toctouEvidence = {
    complete: true,
    linkedIssueNumbers: [],
    get comments() {
      commentReads++;
      return commentReads === 1 ? [baseComment] : [];
    },
  } as unknown as ExternalCommentsEvidence;
  expect(inspectExternalComments(toctouEvidence, ecPolicy).blockers).toHaveLength(1);
  expect(commentReads).toBe(1);

  let ackReads = 0;
  const toctouPolicy = {
    ...ecPolicy,
    get acknowledgedIds() {
      ackReads++;
      return ackReads <= 2 ? ['other'] : ['pr_comment:1'];
    },
  } as unknown as ExternalCommentsPolicy;
  expect(inspectExternalComments({ complete: true, linkedIssueNumbers: [], comments: [baseComment] }, toctouPolicy).blockers).toHaveLength(1);
  expect(ackReads).toBe(1);
});


