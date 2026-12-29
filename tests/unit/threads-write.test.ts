/* 檔案用途：驗證 review threads 顯式結案與回覆順序、缺 ID 拒絕與 dry-run 安全邊界；所在層：單元測試；主要關聯：threads-write.ts。 */
import { expect, test } from 'bun:test';
import { mutateReviewThreads, selectThreadTargets, validateReplyBody } from '../../src/threads-write.ts';

function threadGraphqlFixture(threads: Array<{ id: string; isResolved: boolean; path: string; commentId: number | null }>) {
  return (args: string[]) => {
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    if (query.includes('reviewThreads(')) {
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: threads.map((t) => ({
                  id: t.id,
                  isResolved: t.isResolved,
                  isOutdated: false,
                  path: t.path,
                  line: 10,
                  comments: { nodes: t.commentId !== null ? [{ databaseId: t.commentId }] : [] },
                })),
              },
            },
          },
        },
      };
    }
    throw new Error('Unexpected write in read-only path');
  };
}

test('validateReplyBody rejects empty, @codex, and @coderabbitai strings', () => {
  expect(() => validateReplyBody('   ')).toThrow();
  expect(() => validateReplyBody('Please @codex look again')).toThrow();
  expect(() => validateReplyBody('Please @coderabbitai resolve')).toThrow('coderabbitMention:reply');
  expect(validateReplyBody('  Fixed in abc1234  ')).toBe('Fixed in abc1234');
});

test('selectThreadTargets reports missing IDs cleanly', () => {
  const res = selectThreadTargets(
    [{ id: 'PRRT_1', isResolved: false, isOutdated: false, path: 'src/a.ts', line: 10, firstCommentId: 101 }],
    ['PRRT_1', 'PRRT_missing'],
  );
  expect(res.targets.map((t) => t.id)).toEqual(['PRRT_1']);
  expect(res.missing).toEqual(['PRRT_missing']);
});

test('mutateReviewThreads fails closed on missing IDs and dry-run does not mutate', () => {
  const run = threadGraphqlFixture([{ id: 'PRRT_1', isResolved: false, path: 'src/a.ts', commentId: 101 }]);
  expect(() =>
    mutateReviewThreads(run, 'example-org/example-app', 7, {
      resolveIds: ['PRRT_missing'],
      replyIds: [],
      execute: true,
    }),
  ).toThrow();

  const dry = mutateReviewThreads(run, 'example-org/example-app', 7, {
    resolveIds: ['PRRT_1'],
    replyIds: ['PRRT_1'],
    replyBody: 'Fixed in deadbeef',
    execute: false,
  });
  expect(dry.dryRun).toBe(true);
  expect(dry.resolved).toEqual(['PRRT_1']);
  expect(dry.replied).toEqual([]);
  expect(dry.pendingReplyIds).toEqual(['PRRT_1']);
});

test('mutateReviewThreads executes all resolve mutations BEFORE posting REST replies', () => {
  const ops: string[] = [];
  const run = (args: string[]) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const q = args.find((a) => a.startsWith('query=')) ?? '';
      if (q.includes('reviewThreads(')) {
        ops.push('read');
        return threadGraphqlFixture([
          { id: 'PRRT_1', isResolved: false, path: 'src/a.ts', commentId: 101 },
          { id: 'PRRT_2', isResolved: false, path: 'src/b.ts', commentId: 202 },
        ])(args);
      }
      if (q.includes('resolveReviewThread')) {
        const tid = args.find((a) => a.startsWith('threadId='))!.split('=')[1];
        ops.push(`resolve:${tid}`);
        return { data: { resolveReviewThread: { thread: { id: tid, isResolved: true } } } };
      }
    }
    if (endpoint.includes('/comments/101/replies')) {
      ops.push('reply:PRRT_1');
      return { html_url: 'https://github.com/example-org/example-app/pull/7#reply-1' };
    }
    if (endpoint.includes('/comments/202/replies')) {
      ops.push('reply:PRRT_2');
      return { html_url: 'https://github.com/example-org/example-app/pull/7#reply-2' };
    }
    throw new Error(`Unexpected call: ${args.join(' ')}`);
  };

  const result = mutateReviewThreads(run, 'example-org/example-app', 7, {
    resolveIds: ['PRRT_1', 'PRRT_2'],
    replyIds: ['PRRT_1', 'PRRT_2'],
    replyBody: 'Fixed in aaaa1111',
    execute: true,
  });
  expect(result.dryRun).toBe(false);
  expect(result.resolved).toEqual(['PRRT_1', 'PRRT_2']);
  expect(result.replied).toHaveLength(2);
  expect(ops).toEqual(['read', 'resolve:PRRT_1', 'resolve:PRRT_2', 'reply:PRRT_1', 'reply:PRRT_2']);
});

test('mutateReviewThreads fails closed when resolveReviewThread omits thread resolution proof', () => {
  const ops: string[] = [];
  const baseRun = (resolveResp: unknown) => (args: string[]) => {
    if (args[0] === 'graphql') {
      const q = args.find((a) => a.startsWith('query=')) ?? '';
      if (q.includes('reviewThreads(')) {
        ops.push('read');
        return threadGraphqlFixture([{ id: 'PRRT_1', isResolved: false, path: 'src/a.ts', commentId: 101 }])(args);
      }
      if (q.includes('resolveReviewThread')) {
        ops.push('resolve');
        return resolveResp;
      }
    }
    ops.push('reply');
    return {};
  };

  expect(() =>
    mutateReviewThreads(baseRun({ data: { resolveReviewThread: null } }), 'example-org/example-app', 7, {
      resolveIds: ['PRRT_1'],
      replyIds: ['PRRT_1'],
      replyBody: 'Fixed in aaaa1111',
      execute: true,
    }),
  ).toThrow('github');
  expect(() =>
    mutateReviewThreads(baseRun({ data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: false } } } }), 'example-org/example-app', 7, {
      resolveIds: ['PRRT_1'],
      replyIds: ['PRRT_1'],
      replyBody: 'Fixed in aaaa1111',
      execute: true,
    }),
  ).toThrow('github');
  expect(ops).toEqual(['read', 'resolve', 'read', 'resolve']);
});
