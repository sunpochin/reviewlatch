/* 檔案用途：驗證分頁、來源與競態；所在層：adapter 測試；主要關聯：github.ts。 */
import { expect, test } from 'bun:test';
import { evaluate } from '../../src/gate.ts';
import { collectMergedHistory, collectSnapshot, OperationError, readRevision, type Runner } from '../../src/github.ts';
import { auditHistory } from '../../src/history.ts';
import { parsePolicy } from '../../src/policy.ts';
import { InputError, object, UNKNOWN_COMMIT_SHA } from '../../src/model.ts';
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
test('GraphQL response with own errors: null fails closed with OperationError(github)', () => {
  const fake = fakeGitHub();
  const run: Runner = (args) => {
    const resp = fake.run(args) as Record<string, unknown>;
    if (args[0] === 'graphql') return { ...resp, errors: null };
    return resp;
  };
  expect(() => collectSnapshot(run, 'example/project', 7, policy())).toThrow(OperationError);
});

test('duplicate node IDs across paginated reviewThreads fail closed', () => {
  const fake = fakeGitHub();
  let page = 0;
  const run: Runner = (args) => {
    if (args.some((a) => a.includes('reviewThreads('))) {
      page++;
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: 'dup-thread', isResolved: true, path: 'src/a.ts' }],
                pageInfo: { hasNextPage: page === 1, endCursor: page === 1 ? 'cursor-1' : null },
              },
            },
          },
        },
      };
    }
    return fake.run(args);
  };
  expect(() => collectSnapshot(run, 'example/project', 7, policy())).toThrow(OperationError);
});

test('mismatched nameWithOwner distinguishes repoMismatch from malformed/non-ASCII github errors', () => {
  const catchOpCode = (fn: () => unknown): string | undefined => {
    try {
      fn();
    } catch (error) {
      if (error instanceof OperationError) return error.code;
      throw error;
    }
    throw new Error('expected OperationError');
  };

  // readRevision：合法 ASCII 名稱不符（如倉庫改名轉址）回報 repoMismatch。
  const fakeRepo = fakeGitHub();
  const wrongRepo: Runner = (args) => {
    const resp = fakeRepo.run(args);
    if (args.some((a) => a.includes('nameWithOwner'))) {
      const data = object(object(resp).data);
      object(data.repository).nameWithOwner = 'org-new/app';
    }
    return resp;
  };
  expect(catchOpCode(() => readRevision(wrongRepo, 'org-old/app', 7))).toBe('repoMismatch');
  expect(catchOpCode(() => collectSnapshot(wrongRepo, 'org-old/app', 7, policy()))).toBe('repoMismatch');

  // connection：分頁回應若 canonical repo 名稱不符，亦須回報 repoMismatch。
  const wrongConnFake = fakeGitHub();
  const wrongConn: Runner = (args) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('reviewThreads(')) {
      return {
        data: {
          repository: {
            nameWithOwner: 'org-new/app',
            pullRequest: {
              number: 7,
              reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        },
      };
    }
    return wrongConnFake.run(args);
  };
  expect(catchOpCode(() => collectSnapshot(wrongConn, 'org-old/app', 7, policy()))).toBe('repoMismatch');

  // collectMergedHistory：列表查詢若回傳改名後的 nameWithOwner，須回報 repoMismatch。
  const wrongHistory: Runner = () => ({
    data: {
      repository: {
        nameWithOwner: 'org-new/app',
        pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    },
  });
  expect(catchOpCode(() => collectMergedHistory(wrongHistory, 'org-old/app'))).toBe('repoMismatch');

  // 非 ASCII（如 Kelvin 符號折疊）或格式錯誤的 nameWithOwner 仍須維持 github 錯誤。
  const nonAsciiRepo: Runner = (args) => {
    const resp = fakeRepo.run(args);
    if (args.some((a) => a.includes('nameWithOwner'))) {
      const data = object(object(resp).data);
      object(data.repository).nameWithOwner = 'example/\u212a-repo';
    }
    return resp;
  };
  expect(catchOpCode(() => readRevision(nonAsciiRepo, 'example/k-repo', 7))).toBe('github');

  const fakeSha = fakeGitHub();
  const wrongCheckSha: Runner = (args) =>
    args[0]?.includes('/check-runs?')
      ? [{ check_runs: [{ name: 'test', head_sha: 'c'.repeat(40), status: 'completed', conclusion: 'success', app: { id: 15368 } }] }]
      : fakeSha.run(args);
  expect(() => collectSnapshot(wrongCheckSha, 'example/project', 7, policy())).toThrow(OperationError);

  const fakeShort = fakeGitHub();
  const shortChecks: Runner = (args) =>
    args[0]?.includes('/check-runs?')
      ? [{ total_count: 2, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 } }] }]
      : fakeShort.run(args);
  expect(() => collectSnapshot(shortChecks, 'example/project', 7, policy())).toThrow(OperationError);
});

test.each(['base', 'baseBranch', 'draft', 'state'] as const)(
  'drift in %s between first and final readRevision throws OperationError(changed)',
  (field) => {
    const s = snapshot();
    const fake = fakeGitHub(s);
    let revisions = 0;
    const run: Runner = (args) => {
      if (args.some((a) => a.includes('nameWithOwner'))) {
        revisions++;
        if (revisions === 2) {
          if (field === 'base') s.base = 'd'.repeat(40);
          if (field === 'baseBranch') s.baseBranch = 'develop';
          if (field === 'draft') s.draft = true;
          if (field === 'state') s.state = 'CLOSED';
        }
      }
      return fake.run(args);
    };
    expect(() => collectSnapshot(run, 'example/project', 7, policy())).toThrow('changed');
  },
);

test('timelineItems filters BASE_REF_CHANGED_EVENT, sorts timestamps accurately, and still fails closed on null nodes', () => {
  // (a) 確認送出的 timelineItems GraphQL 查詢包含 itemTypes:[BASE_REF_CHANGED_EVENT]，
  //     (b) 確認跨頁且亂序的 BaseRefChangedEvent 時間戳仍正確排序取出最新 lastBaseChange，
  //     (c) 確認過濾後的 timelineItems.nodes 若仍出現 null 節點，依然必須 fail closed 拋出 InputError('node')。
  const seenQueries: string[] = [];
  const seenCursors: Array<string | undefined> = [];
  const baseFake = fakeGitHub();
  let page = 0;
  const runSorted: Runner = (args) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('timelineItems(')) {
      seenQueries.push(query);
      seenCursors.push(args.find((a) => a.startsWith('cursor=')));
      page++;
      return {
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                nodes: page === 1
                  ? [
                      { __typename: 'BaseRefChangedEvent', createdAt: '2026-01-03T12:00:00Z' },
                      { __typename: 'LabeledEvent', createdAt: '2026-01-05T00:00:00Z' },
                    ]
                  : [
                      { __typename: 'BaseRefChangedEvent', createdAt: '2026-01-02T08:30:00Z' },
                      { __typename: 'BaseRefChangedEvent', createdAt: '2026-01-04T09:15:30.250Z' },
                    ],
                pageInfo: { hasNextPage: page === 1, endCursor: page === 1 ? 'tl-cursor-1' : null },
              },
            },
          },
        },
      };
    }
    return baseFake.run(args);
  };
  const collected = collectSnapshot(runSorted, 'example/project', 7, policy());
  expect(seenQueries).toHaveLength(2);
  expect(seenCursors).toEqual([undefined, 'cursor=tl-cursor-1']);
  for (const query of seenQueries) {
    expect(query).toContain('timelineItems(first:100,after:$cursor,itemTypes:[BASE_REF_CHANGED_EVENT])');
  }
  expect(collected.lastBaseChange).toBe('2026-01-04T09:15:30.250Z');

  // 即使已加上 itemTypes 過濾，意外的 null 節點仍須拋出 InputError('node')。
  const nullQueries: string[] = [];
  const runNullNode: Runner = (args) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('timelineItems(')) {
      nullQueries.push(query);
      return {
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                nodes: [null],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      };
    }
    return baseFake.run(args);
  };
  let caught: unknown;
  try {
    collectSnapshot(runNullNode, 'example/project', 7, policy());
  } catch (error) {
    caught = error;
  }
  expect(nullQueries).toHaveLength(1);
  expect(nullQueries[0]).toContain('timelineItems(first:100,after:$cursor,itemTypes:[BASE_REF_CHANGED_EVENT])');
  expect(caught).toBeInstanceOf(InputError);
  expect((caught as InputError).field).toBe('node');
});
