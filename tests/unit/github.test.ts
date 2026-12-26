/* 檔案用途：驗證分頁、來源與競態；所在層：adapter 測試；主要關聯：github.ts。 */
import { expect, test } from 'bun:test';
import { evaluate } from '../../src/gate.ts';
import { collectSnapshot, isInvalidLineRejection, publishStatus, type Runner } from '../../src/github.ts';
import { auditHistory } from '../../src/history.ts';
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
