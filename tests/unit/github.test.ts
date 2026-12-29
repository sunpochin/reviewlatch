/* 檔案用途：驗證分頁、來源與競態；所在層：adapter 測試；主要關聯：github.ts。 */
import { expect, test } from 'bun:test';
import { evaluate } from '../../src/gate.ts';
import { collectMergedHistory, collectSnapshot, isInvalidLineRejection, publishStatus, type Runner } from '../../src/github.ts';
import { auditHistory } from '../../src/history.ts';
import { parsePolicy } from '../../src/policy.ts';
import { object, UNKNOWN_COMMIT_SHA } from '../../src/model.ts';
import { HEAD, fakeGitHub, policy, snapshot } from '../fixtures.ts';

test('collects a complete API snapshot', () => {
  const fake = fakeGitHub();
  expect(collectSnapshot(fake.run, 'example/project', 7, policy())).toEqual(snapshot());
  expect(fake.calls.filter((a) => a[0] === 'graphql')).toHaveLength(4);
});
test('paginates threads including a blocker on the second page', () => {
  const fake = fakeGitHub(); let pages = 0;
  const run: Runner = (args) => {
    if (args.some((a) => a.includes('reviewThreads('))) {
      pages++;
      return { data: { repository: { pullRequest: { reviewThreads: {
        nodes: pages === 1 ? [] : [{ id: 'later-thread', isResolved: false, path: 'test.ts' }],
        pageInfo: { hasNextPage: pages === 1, endCursor: 'cursor-one' },
      } } } } };
    }
    return fake.run(args);
  };
  expect(collectSnapshot(run, 'example/project', 7, policy()).threads).toHaveLength(1);
  expect(pages).toBe(2);
});
test('rejects an incomplete or repeating cursor', () => {
  const fake = fakeGitHub();
  const run: Runner = (args) => args.some((a) => a.includes('reviewThreads('))
    ? { data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'repeat' } } } } } }
    : fake.run(args);
  expect(() => collectSnapshot(run, 'example/project', 7, policy())).toThrow();
});
test('does not collapse paginated check-run objects into array pages', () => {
  const fake = fakeGitHub();
  const run: Runner = (args) => args[0]!.includes('/check-runs?') ? [
    { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 } }] },
    { check_runs: [{ name: 'later', status: 'queued', conclusion: null, app: { id: 15368 } }] },
  ] : fake.run(args);
  expect(collectSnapshot(run, 'example/project', 7, policy()).checks.map((c) => c.state)).toEqual(['SUCCESS', 'PENDING']);
});
test('uses newest commit status and rejects malformed API data', () => {
  const fake = fakeGitHub();
  const run: Runner = (args) => args[0]!.includes('/statuses?') ? [[
    { context: 'legacy', state: 'failure' }, { context: 'legacy', state: 'success' },
  ]] : fake.run(args);
  expect(collectSnapshot(run, 'example/project', 7, policy()).checks.at(-1)!.state).toBe('FAILURE');
  expect(() => collectSnapshot(() => ({ errors: [{ message: 'denied' }] }), 'example/project', 7, policy())).toThrow();
});
test('a changed head during collection invalidates the snapshot', () => {
  const s = snapshot(), fake = fakeGitHub(s); let revisions = 0;
  const run: Runner = (args) => {
    if (args.some((a) => a.includes('nameWithOwner'))) { revisions++; if (revisions === 2) s.head = 'c'.repeat(40); }
    return fake.run(args);
  };
  expect(() => collectSnapshot(run, 'example/project', 7, policy())).toThrow('changed');
});
test('resolves abbreviated comment SHAs and rejects a different full commit', () => {
  const s = snapshot(), p = policy(); p.review.kind = 'codex'; s.reviews = [];
  const fake = fakeGitHub(s);
  const run: Runner = (args) => {
    if (args[0]!.includes('/comments?')) return [[{ user: { login: 'reviewer-example' },
      body: '**Reviewed commit:** `aaaaaaaaaa`', created_at: '2026-01-02T00:00:00Z' }]];
    if (args[0]!.endsWith('/commits/aaaaaaaaaa')) return { sha: 'aaaaaaaaaa' + 'c'.repeat(30) };
    return fake.run(args);
  };
  expect(collectSnapshot(run, 'example/project', 7, p).reviews).toEqual([]);
});
test('collects completed codex v1 summary comment matching head without extra commit API lookup', () => {
  const s = snapshot(), p = policy(); p.review.kind = 'codex'; s.reviews = [];
  const fake = fakeGitHub(s);
  const body = [
    '<!-- codex-pull-request-review-summary -->',
    `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${HEAD}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->`,
    `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-26T00:51:41.467300Z">2026-12-26T00:51:41.467300Z</relative-time> | \`${HEAD.slice(0, 7)}\` | PR opened |`,
  ].join('\n');
  const run: Runner = (args) => {
    if (args[0]!.includes('/comments?')) return [[{ user: { login: 'reviewer-example' }, body, created_at: '2026-12-26T00:50:00Z' }]];
    return fake.run(args);
  };
  expect(collectSnapshot(run, 'example/project', 7, p).reviews).toHaveLength(1);
});
test('publication is explicitly scoped to this PR and head', () => {
  const fake = fakeGitHub(); publishStatus(fake.run, snapshot(), 'pending', 'Waiting');
  expect(fake.calls[0]).toContain(`repos/example/project/statuses/${HEAD}`);
  expect(fake.calls[0]).toContain('context=reviewlatch/pr-7');
});
test('a fork main branch does not make all target-main PRs dependents', () => {
  const s = snapshot(); s.headBranch = 'main'; s.dependents = [7, 8];
  const fake = fakeGitHub(s);
  const run: Runner = (args) => {
    const result = fake.run(args);
    if (args.some((a) => a.includes('nameWithOwner'))) {
      const data = object(object(result).data);
      object(object(data.repository).pullRequest).isCrossRepository = true;
    }
    return result;
  };
  expect(collectSnapshot(run, 'example/project', 7, policy()).dependents).toEqual([]);
  expect(fake.calls.some((a) => a[0]!.includes('/pulls?'))).toBe(false);
});
test('same-repository dependent detection excludes the PR itself', () => {
  const s = snapshot(); s.dependents = [7, 8];
  expect(collectSnapshot(fakeGitHub(s).run, 'example/project', 7, policy()).dependents).toEqual([8]);
});
test('isInvalidLineRejection accepts HTTP 422 line/diff_hunk errors and rejects 500 or body 422s', () => {
  expect(isInvalidLineRejection('gh: Unprocessable Entity (HTTP 422)\n{"errors":[{"field":"line"}]}')).toBe(true);
  expect(isInvalidLineRejection('gh: Unprocessable Entity (HTTP 422)\ndiff_hunk mismatch')).toBe(true);
  expect(isInvalidLineRejection('gh: Bad Gateway (HTTP 502) request 422 bytes on command line')).toBe(false);
  expect(isInvalidLineRejection('gh: Unprocessable Entity (HTTP 422)\n{"errors":[{"field":"body"}]}')).toBe(false);
});
test('null review commit_id fails closed across APPROVED, CHANGES_REQUESTED, and DISMISSED while rejecting empty string or zero head', () => {
  // 1. commit_id: null 的 APPROVED 不可視為覆蓋 head，在 baseline 歷史審計中記為 staleReview。
  const approvedNull = snapshot();
  approvedNull.state = 'MERGED';
  const runApprovedNull: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: null, body: '', submitted_at: '2026-01-01T00:00:00Z' }]];
    }
    return fakeGitHub(approvedNull).run(args);
  };
  const snapApproved = collectSnapshot(runApprovedNull, 'example/project', 7, policy());
  expect(snapApproved.reviews[0]?.commit).toBe(UNKNOWN_COMMIT_SHA);
  expect(evaluate(snapApproved, policy()).reasons.map((r) => r.code)).toContain('reviewMissing');
  expect(auditHistory([snapApproved]).pullRequests[0]?.findings.some((f) => f.code === 'staleReview')).toBe(true);

  // 2. commit_id: null 的 CHANGES_REQUESTED 必須繼續阻擋合併，不可因 force-push 回收舊 commit 而被靜默解除。
  const runBlockedNull: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[
        { user: { login: 'reviewer' }, state: 'APPROVED', commit_id: HEAD, body: '', submitted_at: '2026-01-01T00:00:00Z' },
        { user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', commit_id: null, body: 'fix', submitted_at: '2026-01-01T00:01:00Z' },
      ]];
    }
    return fakeGitHub().run(args);
  };
  const snapBlocked = collectSnapshot(runBlockedNull, 'example/project', 7, policy());
  expect(evaluate(snapBlocked, policy()).reasons.map((r) => r.code)).toContain('changesRequested');

  // 3. commit_id: null 的 DISMISSED 必須繼續撤銷先前 APPROVED。
  const runDismissedNull: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[
        { user: { login: 'reviewer' }, state: 'APPROVED', commit_id: HEAD, body: '', submitted_at: '2026-01-01T00:00:00Z' },
        { user: { login: 'reviewer' }, state: 'DISMISSED', commit_id: null, body: '', submitted_at: '2026-01-01T00:01:00Z' },
      ]];
    }
    return fakeGitHub().run(args);
  };
  expect(evaluate(collectSnapshot(runDismissedNull, 'example/project', 7, policy()), policy()).reasons.map((r) => r.code)).toContain('reviewMissing');

  // 4. codex 模式下，commit_id: null 配上偽造 0000000 標記不可誤判為 staleReview（應維持 unreviewedHead）。
  const codexSnap = snapshot();
  codexSnap.state = 'MERGED';
  codexSnap.reviews = [{
    login: 'chatgpt-codex-connector[bot]',
    state: 'COMMENTED',
    commit: UNKNOWN_COMMIT_SHA,
    body: '**Reviewed commit:** `0000000`',
    at: '2026-01-01T00:00:00Z',
  }];
  const codexPolicy = policy();
  codexPolicy.review = { kind: 'codex', logins: ['chatgpt-codex-connector[bot]'], minimum: 1 };
  expect(auditHistory([codexSnap], codexPolicy).pullRequests[0]?.findings.some((f) => f.code === 'unreviewedHead')).toBe(true);

  // 5. 空字串 commit_id 或全零 headRefOid 仍必須拒絕。
  const runEmptyCommit: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: '', body: '', submitted_at: '2026-01-01T00:00:00Z' }]];
    }
    return fakeGitHub().run(args);
  };
  expect(() => collectSnapshot(runEmptyCommit, 'example/project', 7, policy())).toThrow();

  const zeroHead = snapshot();
  zeroHead.head = UNKNOWN_COMMIT_SHA;
  expect(() => collectSnapshot(fakeGitHub(zeroHead).run, 'example/project', 7, policy())).toThrow();
});
test('gemini mode fetches PR review comments and populates inlineCommentCount per review id', () => {
  const s = snapshot();
  const p = { ...policy(), review: { kind: 'gemini' as const, logins: ['gemini-code-assist[bot]'], minimum: 1 } };
  s.reviews = [
    { login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: '## Code Review\n\nFound an issue.', at: '2026-01-02T00:00:00.000Z' },
    { login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: '## Code Review\n\nNo feedback.', at: '2026-01-02T00:05:00.000Z' },
  ];
  const fake = fakeGitHub(s, {
    reviewComments: [
      { id: 101, pull_request_review_id: 1, user: { login: 'gemini-code-assist[bot]' } },
      { id: 102, pull_request_review_id: 1, user: { login: 'gemini-code-assist[bot]' } },
    ],
  });
  const collected = collectSnapshot(fake.run, 'example/project', 7, p);
  expect(fake.calls.some((a) => a[0]!.includes('/pulls/7/comments?'))).toBe(true);
  expect(collected.reviews[0]!.inlineCommentCount).toBe(2);
  expect(collected.reviews[1]!.inlineCommentCount).toBe(0);

  // 非 gemini 模式不應額外請求 /pulls/7/comments?。
  const approvalFake = fakeGitHub(snapshot());
  collectSnapshot(approvalFake.run, 'example/project', 7, policy());
  expect(approvalFake.calls.some((a) => a[0]!.includes('/pulls/7/comments?'))).toBe(false);
});
test('gemini mode fails closed when trusted review id or inline comment review id is missing', () => {
  const s = snapshot();
  const p = { ...policy(), review: { kind: 'gemini' as const, logins: ['gemini-code-assist[bot]'], minimum: 1 } };
  s.reviews = [{ login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: '## Code Review', at: '2026-01-02T00:00:00.000Z' }];

  const missingReviewIdRun: Runner = (args) => {
    if (args[0]!.includes('/reviews?')) {
      return [[{ user: { login: 'gemini-code-assist[bot]' }, state: 'COMMENTED', commit_id: HEAD, body: '## Code Review', submitted_at: '2026-01-02T00:00:00.000Z' }]];
    }
    return fakeGitHub(s).run(args);
  };
  expect(() => collectSnapshot(missingReviewIdRun, 'example/project', 7, p)).toThrow('github');

  const missingCommentReviewIdFake = fakeGitHub(s, {
    reviewComments: [{ id: 103, user: { login: 'gemini-code-assist[bot]' } }],
  });
  expect(() => collectSnapshot(missingCommentReviewIdFake.run, 'example/project', 7, p)).toThrow('github');
});
test('gemini mode invalidates earlier clean review when trusted issue comment reports failure or quota', () => {
  const p = parsePolicy({ ...policy(), review: { kind: 'gemini', logins: ['gemini-code-assist[bot]'], minimum: 1 } });
  const s = snapshot();
  s.reviews = [{
    login: 'gemini-code-assist[bot]',
    state: 'COMMENTED',
    commit: HEAD,
    body: '## Code Review\n\nNo feedback.',
    at: '2026-01-02T00:00:00.000Z',
  }];

  // 來自受信任帳號的較新 issue comment 配額／失敗訊息，必須透過 collectSnapshot + evaluate 作廢先前乾淨審查。
  const trustedFailureFake = fakeGitHub(s, {
    issueComments: [{
      user: { login: 'gemini-code-assist[bot]' },
      body: 'You have reached your daily quota limit.',
      created_at: '2026-01-02T00:05:00.000Z',
      updated_at: '2026-01-02T00:05:00.000Z',
    }],
  });
  const collected = collectSnapshot(trustedFailureFake.run, 'example/project', 7, p);
  expect(evaluate(collected, p).ready).toBe(false);

  // 非受信任帳號在 issue comment 張貼失敗字眼不得影響審查結果。
  const untrustedFailureFake = fakeGitHub(s, {
    issueComments: [{
      user: { login: 'untrusted-example' },
      body: 'You have reached your daily quota limit.',
      created_at: '2026-01-02T00:05:00.000Z',
    }],
  });
  expect(evaluate(collectSnapshot(untrustedFailureFake.run, 'example/project', 7, p), p).ready).toBe(true);

  // 受信任帳號的失敗 issue comment 缺少合法時間戳時必須 fail closed 拋出 github 錯誤。
  const missingTimeFake = fakeGitHub(s, {
    issueComments: [{
      user: { login: 'gemini-code-assist[bot]' },
      body: 'Unable to complete code review.',
    }],
  });
  expect(() => collectSnapshot(missingTimeFake.run, 'example/project', 7, p)).toThrow('github');
});
test('deleted GitHub accounts (review.user: null and comment.user: null) fail closed without colliding or crashing', () => {
  // 1. 實證審計發現的 review.user: null（已刪除帳號 COMMENTED）不得拋出 invalid: review.user 中斷整張 PR 掃描，
  //    且 APPROVED 亦不可通過 baseline 或 policy 審查門檻。
  const openBase = snapshot();
  const runNullCommented: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[
        { id: 501, user: null, state: 'COMMENTED', commit_id: HEAD, body: 'note', submitted_at: '2026-01-01T00:00:00Z' },
        { id: 502, user: { login: 'reviewer-example' }, state: 'APPROVED', commit_id: HEAD, body: '', submitted_at: '2026-01-01T00:01:00Z' },
      ]];
    }
    return fakeGitHub(openBase).run(args);
  };
  const snapCommented = collectSnapshot(runNullCommented, 'example/project', 7, policy());
  expect(snapCommented.reviews[0]?.login).toBe('deleted-user#501');
  expect(evaluate(snapCommented, policy()).ready).toBe(true);
  expect(auditHistory([{ ...snapCommented, state: 'MERGED' }]).pullRequests[0]?.findings).toEqual([]);

  const runNullApproved: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[{ id: 503, user: null, state: 'APPROVED', commit_id: HEAD, body: '', submitted_at: '2026-01-01T00:00:00Z' }]];
    }
    return fakeGitHub(openBase).run(args);
  };
  const snapApproved = collectSnapshot(runNullApproved, 'example/project', 7, policy());
  expect(evaluate(snapApproved, policy()).reasons.map((r) => r.code)).toContain('reviewMissing');
  expect(auditHistory([{ ...snapApproved, state: 'MERGED' }]).pullRequests[0]?.findings.map((f) => f.code)).toContain('unreviewedHead');

  // 2. 兩筆不同已刪除帳號審查不可共用 'ghost' 鍵互相覆寫，且即使缺少 review.id 也須以索引區隔，保留 CHANGES_REQUESTED。
  const runNullCollision: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[
        { user: null, state: 'CHANGES_REQUESTED', commit_id: HEAD, body: 'needs work', submitted_at: '2026-01-01T00:00:00Z' },
        { user: null, state: 'APPROVED', commit_id: HEAD, body: '', submitted_at: '2026-01-01T00:01:00Z' },
        { id: 504, user: { login: 'reviewer-example' }, state: 'APPROVED', commit_id: HEAD, body: '', submitted_at: '2026-01-01T00:02:00Z' },
      ]];
    }
    return fakeGitHub(openBase).run(args);
  };
  const snapCollision = collectSnapshot(runNullCollision, 'example/project', 7, policy());
  expect(snapCollision.reviews[0]?.login).toBe('deleted-user#idx-0');
  expect(snapCollision.reviews[1]?.login).toBe('deleted-user#idx-1');
  expect(evaluate(snapCollision, policy()).reasons.map((r) => r.code)).toContain('changesRequested');
  expect(auditHistory([{ ...snapCollision, state: 'MERGED' }]).pullRequests[0]?.findings.map((f) => f.code)).toContain('changesRequested');

  // 3. 非明確 null 的畸形 review.user（例如 undefined）仍必須 fail closed 拒絕。
  const runUndefinedUser: Runner = (args) => {
    if (args[0]?.includes('/reviews?')) {
      return [[{ id: 505, state: 'COMMENTED', commit_id: HEAD, body: 'x', submitted_at: '2026-01-01T00:00:00Z' }]];
    }
    return fakeGitHub().run(args);
  };
  expect(() => collectSnapshot(runUndefinedUser, 'example/project', 7, policy())).toThrow('review.user');

  // 4. codex 與 gemini 模式下，issue comment 的 comment.user: null 亦應安全跳過（而畸形非 null 仍拒絕）。
  const botSnap = snapshot();
  botSnap.reviews = [{ login: 'gemini-code-assist[bot]', state: 'COMMENTED', commit: HEAD, body: '## Code Review\n\nNo feedback.', at: '2026-01-02T00:00:00.000Z' }];
  const geminiPolicy = parsePolicy({ ...policy(), review: { kind: 'gemini', logins: ['gemini-code-assist[bot]'], minimum: 1 } });
  const geminiNullIssueComment = fakeGitHub(botSnap, {
    issueComments: [{ user: null, body: 'deleted account comment', created_at: '2026-01-02T00:01:00.000Z' }],
  });
  expect(evaluate(collectSnapshot(geminiNullIssueComment.run, 'example/project', 7, geminiPolicy), geminiPolicy).ready).toBe(true);

  const codexSnap = snapshot();
  codexSnap.reviews = [];
  const codexPolicy = parsePolicy({ ...policy(), review: { kind: 'codex', logins: ['reviewer-example'], minimum: 1 } });
  const codexNullIssueComment = fakeGitHub(codexSnap, {
    issueComments: [
      { user: null, body: 'deleted account comment', created_at: '2026-01-02T00:01:00.000Z' },
      { user: { login: 'reviewer-example' }, body: `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``, created_at: '2026-01-02T00:02:00.000Z' },
    ],
  });
  const runCodex = (args: string[]) => {
    if (args[0]?.endsWith(`/commits/${HEAD.slice(0, 10)}`)) return { sha: HEAD };
    return codexNullIssueComment.run(args);
  };
  expect(evaluate(collectSnapshot(runCodex, 'example/project', 7, codexPolicy), codexPolicy).ready).toBe(true);
});

test('externalComments disabled makes zero extra API calls', () => {
  const baseline = fakeGitHub();
  collectSnapshot(baseline.run, 'example/project', 7, policy());

  const disabledPolicy = parsePolicy({
    ...policy(),
    externalComments: {
      enabled: false,
      trustedLogins: [],
      allowlistedBots: [],
      includeLinkedIssues: true,
    },
  });
  const withDisabled = fakeGitHub();
  const snap = collectSnapshot(withDisabled.run, 'example/project', 7, disabledPolicy);
  expect('externalComments' in snap).toBe(false);
  expect(withDisabled.calls).toEqual(baseline.calls);
});

test('collects PR comments, non-empty review bodies, inline comments, and paginated/cross-repo linked issues', () => {
  const s = snapshot();
  s.reviews = [
    { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '   ', at: '2026-01-02T00:00:00.000Z' },
    { login: 'outside-reviewer', state: 'COMMENTED', commit: HEAD, body: 'Consider race condition.', at: '2026-01-02T00:30:00.000Z' },
  ];
  const ecPolicy = parsePolicy({
    ...policy(),
    externalComments: {
      enabled: true,
      trustedLogins: ['reviewer-example'],
      allowlistedBots: ['ci-bot[bot]'],
      includeLinkedIssues: true,
    },
  });

  let closingPage = 0;
  let prBodyCalls = 0;
  const run: Runner = (args) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequest(number:$number){ number body }')) {
        prBodyCalls++;
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequest: {
                number: 7,
                body: 'Fixes #12\nRefs #7\n```\nCloses #999\n```\nCloses https://github.com/other/repo/issues/888',
              },
            },
          },
        };
      }
      if (query.includes('closingIssuesReferences(')) {
        closingPage++;
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequest: {
                number: 7,
                closingIssuesReferences: closingPage === 1
                  ? {
                      nodes: [{ id: 'I_12', number: 12, repository: { nameWithOwner: 'example/project' } }],
                      pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                    }
                  : {
                      nodes: [{ id: 'I_34', number: 34, repository: { nameWithOwner: 'other/lib' } }],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
              },
            },
          },
        };
      }
      if (query.includes('reviewThreads(')) {
        return { data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
      }
      if (query.includes('timelineItems(')) {
        return { data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
      }
      return {
        data: {
          repository: {
            nameWithOwner: s.repository,
            pullRequest: {
              number: 7,
              author: { login: s.author },
              state: s.state,
              isDraft: s.draft,
              isCrossRepository: false,
              headRefOid: s.head,
              headRefName: s.headBranch,
              baseRefOid: s.base,
              baseRefName: s.baseBranch,
              mergeable: s.mergeable,
              mergeStateStatus: s.mergeState,
            },
          },
        },
      };
    }
    if (endpoint.includes('/pulls/7/reviews?')) {
      return [[
        { id: 10, user: { login: 'reviewer-example', type: 'User' }, state: 'APPROVED', commit_id: HEAD, body: '   ', submitted_at: '2026-01-02T00:00:00Z', html_url: 'https://github.com/example/project/pull/7#pullrequestreview-10' },
        { id: 11, user: { login: 'outside-reviewer', type: 'User' }, state: 'COMMENTED', commit_id: HEAD, body: 'Consider race condition.', submitted_at: '2026-01-02T00:30:00Z', html_url: 'https://github.com/example/project/pull/7#pullrequestreview-11' },
      ]];
    }
    if (endpoint.includes('/pulls/7/comments?')) {
      return [[
        { id: 20, user: { login: 'ci-bot[bot]', type: 'Bot' }, body: 'Looks clean.', created_at: '2026-01-02T00:40:00Z', html_url: 'https://github.com/example/project/pull/7#discussion_r20' },
        { id: 21, user: null, body: 'Deleted user note.', created_at: '2026-01-02T00:45:00Z', html_url: 'https://github.com/example/project/pull/7#discussion_r21' },
      ]];
    }
    if (endpoint.includes('repos/example/project/issues/7/comments?')) {
      return [[
        { id: 30, user: { login: 'mystery-actor' }, body: 'Missing user type.', created_at: '2026-01-02T00:50:00Z', html_url: 'https://github.com/example/project/pull/7#issuecomment-30' },
      ]];
    }
    if (endpoint.includes('repos/example/project/issues/12/comments?')) {
      return [[
        { id: 40, user: { login: 'issue-reporter', type: 'User' }, body: 'Edge case reproduced.', created_at: '2026-01-02T01:00:00Z', html_url: 'https://github.com/example/project/issues/12#issuecomment-40' },
      ]];
    }
    if (endpoint.includes('repos/other/lib/issues/34/comments?')) {
      return [[
        { id: 40, user: { login: 'upstream-user', type: 'User' }, body: 'Cross-repo report.', created_at: '2026-01-02T01:10:00Z', html_url: 'https://github.com/other/lib/issues/34#issuecomment-40' },
      ]];
    }
    if (endpoint.includes('/check-runs?')) {
      return [{ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 } }] }];
    }
    if (endpoint.includes('/statuses?')) return [[]];
    if (endpoint.includes('/pulls?')) return [[]];
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const collected = collectSnapshot(run, 'example/project', 7, ecPolicy);
  expect(prBodyCalls).toBe(1);
  expect(closingPage).toBe(2);
  expect(collected.externalComments?.complete).toBe(true);
  expect(collected.externalComments?.linkedIssueNumbers).toEqual([12, 34]);
  expect(collected.externalComments?.comments.map((c) => c.id)).toEqual([
    'pr_comment:30',
    'pr_review:11',
    'pr_inline_comment:20',
    'pr_inline_comment:21',
    'linked_issue_comment:example/project#12:40',
    'linked_issue_comment:other/lib#34:40',
  ]);
  const decision = evaluate(collected, ecPolicy);
  expect(decision.ready).toBe(false);
  expect(decision.externalCommentBlockers?.map((b) => ({ id: b.id, reason: b.reason }))).toEqual([
    { id: 'pr_review:11', reason: 'external_human' },
    { id: 'pr_inline_comment:21', reason: 'ambiguous_author' },
    { id: 'pr_comment:30', reason: 'ambiguous_author' },
    { id: 'linked_issue_comment:example/project#12:40', reason: 'external_human' },
    { id: 'linked_issue_comment:other/lib#34:40', reason: 'external_human' },
  ]);
});

test('collectSnapshot fails closed on malformed external comment payloads or repeating closingIssuesReferences cursor', () => {
  const ecPolicy = parsePolicy({
    ...policy(),
    externalComments: {
      enabled: true,
      trustedLogins: [],
      allowlistedBots: [],
      includeLinkedIssues: true,
    },
  });

  const makeBase = (overrides: Runner): Runner => (args) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequest(number:$number){ number body }')) {
        return { data: { repository: { nameWithOwner: 'example/project', pullRequest: { number: 7, body: '' } } } };
      }
      if (query.includes('closingIssuesReferences(')) {
        return overrides(args);
      }
    }
    if (endpoint.includes('/pulls/7/comments?') || endpoint.includes('/issues/7/comments?')) {
      return overrides(args);
    }
    return fakeGitHub().run(args);
  };

  // 重複 cursor
  const repeatCursor = makeBase((args) => {
    if (args[0] === 'graphql') {
      return {
        data: {
          repository: {
            nameWithOwner: 'example/project',
            pullRequest: {
              number: 7,
              closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'stuck' } },
            },
          },
        },
      };
    }
    return [[]];
  });
  expect(() => collectSnapshot(repeatCursor, 'example/project', 7, ecPolicy)).toThrow();

  // 缺少 id / timestamp / html_url
  for (const badComment of [
    { user: { login: 'a', type: 'User' }, body: 'x', created_at: '2026-01-02T00:00:00Z', html_url: 'https://github.com/example/project/pull/7#issuecomment-1' },
    { id: 1, user: { login: 'a', type: 'User' }, body: 'x', html_url: 'https://github.com/example/project/pull/7#issuecomment-1' },
    { id: 1, user: { login: 'a', type: 'User' }, body: 'x', created_at: '2026-01-02T00:00:00Z' },
    { id: 1, user: { login: 'a', type: 'User' }, body: 'x', created_at: '2026-01-02T00:00:00Z', html_url: 'http://github.com/example/project/pull/7#issuecomment-1' },
  ]) {
    const badRun = makeBase((args) => {
      if (args[0]!.includes('/issues/7/comments?')) return [[badComment]];
      if (args[0]!.includes('/pulls/7/comments?')) return [[]];
      return { data: { repository: { nameWithOwner: 'example/project', pullRequest: { number: 7, closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
    });
    expect(() => collectSnapshot(badRun, 'example/project', 7, ecPolicy)).toThrow();
  }

  // pr.body 非字串（如數字）與畸形 closingIssuesReferences 節點皆必須拒絕。
  const badPrBody: Runner = (args) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql' && args.some((a) => a.includes('pullRequest(number:$number){ number body }'))) {
      return { data: { repository: { nameWithOwner: 'example/project', pullRequest: { number: 7, body: 123 } } } };
    }
    return makeBase(() => [[]])(args);
  };
  expect(() => collectSnapshot(badPrBody, 'example/project', 7, ecPolicy)).toThrow();

  const badClosingNode = makeBase((args) => {
    if (args[0] === 'graphql') {
      return {
        data: {
          repository: {
            nameWithOwner: 'example/project',
            pullRequest: { number: 7, closingIssuesReferences: { nodes: [{ id: 'I_bad', number: 0, repository: { nameWithOwner: 'example/project' } }], pageInfo: { hasNextPage: false, endCursor: null } } },
          },
        },
      };
    }
    return [[]];
  });
  expect(() => collectSnapshot(badClosingNode, 'example/project', 7, ecPolicy)).toThrow();

  // 分頁重複 comment ID 必須 fail closed。
  const dupCommentPage = makeBase((args) => {
    if (args[0]!.includes('/issues/7/comments?')) {
      const c = { id: 55, user: { login: 'a', type: 'User' }, body: 'dup', created_at: '2026-01-02T00:00:00Z', html_url: 'https://github.com/example/project/pull/7#issuecomment-55' };
      return [[c], [c]];
    }
    if (args[0]!.includes('/pulls/7/comments?')) return [[]];
    return { data: { repository: { nameWithOwner: 'example/project', pullRequest: { number: 7, closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
  });
  expect(() => collectSnapshot(dupCommentPage, 'example/project', 7, ecPolicy)).toThrow();
});

test('externalComments supports includeLinkedIssues:false, invisible-only review bodies, pr.body:null, single-fetch reuse, and skips audit-history', () => {
  const noLinkedPolicy = parsePolicy({
    ...policy(),
    externalComments: {
      enabled: true,
      trustedLogins: ['reviewer-example'],
      allowlistedBots: [],
      includeLinkedIssues: false,
    },
  });
  const baseCalls: string[][] = [];
  const runNoLinked: Runner = (args) => {
    baseCalls.push(args);
    const endpoint = args[0]!;
    if (endpoint.includes('/pulls/7/reviews?')) {
      return [[
        { id: 1, user: { login: 'reviewer-example', type: 'User' }, state: 'APPROVED', commit_id: HEAD, body: null, submitted_at: '2026-01-02T00:00:00Z', html_url: 'https://github.com/example/project/pull/7#pullrequestreview-1' },
        { id: 2, user: { login: 'outside-user', type: 'User' }, state: 'COMMENTED', commit_id: HEAD, body: '\ufeff', submitted_at: '2026-01-02T00:01:00Z', html_url: 'https://github.com/example/project/pull/7#pullrequestreview-2' },
        { id: 3, user: { login: 'outside-user', type: 'User' }, state: 'COMMENTED', commit_id: HEAD, body: '\u200b', submitted_at: '2026-01-02T00:02:00Z', html_url: 'https://github.com/example/project/pull/7#pullrequestreview-3' },
      ]];
    }
    return fakeGitHub().run(args);
  };
  const snapNoLinked = collectSnapshot(runNoLinked, 'example/project', 7, noLinkedPolicy);
  expect(baseCalls.some((a) => a.some((x) => x.includes('closingIssuesReferences') || x.includes('number body')))).toBe(false);
  expect(snapNoLinked.externalComments?.linkedIssueNumbers).toEqual([]);
  // body: null 被略過，BOM（\ufeff）與 ZWSP（\u200b）皆必須保留並阻擋。
  expect(snapNoLinked.externalComments?.comments.map((c) => c.id)).toEqual(['pr_review:2', 'pr_review:3']);

  // codex / gemini 啟用 externalComments 時，issue/inline comments 各只讀取一次且支援 pr.body: null。
  for (const kind of ['codex', 'gemini'] as const) {
    const botLogin = kind === 'gemini' ? 'gemini-code-assist[bot]' : 'codex-bot[bot]';
    const pol = parsePolicy({
      ...policy(),
      review: { kind, logins: [botLogin], minimum: 1 },
      externalComments: { enabled: true, trustedLogins: [], allowlistedBots: [botLogin], includeLinkedIssues: true },
    });
    const calls: string[][] = [];
    const runReuse: Runner = (args) => {
      calls.push(args);
      const endpoint = args[0]!;
      if (endpoint === 'graphql') {
        const query = args.find((a) => a.startsWith('query='))!;
        if (query.includes('pullRequest(number:$number){ number body }')) {
          return { data: { repository: { nameWithOwner: 'example/project', pullRequest: { number: 7, body: null } } } };
        }
        if (query.includes('closingIssuesReferences(')) {
          return { data: { repository: { nameWithOwner: 'example/project', pullRequest: { number: 7, closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
        }
      }
      return fakeGitHub().run(args);
    };
    collectSnapshot(runReuse, 'example/project', 7, pol);
    expect(calls.filter((a) => a[0]!.includes('/issues/7/comments?'))).toHaveLength(1);
    expect(calls.filter((a) => a[0]!.includes('/pulls/7/comments?'))).toHaveLength(1);
  }

  // collectMergedHistory（asOfInstant !== undefined）必須略過外部留言與關聯 issue 查詢。
  const histPolicy = parsePolicy({
    ...policy(),
    externalComments: { enabled: true, trustedLogins: [], allowlistedBots: [], includeLinkedIssues: true },
  });
  const histCalls: string[][] = [];
  const merged = snapshot();
  merged.state = 'MERGED';
  const histRun: Runner = (args) => {
    histCalls.push(args);
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequests: {
                nodes: [{ id: 'PR_7', number: 7, mergedAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-03T00:00:00Z' }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      if (query.includes('number body') || query.includes('closingIssuesReferences(')) {
        throw new Error('collectMergedHistory must skip external comment GraphQL queries');
      }
    }
    if (endpoint.includes('/issues/7/comments?') || endpoint.includes('/pulls/7/comments?')) {
      throw new Error('collectMergedHistory must skip external comment REST queries');
    }
    if (endpoint.includes('/check-runs?')) {
      return [{ check_runs: [{ id: 1, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-01-02T00:00:00Z', completed_at: '2026-01-02T00:05:00Z', app: { id: 15368 } }] }];
    }
    return fakeGitHub(merged).run(args);
  };
  const [histSnap] = collectMergedHistory(histRun, 'example/project', { limit: 1, policy: histPolicy });
  expect('externalComments' in histSnap!).toBe(false);
  expect(histCalls.some((a) => a[0]!.includes('/issues/7/comments?') || a[0]!.includes('/pulls/7/comments?'))).toBe(false);
});


