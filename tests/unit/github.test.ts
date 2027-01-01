/* 檔案用途：驗證分頁、來源與競態；所在層：adapter 測試；主要關聯：github.ts。 */
import { expect, test } from 'bun:test';
import { evaluate } from '../../src/gate.ts';
import { collectMergedHistory, collectMergedHistoryAsync, collectSnapshot, OperationError, type AsyncRunner, type Runner } from '../../src/github.ts';
import { auditHistory } from '../../src/history.ts';
import { parsePolicy } from '../../src/policy.ts';
import { InputError, object, UNKNOWN_COMMIT_SHA } from '../../src/model.ts';
import { BASE, HEAD, fakeGitHub, policy, revision, snapshot } from '../fixtures.ts';

test('collects a complete API snapshot', () => {
  const fake = fakeGitHub();
  expect(collectSnapshot(fake.run, 'example/project', 7, policy())).toEqual(snapshot());
  // 首頁合併 PR_FIELDS + reviewThreads + timelineItems，加上收尾 readRevision，共 2 次 GraphQL（原 4 次）與 6 次總呼叫（原 8 次）。
  expect(fake.calls.filter((a) => a[0] === 'graphql')).toHaveLength(2);
  expect(fake.calls).toHaveLength(6);
});
test('paginates threads including a blocker on the second page', () => {
  const fake = fakeGitHub(); let pages = 0;
  const run: Runner = (args) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('reviewThreads(')) {
      pages++;
      const threadConn = {
        nodes: pages === 1 ? [] : [{ id: 'later-thread', isResolved: false, path: 'test.ts' }],
        pageInfo: { hasNextPage: pages === 1, endCursor: 'cursor-one' },
      };
      if (query.includes('timelineItems(')) {
        return { data: { repository: { nameWithOwner: 'example/project', pullRequest: {
          ...revision(),
          reviewThreads: threadConn,
          timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        } } } };
      }
      return { data: { repository: { pullRequest: { reviewThreads: threadConn } } } };
    }
    return fake.run(args);
  };
  expect(collectSnapshot(run, 'example/project', 7, policy()).threads).toHaveLength(1);
  expect(pages).toBe(2);
});
test('rejects an incomplete or repeating cursor', () => {
  const fake = fakeGitHub();
  const run: Runner = (args) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('reviewThreads(')) {
      const threadConn = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'repeat' } };
      if (query.includes('timelineItems(')) {
        return { data: { repository: { nameWithOwner: 'example/project', pullRequest: {
          ...revision(),
          reviewThreads: threadConn,
          timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        } } } };
      }
      return { data: { repository: { pullRequest: { reviewThreads: threadConn } } } };
    }
    return fake.run(args);
  };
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
test('collectSnapshot never fetches PR review comments or issue comments', () => {
  const fake = fakeGitHub(snapshot());
  collectSnapshot(fake.run, 'example/project', 7, policy());
  expect(fake.calls.some((a) => a[0]!.includes('/pulls/7/comments?'))).toBe(false);
  expect(fake.calls.some((a) => a[0]!.includes('/issues/7/comments?'))).toBe(false);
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

  // 4. 空字串 commit_id 或全零 headRefOid 仍必須拒絕。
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
test('deleted GitHub accounts (review.user: null) fail closed without colliding or crashing', () => {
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
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('reviewThreads(')) {
      page++;
      const threadConn = {
        nodes: [{ id: 'dup-thread', isResolved: true, path: 'src/a.ts' }],
        pageInfo: { hasNextPage: page === 1, endCursor: page === 1 ? 'cursor-1' : null },
      };
      if (query.includes('timelineItems(')) {
        return { data: { repository: { nameWithOwner: 'example/project', pullRequest: {
          ...revision(),
          reviewThreads: threadConn,
          timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        } } } };
      }
      return { data: { repository: { pullRequest: { reviewThreads: threadConn } } } };
    }
    return fake.run(args);
  };
  expect(() => collectSnapshot(run, 'example/project', 7, policy())).toThrow(OperationError);
  expect(page).toBe(2);
});

test('mismatched nameWithOwner throws repoMismatch with canonical name while malformed non-ASCII throws github', () => {
  const fakeRepo = fakeGitHub();
  const wrongRepo: Runner = (args) => {
    const resp = fakeRepo.run(args);
    if (args.some((a) => a.includes('nameWithOwner'))) {
      const data = object(object(resp).data);
      object(data.repository).nameWithOwner = 'other/repo';
    }
    return resp;
  };
  try {
    collectSnapshot(wrongRepo, 'example/project', 7, policy());
    throw new Error('expected repoMismatch');
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    expect(error.code).toBe('repoMismatch');
    expect(error.detail).toBe('other/repo');
  }

  try {
    collectMergedHistory(() => ({
      data: { repository: { nameWithOwner: 'moved/repo', pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } },
    }), 'example/project');
    throw new Error('expected repoMismatch');
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    expect(error.code).toBe('repoMismatch');
    expect(error.detail).toBe('moved/repo');
  }

  const fakeKelvin = fakeGitHub();
  const kelvinRepo: Runner = (args) => {
    const resp = fakeKelvin.run(args);
    if (args.some((a) => a.includes('nameWithOwner'))) {
      const data = object(object(resp).data);
      object(data.repository).nameWithOwner = 'example/proje\u212at';
    }
    return resp;
  };
  try {
    collectSnapshot(kelvinRepo, 'example/project', 7, policy());
    throw new Error('expected github');
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    expect(error.code).toBe('github');
    expect(error.detail).toBeUndefined();
  }

  // 畸形純 ASCII nameWithOwner（非 OWNER/REPO 結構）仍須歸類為 github，不得誤報 repoMismatch 並回顯非法名稱。
  for (const malformed of ['invalid', '/', 'org/repo/extra', '../foo']) {
    const fakeBad = fakeGitHub();
    const badRepo: Runner = (args) => {
      const resp = fakeBad.run(args);
      if (args.some((a) => a.includes('nameWithOwner'))) {
        const data = object(object(resp).data);
        object(data.repository).nameWithOwner = malformed;
      }
      return resp;
    };
    try {
      collectSnapshot(badRepo, 'example/project', 7, policy());
      throw new Error(`expected github for ${malformed}`);
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      expect(error.code).toBe('github');
      expect(error.detail).toBeUndefined();
    }
  }

  // 合併首頁符合後，分頁 continuation 途中若回傳不同 canonical nameWithOwner 也須拋出 repoMismatch。
  let connectionHit = false;
  const baseOld = { ...snapshot(), repository: 'org-old/app' };
  const fakeConn = fakeGitHub(baseOld);
  const mismatchConn: Runner = (args) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('reviewThreads(') && query.includes('timelineItems(')) {
      return { data: { repository: { nameWithOwner: 'org-old/app', pullRequest: {
        ...revision(baseOld),
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'conn-cursor-1' } },
        timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      } } } };
    }
    if (query.includes('reviewThreads(')) {
      connectionHit = true;
      return { data: { repository: { nameWithOwner: 'org-new/app', pullRequest: {
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      } } } };
    }
    return fakeConn.run(args);
  };
  try {
    collectSnapshot(mismatchConn, 'org-old/app', 7, policy());
    throw new Error('expected repoMismatch from connection');
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    expect(connectionHit).toBe(true);
    expect(error.code).toBe('repoMismatch');
    expect(error.detail).toBe('org-new/app');
  }

  expect(() => collectSnapshot(fakeGitHub().run, 'example/project', 7, { ...policy(), review: { kind: 'approval', logins: ['a'], minimum: 0 } })).toThrow(InputError);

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
  // (a) 確認合併首頁與續頁 timelineItems GraphQL 查詢皆包含 itemTypes:[BASE_REF_CHANGED_EVENT]，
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
      const timelineConn = {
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
      };
      if (query.includes('reviewThreads(')) {
        return { data: { repository: { nameWithOwner: 'example/project', pullRequest: {
          ...revision(),
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          timelineItems: timelineConn,
        } } } };
      }
      return { data: { repository: { pullRequest: { timelineItems: timelineConn } } } };
    }
    return baseFake.run(args);
  };
  const collected = collectSnapshot(runSorted, 'example/project', 7, policy());
  expect(seenQueries).toHaveLength(2);
  expect(seenCursors).toEqual([undefined, 'cursor=tl-cursor-1']);
  expect(seenQueries[0]).toContain('timelineItems(first:100,itemTypes:[BASE_REF_CHANGED_EVENT])');
  expect(seenQueries[1]).toContain('timelineItems(first:100,after:$cursor,itemTypes:[BASE_REF_CHANGED_EVENT])');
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
            nameWithOwner: 'example/project',
            pullRequest: {
              ...revision(),
              reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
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
  expect(nullQueries[0]).toContain('timelineItems(first:100,itemTypes:[BASE_REF_CHANGED_EVENT])');
  expect(caught).toBeInstanceOf(InputError);
  expect((caught as InputError).field).toBe('node');
});

function mergedPrFixture(number: number, head = HEAD) {
  return {
    number,
    author: { login: 'author-example' },
    state: 'MERGED',
    isDraft: false,
    isCrossRepository: false,
    headRefOid: head,
    headRefName: `feature/pr-${number}`,
    baseRefOid: BASE,
    baseRefName: 'main',
    mergeable: 'UNKNOWN',
    mergeStateStatus: 'UNKNOWN',
  };
}

test('collectMergedHistory reduces per-PR calls via bundled GraphQL (1 listing + 5 calls per PR)', () => {
  const calls: string[][] = [];
  const run: Runner = (args) => {
    calls.push(args);
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequests: {
                nodes: [
                  { id: 'PR_1', number: 1, mergedAt: '2026-12-20T12:00:00Z', updatedAt: '2026-12-20T12:00:05Z' },
                  { id: 'PR_2', number: 2, mergedAt: '2026-12-21T12:00:00Z', updatedAt: '2026-12-21T12:00:05Z' },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      const prNumber = Number(args.find((a) => a.startsWith('number='))!.slice('number='.length));
      if (query.includes('reviewThreads(') && query.includes('timelineItems(')) {
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequest: {
                ...mergedPrFixture(prNumber),
                reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              },
            },
          },
        };
      }
      return { data: { repository: { nameWithOwner: 'example/project', pullRequest: mergedPrFixture(prNumber) } } };
    }
    if (endpoint.includes('/reviews?')) return [[]];
    if (endpoint.includes('/check-runs?')) return [{ check_runs: [] }];
    if (endpoint.includes('/statuses?')) return [[]];
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };
  const snaps = collectMergedHistory(run, 'example/project', { limit: 2 });
  expect(snaps.map((s) => s.number)).toEqual([2, 1]);
  // 1 次清單查詢 + 每張 PR 5 次（2 GraphQL + 3 REST，原 7 次）= 11 次總呼叫。
  expect(calls).toHaveLength(11);
  expect(calls.filter((c) => c[0] === 'graphql')).toHaveLength(5);
});

test('collectMergedHistoryAsync preserves deterministic order under out-of-order completion, bounds concurrency, and paginates', async () => {
  const delays = new Map<number, number>([[30, 45], [20, 5], [10, 25], [40, 15]]);
  const activePrs = new Set<number>();
  let maxConcurrentPrs = 0;
  let threadPagesFor30 = 0;
  let timelinePagesFor30 = 0;
  let listingPages = 0;
  const runAsync: AsyncRunner = async (args) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        listingPages++;
        const cursor = args.find((a) => a.startsWith('cursor='))?.slice('cursor='.length);
        if (!cursor) {
          return {
            data: {
              repository: {
                nameWithOwner: 'example/project',
                pullRequests: {
                  nodes: [
                    { id: 'PR_20', number: 20, mergedAt: '2026-12-20T12:00:00Z', updatedAt: '2026-12-24T12:00:00Z' },
                    { id: 'PR_40', number: 40, mergedAt: '2026-12-23T12:00:00Z', updatedAt: '2026-12-23T12:00:05Z' },
                  ],
                  pageInfo: { hasNextPage: true, endCursor: 'hist-p2' },
                },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequests: {
                nodes: [
                  { id: 'PR_30', number: 30, mergedAt: '2026-12-22T12:00:00Z', updatedAt: '2026-12-22T12:00:05Z' },
                  { id: 'PR_10', number: 10, mergedAt: '2026-12-19T12:00:00Z', updatedAt: '2026-12-19T12:00:05Z' },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      const prNumber = Number(args.find((a) => a.startsWith('number='))!.slice('number='.length));
      if (query.includes('reviewThreads(') && query.includes('timelineItems(')) {
        activePrs.add(prNumber);
        maxConcurrentPrs = Math.max(maxConcurrentPrs, activePrs.size);
        await new Promise((r) => setTimeout(r, delays.get(prNumber) ?? 1));
        const hasMore30 = prNumber === 30;
        if (hasMore30) { threadPagesFor30++; timelinePagesFor30++; }
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequest: {
                ...mergedPrFixture(prNumber),
                reviewThreads: {
                  nodes: hasMore30 ? [{ id: 't-30-1', isResolved: true, path: 'a.ts', comments: { nodes: [{ createdAt: '2026-12-21T00:00:00Z' }] } }] : [],
                  pageInfo: { hasNextPage: hasMore30, endCursor: hasMore30 ? 't-c1' : null },
                },
                timelineItems: {
                  nodes: hasMore30 ? [{ __typename: 'BaseRefChangedEvent', createdAt: '2026-12-20T00:00:00Z' }] : [],
                  pageInfo: { hasNextPage: hasMore30, endCursor: hasMore30 ? 'tl-c1' : null },
                },
              },
            },
          },
        };
      }
      if (query.includes('reviewThreads(')) {
        threadPagesFor30++;
        return {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [{ id: 't-30-2', isResolved: false, path: 'b.ts', comments: { nodes: [{ createdAt: '2026-12-21T01:00:00Z' }] } }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      if (query.includes('timelineItems(')) {
        timelinePagesFor30++;
        return {
          data: {
            repository: {
              pullRequest: {
                timelineItems: {
                  nodes: [{ __typename: 'BaseRefChangedEvent', createdAt: '2026-12-21T06:00:00Z' }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      activePrs.delete(prNumber);
      return { data: { repository: { nameWithOwner: 'example/project', pullRequest: mergedPrFixture(prNumber) } } };
    }
    if (endpoint.includes('/reviews?')) return [[]];
    if (endpoint.includes('/check-runs?')) return [{ check_runs: [] }];
    if (endpoint.includes('/statuses?')) return [[]];
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };
  const snaps = await collectMergedHistoryAsync(runAsync, 'example/project', { limit: 4, concurrency: 2 });
  expect(snaps.map((s) => s.number)).toEqual([40, 30, 20, 10]);
  expect(listingPages).toBe(2);
  expect(maxConcurrentPrs).toBe(2);
  expect(threadPagesFor30).toBe(2);
  expect(timelinePagesFor30).toBe(2);
  expect(snaps[1]!.threads.map((t) => t.id)).toEqual(['t-30-1', 't-30-2']);
  expect(snaps[1]!.lastBaseChange).toBe('2026-12-21T06:00:00.000Z');
});

test('collectMergedHistoryAsync fails closed on invalid concurrency, duplicate IDs, bad cursor, repoMismatch, and revision drift', async () => {
  for (const bad of [0, 9, 1.5, Number.NaN]) {
    await expect(collectMergedHistoryAsync(async () => ({}), 'example/project', { concurrency: bad })).rejects.toThrow(InputError);
  }
  const empty = await collectMergedHistoryAsync(async () => ({
    data: { repository: { nameWithOwner: 'example/project', pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } },
  }), 'example/project');
  expect(empty).toEqual([]);

  const makeSinglePrAsync = (mode: 'dupId' | 'badCursor' | 'repoMismatch' | 'drift'): AsyncRunner => {
    let revCalls = 0;
    return async (args) => {
      const endpoint = args[0]!;
      if (endpoint === 'graphql') {
        const query = args.find((a) => a.startsWith('query='))!;
        if (query.includes('pullRequests(states:[MERGED]')) {
          return {
            data: {
              repository: {
                nameWithOwner: 'example/project',
                pullRequests: {
                  nodes: [{ id: 'PR_9', number: 9, mergedAt: '2026-12-20T12:00:00Z', updatedAt: '2026-12-20T12:00:05Z' }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          };
        }
        if (query.includes('reviewThreads(') && query.includes('timelineItems(')) {
          revCalls++;
          const threadConn = mode === 'dupId'
            ? { nodes: [{ id: 'dup', isResolved: true, path: 'a.ts' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } }
            : mode === 'badCursor'
              ? { nodes: [], pageInfo: { hasNextPage: true, endCursor: '   ' } }
              : { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
          return {
            data: {
              repository: {
                nameWithOwner: mode === 'repoMismatch' ? 'moved/project' : 'example/project',
                pullRequest: {
                  ...mergedPrFixture(9),
                  reviewThreads: threadConn,
                  timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          };
        }
        if (query.includes('reviewThreads(')) {
          return {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: { nodes: [{ id: 'dup', isResolved: true, path: 'a.ts' }], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          };
        }
        revCalls++;
        const driftedHead = mode === 'drift' && revCalls === 2 ? 'c'.repeat(40) : HEAD;
        return { data: { repository: { nameWithOwner: 'example/project', pullRequest: mergedPrFixture(9, driftedHead) } } };
      }
      if (endpoint.includes('/reviews?')) return [[]];
      if (endpoint.includes('/check-runs?')) return [{ check_runs: [] }];
      if (endpoint.includes('/statuses?')) return [[]];
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    };
  };

  await expect(collectMergedHistoryAsync(makeSinglePrAsync('dupId'), 'example/project', { limit: 1 })).rejects.toThrow(OperationError);
  await expect(collectMergedHistoryAsync(makeSinglePrAsync('badCursor'), 'example/project', { limit: 1 })).rejects.toThrow(OperationError);
  await expect(collectMergedHistoryAsync(makeSinglePrAsync('repoMismatch'), 'example/project', { limit: 1 })).rejects.toMatchObject({ code: 'repoMismatch', detail: 'moved/project' });
  await expect(collectMergedHistoryAsync(makeSinglePrAsync('drift'), 'example/project', { limit: 1 })).rejects.toMatchObject({ code: 'changed' });
});
