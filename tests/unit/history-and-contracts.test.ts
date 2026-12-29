/*
檔案用途：驗證歷史 PR 審計純函式、分頁讀取、六語 CLI 邊界與純核心/文件契約；所在層：單元與契約測試。
主要關聯：history.ts、github.ts、cli.ts、index.ts、assets/hero-latch-flow.svg、README.md。
*/
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { main } from '../../src/cli.ts';
import { collectMergedHistory, OperationError, type Runner } from '../../src/github.ts';
import { auditHistory, parseHistoryBundle } from '../../src/history.ts';
import { InputError, type Snapshot } from '../../src/model.ts';
import { parsePolicy, type Policy } from '../../src/policy.ts';
import { BASE, HEAD, policy, snapshot } from '../fixtures.ts';

const ALT_HEAD_1 = 'c'.repeat(40);
const ALT_HEAD_2 = 'd'.repeat(40);
const ALT_HEAD_3 = 'e'.repeat(40);

function mergedSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    ...snapshot(),
    state: 'MERGED',
    mergeable: 'UNKNOWN',
    mergeState: 'UNKNOWN',
    dependents: [],
    ...overrides,
  };
}

function codexSummaryBody(sha: string, at: string, unresolved = false): string {
  const payload = JSON.stringify({
    code_review: {
      status: 'completed',
      commit_sha: sha,
      has_any_findings: unresolved,
      has_unresolved_findings: unresolved,
    },
    security_review: null,
  });
  return [
    '<!-- codex-pull-request-review-summary -->',
    `<!-- codex-review-state:v1 ${payload} -->`,
    '',
    '| Job | Status | Commit |',
    '| --- | --- | --- |',
    `| **Code Review** | ✅ **Completed** <relative-time datetime="${at}">${at}</relative-time> | \`${sha.slice(0, 7)}\` |`,
  ].join('\n');
}

function stripTsComments(source: string): string {
  // 僅用於測試驗證純核心不含非註解的 I/O 呼叫，簡單去除區塊與單行註解（不跨字串）。
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

test('auditHistory classifies clean, stale, unreviewed, changesRequested, unresolvedThreads, baseNotAllowed, check gaps, and unpinnedChecks', () => {
  const pol = policy();
  const report = auditHistory([
    mergedSnapshot({ number: 201 }),
    mergedSnapshot({
      number: 202,
      head: ALT_HEAD_1,
      reviews: [{ login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' }],
    }),
    mergedSnapshot({
      number: 203,
      lastBaseChange: '2026-01-03T00:00:00.000Z',
      reviews: [{ login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' }],
    }),
    mergedSnapshot({
      number: 204,
      baseBranch: 'release/v1',
      reviews: [
        { login: 'author-example', state: 'APPROVED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' },
        { login: 'reviewer-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: '2026-01-02T01:00:00.000Z' },
      ],
      threads: [{ id: 'PRRT_1', resolved: false, path: 'src/a.ts' }],
      checks: [
        { name: 'test', state: 'FAILURE', appId: 15368 },
        { name: 'legacy-status', state: 'SUCCESS', appId: null },
        { name: 'reviewlatch/pr-204', state: 'SUCCESS', appId: null },
      ],
    }),
    mergedSnapshot({
      number: 205,
      checks: [{ name: 'reviewlatch/pr-205', state: 'SUCCESS', appId: null }],
    }),
  ], pol);

  expect(report.mode).toBe('policy');
  expect(report.repository).toBe('example/project');
  expect(report.summary).toEqual({
    totalMerged: 5,
    cleanMerged: 1,
    riskyMerged: 4,
    unreviewedOrStale: 3,
    changesRequested: 1,
    unresolvedThreads: 1,
    checkGaps: 2,
    baseViolations: 1,
    unpinnedCheckPrs: 1,
  });

  expect(report.pullRequests[0]?.clean).toBe(true);
  expect(report.pullRequests[0]?.unpinnedChecks).toBe(false);
  expect(report.pullRequests[1]?.findings).toEqual([{ code: 'staleReview' }]);
  expect(report.pullRequests[2]?.findings).toEqual([{ code: 'staleReview' }]);
  expect(report.pullRequests[3]?.findings).toEqual([
    { code: 'unreviewedHead' },
    { code: 'changesRequested' },
    { code: 'unresolvedThreads', detail: '1' },
    { code: 'baseNotAllowed', detail: 'release/v1' },
    { code: 'checkFailed', detail: 'test' },
  ]);
  expect(report.pullRequests[3]?.unpinnedChecks).toBe(true);
  expect(report.pullRequests[4]?.findings).toEqual([{ code: 'checkMissing', detail: 'test' }]);
  // reviewlatch/ 通知脈絡不可觸發 unpinnedChecks 警告。
  expect(report.pullRequests[4]?.unpinnedChecks).toBe(false);
});

test('auditHistory supports codex policy, minimum: 2 partial coverage, and fails closed on unauthenticated markers in baseline mode', () => {
  const codexPolicy: Policy = {
    ...policy(),
    review: { kind: 'codex', logins: ['bot-example[bot]', 'reviewer-example'], minimum: 2 },
  };
  const validBody = codexSummaryBody(HEAD, '2026-01-02T01:00:00.000Z', false);
  const unresolvedCodex = codexSummaryBody(HEAD, '2026-01-02T01:00:00.000Z', true);
  const staleBody = `**Reviewed commit:** \`${ALT_HEAD_1.slice(0, 10)}\``;
  const approvedHeadBody = `**Reviewed commit:** \`${HEAD}\``;

  const policyReport = auditHistory([
    mergedSnapshot({
      number: 301,
      reviews: [
        { login: 'bot-example[bot]', state: 'COMMENTED', commit: HEAD, body: validBody, at: '2026-01-02T01:00:00.000Z' },
        { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: approvedHeadBody, at: '2026-01-02T02:00:00.000Z' },
      ],
    }),
    mergedSnapshot({
      number: 302,
      reviews: [
        { login: 'bot-example[bot]', state: 'COMMENTED', commit: ALT_HEAD_1, body: staleBody, at: '2026-01-02T01:00:00.000Z' },
        { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: approvedHeadBody, at: '2026-01-02T02:00:00.000Z' },
      ],
    }),
    mergedSnapshot({
      number: 303,
      reviews: [
        { login: 'bot-example[bot]', state: 'COMMENTED', commit: HEAD, body: unresolvedCodex, at: '2026-01-02T01:00:00.000Z' },
        { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: approvedHeadBody, at: '2026-01-02T02:00:00.000Z' },
      ],
    }),
  ], codexPolicy);

  expect(policyReport.pullRequests[0]?.clean).toBe(true);
  expect(policyReport.pullRequests[1]?.findings).toEqual([{ code: 'staleReview' }]);
  expect(policyReport.pullRequests[2]?.findings).toEqual([{ code: 'unreviewedHead' }]);

  // baseline 模式沒有可信 bot 清單，不得把一般 COMMENTED **Reviewed commit:** 算作審查通過。
  const baselineReport = auditHistory([
    mergedSnapshot({
      number: 304,
      reviews: [
        { login: 'stranger-example', state: 'COMMENTED', commit: HEAD, body: `**Reviewed commit:** \`${HEAD}\``, at: '2026-01-02T01:00:00.000Z' },
      ],
      checks: [{ name: 'reviewlatch/pr-304', state: 'SUCCESS', appId: null }],
    }),
  ]);
  expect(baselineReport.mode).toBe('baseline');
  expect(baselineReport.pullRequests[0]?.findings).toEqual([
    { code: 'unreviewedHead' },
    { code: 'checkMissing' },
  ]);
});

test('parseHistoryBundle and auditHistory reject non-MERGED states, duplicate PRs, mixed repos, sparse arrays, and invalid policy values', () => {
  expect(() => parseHistoryBundle({ schemaVersion: 1, snapshots: [snapshot()] })).toThrow(InputError);
  expect(() => parseHistoryBundle({ schemaVersion: 1, snapshots: [mergedSnapshot({ state: 'CLOSED' })] })).toThrow(InputError);
  expect(() => parseHistoryBundle({
    schemaVersion: 1,
    snapshots: [mergedSnapshot({ number: 1 }), mergedSnapshot({ number: 1 })],
  })).toThrow(InputError);
  expect(() => parseHistoryBundle({
    schemaVersion: 1,
    snapshots: [mergedSnapshot({ number: 1 }), mergedSnapshot({ number: 2, repository: 'other/repo' })],
  })).toThrow(InputError);

  const sparse = new Array<Snapshot>(1);
  expect(() => auditHistory(sparse)).toThrow(InputError);
  expect(() => parseHistoryBundle(JSON.parse('{"schemaVersion":1,"snapshots":[],"extra":1}'))).toThrow(InputError);
  expect(() => parseHistoryBundle(Object.assign(Object.create(null), { schemaVersion: 1, snapshots: [], ['__proto__']: {} }))).toThrow(InputError);
  expect(() => auditHistory([mergedSnapshot()], true as unknown as Policy)).toThrow(InputError);
  expect(() => auditHistory([mergedSnapshot()], Object.create(policy()) as Policy)).toThrow(InputError);
});

test('collectMergedHistory handles UPDATED_AT DESC pagination, stops early safely, and skips dependent queries', () => {
  const calls: string[][] = [];
  const snapshotsByPr = new Map<number, Snapshot>([
    [10, mergedSnapshot({ number: 10, head: HEAD })],
    [11, mergedSnapshot({ number: 11, head: ALT_HEAD_1 })],
    [12, mergedSnapshot({ number: 12, head: ALT_HEAD_2 })],
    [13, mergedSnapshot({ number: 13, head: ALT_HEAD_3 })],
    [14, mergedSnapshot({ number: 14, head: HEAD })],
    [15, mergedSnapshot({ number: 15, head: ALT_HEAD_1 })],
  ]);

  const run = (args: string[]) => {
    calls.push(args);
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        const cursor = args.find((a) => a.startsWith('cursor='))?.slice('cursor='.length);
        if (!cursor) {
          // Page 1：含兩筆十月合併但十二月被刪分支而 updatedAt 變新的舊 PR，以及一筆十二月新合併 PR。
          return {
            data: {
              repository: {
                nameWithOwner: 'example/project',
                pullRequests: {
                  nodes: [
                    { id: 'PR_10', number: 10, mergedAt: '2026-10-01T10:00:00Z', updatedAt: '2026-12-26T12:00:00Z' },
                    { id: 'PR_11', number: 11, mergedAt: '2026-10-05T10:00:00Z', updatedAt: '2026-12-26T11:00:00Z' },
                    { id: 'PR_15', number: 15, mergedAt: '2026-12-26T10:00:00Z', updatedAt: '2026-12-26T10:00:05Z' },
                  ],
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-page-2' },
                },
              },
            },
          };
        }
        if (cursor === 'cursor-page-2') {
          // Page 2：含兩筆較新的十二月合併 PR（14、13）與一筆頁尾 updatedAt 早於第 3 大 mergedAt（12-24）的十月舊 PR（12），應在此頁後提前停止。
          return {
            data: {
              repository: {
                nameWithOwner: 'example/project',
                pullRequests: {
                  nodes: [
                    { id: 'PR_14', number: 14, mergedAt: '2026-12-25T10:00:00Z', updatedAt: '2026-12-25T10:00:05Z' },
                    { id: 'PR_13', number: 13, mergedAt: '2026-12-24T10:00:00Z', updatedAt: '2026-12-24T10:00:05Z' },
                    { id: 'PR_12', number: 12, mergedAt: '2026-10-10T10:00:00Z', updatedAt: '2026-10-10T10:00:05Z' },
                  ],
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-page-3' },
                },
              },
            },
          };
        }
        throw new Error('Should have stopped early before fetching page 3');
      }

      const prNumber = Number(args.find((a) => a.startsWith('number='))!.slice('number='.length));
      const s = snapshotsByPr.get(prNumber)!;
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
              number: s.number,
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

    const match = /\/pulls\/(\d+)\/reviews\?/.exec(endpoint);
    if (match) {
      const s = snapshotsByPr.get(Number(match[1]))!;
      return [s.reviews.map((r) => ({ user: { login: r.login }, state: r.state, commit_id: r.commit, body: r.body, submitted_at: r.at }))];
    }
    if (endpoint.includes('/check-runs?')) {
      return [{
        check_runs: [{
          id: 1,
          name: 'test',
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-01-01T00:00:00Z',
          completed_at: '2026-01-01T00:05:00Z',
          app: { id: 15368 },
        }],
      }];
    }
    if (endpoint.includes('/statuses?')) return [[]];
    if (endpoint.includes('/pulls?state=open')) throw new Error('Should skip open dependent PR lookup for merged history');
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const result = collectMergedHistory(run, 'example/project', { limit: 3 });
  expect(result.map((s) => s.number)).toEqual([15, 14, 13]);
  expect(calls.some((c) => c[0]?.includes('cursor=cursor-page-3'))).toBe(false);
  expect(calls.some((c) => c[0]?.includes('/pulls?state=open'))).toBe(false);
});

test('collectMergedHistory uses minimum page updatedAt for early-stop and preserves historical codex summaries as staleReview', () => {
  const calls: string[][] = [];
  const oldSummaryBody = codexSummaryBody(ALT_HEAD_1, '2026-10-05T10:00:00.000Z', false);
  const run = (args: string[]) => {
    calls.push(args);
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        const cursor = args.find((a) => a.startsWith('cursor='))?.slice('cursor='.length);
        if (!cursor) {
          // 刻意把 page 最後一筆 updatedAt 設得很早（10 月），但前筆為 12-26；因使用整頁最小值仍應確保不會在誤排序下提早停在舊資料前（本頁含 12-26 時不應停於錯誤最大值）。
          return {
            data: {
              repository: {
                nameWithOwner: 'example/project',
                pullRequests: {
                  nodes: [
                    { id: 'PR_21', number: 21, mergedAt: '2026-12-26T10:00:00Z', updatedAt: '2026-12-26T10:00:05Z' },
                    { id: 'PR_20', number: 20, mergedAt: '2026-12-25T10:00:00Z', updatedAt: '2026-12-25T10:00:05Z' },
                  ],
                  pageInfo: { hasNextPage: true, endCursor: 'page-2' },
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
                  { id: 'PR_19', number: 19, mergedAt: '2026-12-25T12:00:00Z', updatedAt: '2026-12-25T12:00:05Z' },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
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
      const prNumber = Number(args.find((a) => a.startsWith('number='))!.slice('number='.length));
      return {
        data: {
          repository: {
            nameWithOwner: 'example/project',
            pullRequest: {
              number: prNumber,
              author: { login: 'author-example' },
              state: 'MERGED',
              isDraft: false,
              isCrossRepository: false,
              headRefOid: HEAD,
              headRefName: 'feature/codex-stale',
              baseRefOid: BASE,
              baseRefName: 'main',
              mergeable: 'UNKNOWN',
              mergeStateStatus: 'UNKNOWN',
            },
          },
        },
      };
    }
    if (endpoint.includes('/reviews?')) return [[]];
    if (endpoint.includes('/comments?')) {
      return [[{
        user: { login: 'bot-example[bot]' },
        body: oldSummaryBody,
        created_at: '2026-10-05T10:00:00Z',
        updated_at: '2026-10-05T10:00:00Z',
      }]];
    }
    if (endpoint.includes('/check-runs?')) {
      return [{
        check_runs: [{
          id: 1,
          name: 'test',
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-10-05T09:50:00Z',
          completed_at: '2026-10-05T09:55:00Z',
          app: { id: 15368 },
        }],
      }];
    }
    if (endpoint.includes('/statuses?')) return [[]];
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const codexPol: Policy = { ...policy(), review: { kind: 'codex', logins: ['bot-example[bot]'], minimum: 1 } };
  const snaps = collectMergedHistory(run, 'example/project', { limit: 2, policy: codexPol });
  expect(snaps.map((s) => s.number)).toEqual([21, 19]);
  const report = auditHistory(snaps, codexPol);
  expect(report.pullRequests[0]?.findings).toEqual([{ code: 'staleReview' }]);
});

test('collectMergedHistory evaluates checks, statuses, reviews, and threads as of mergedAt so post-merge reruns cannot hide gaps', () => {
  const mergedAt = '2026-12-20T12:00:00Z';
  const run = (args: string[]) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequests: {
                nodes: [{ id: 'PR_50', number: 50, mergedAt, updatedAt: '2026-12-26T12:00:00Z' }],
                pageInfo: { hasNextPage: false, endCursor: null },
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
                reviewThreads: {
                  nodes: [
                    { id: 'T_PRE', isResolved: true, path: 'src/a.ts', comments: { nodes: [{ createdAt: '2026-12-20T10:00:00Z' }] } },
                    { id: 'T_POST', isResolved: false, path: 'src/b.ts', comments: { nodes: [{ createdAt: '2026-12-21T10:00:00Z' }] } },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      if (query.includes('timelineItems(')) {
        return { data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
      }
      return {
        data: {
          repository: {
            nameWithOwner: 'example/project',
            pullRequest: {
              number: 50,
              author: { login: 'author-example' },
              state: 'MERGED',
              isDraft: false,
              isCrossRepository: false,
              headRefOid: HEAD,
              headRefName: 'feature/post-merge-rerun',
              baseRefOid: BASE,
              baseRefName: 'main',
              mergeable: 'UNKNOWN',
              mergeStateStatus: 'UNKNOWN',
            },
          },
        },
      };
    }
    if (endpoint.includes('/reviews?')) {
      return [[
        { user: { login: 'reviewer-example' }, state: 'APPROVED', commit_id: HEAD, body: '', submitted_at: '2026-12-21T00:00:00Z' },
      ]];
    }
    if (endpoint.includes('/check-runs?')) {
      expect(endpoint).toContain('filter=all');
      return [{
        check_runs: [
          {
            id: 10,
            name: 'test',
            status: 'completed',
            conclusion: 'failure',
            started_at: '2026-12-20T11:00:00Z',
            completed_at: '2026-12-20T11:10:00Z',
            app: { id: 15368 },
          },
          {
            id: 11,
            name: 'test',
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-21T09:00:00Z',
            completed_at: '2026-12-21T09:05:00Z',
            app: { id: 15368 },
          },
          {
            id: 12,
            name: 'lint',
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-20T11:55:00Z',
            completed_at: '2026-12-20T12:05:00Z',
            app: { id: 15368 },
          },
        ],
      }];
    }
    if (endpoint.includes('/statuses?')) {
      return [[
        { context: 'legacy/ci', state: 'success', created_at: '2026-12-21T09:00:00Z', id: 2 },
        { context: 'legacy/ci', state: 'failure', created_at: '2026-12-20T11:00:00Z', id: 1 },
      ]];
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const [snap] = collectMergedHistory(run, 'example/project', { limit: 1 });
  expect(snap!.reviews).toEqual([]);
  expect(snap!.threads.map((t) => t.id)).toEqual(['T_PRE']);
  expect(snap!.checks).toEqual([
    { name: 'test', state: 'FAILURE', appId: 15368 },
    { name: 'lint', state: 'PENDING', appId: 15368 },
    { name: 'legacy/ci', state: 'FAILURE', appId: null },
  ]);
  const report = auditHistory([snap!]);
  expect(report.pullRequests[0]?.findings.map((f) => f.code)).toEqual([
    'unreviewedHead',
    'checkFailed',
    'checkFailed',
    'checkFailed',
  ]);
});

test('collectMergedHistory fails closed on post-merge edited bot comments and untimestamped queued check reruns', () => {
  const mergedAt = '2026-12-20T12:00:00Z';
  const codexPolicy: Policy = {
    ...policy(),
    review: { kind: 'codex', logins: ['bot-example[bot]'], minimum: 1 },
  };
  const validBody = codexSummaryBody(HEAD, '2026-12-20T11:30:00Z', false);

  const makeRunner = (options: {
    issueComments: unknown[];
    checkRuns: unknown[];
  }) => (args: string[]) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequests: {
                nodes: [{ id: 'PR_51', number: 51, mergedAt, updatedAt: '2026-12-26T12:00:00Z' }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      if (query.includes('reviewThreads(') || query.includes('timelineItems(')) {
        const key = query.includes('reviewThreads(') ? 'reviewThreads' : 'timelineItems';
        return { data: { repository: { pullRequest: { [key]: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
      }
      return {
        data: {
          repository: {
            nameWithOwner: 'example/project',
            pullRequest: {
              number: 51,
              author: { login: 'author-example' },
              state: 'MERGED',
              isDraft: false,
              isCrossRepository: false,
              headRefOid: HEAD,
              headRefName: 'feature/edit-check',
              baseRefOid: BASE,
              baseRefName: 'main',
              mergeable: 'UNKNOWN',
              mergeStateStatus: 'UNKNOWN',
            },
          },
        },
      };
    }
    if (endpoint.includes('/reviews?') || endpoint.includes('/statuses?')) return [[]];
    if (endpoint.includes('/issues/51/comments?')) return [options.issueComments];
    if (endpoint.includes('/check-runs?')) return [{ check_runs: options.checkRuns }];
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  // 1) Codex 摘要建立於 mergedAt 前但於 mergedAt 後被編輯，必須寫入失效紀錄並 fail closed，不能沿用歷史清潔狀態。
  const postEditedCodexRunner = makeRunner({
    issueComments: [
      {
        user: { login: 'bot-example[bot]' },
        body: validBody,
        created_at: '2026-12-20T11:30:00Z',
        updated_at: '2026-12-21T01:00:00Z',
      },
    ],
    checkRuns: [
      { id: 1, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:10:00Z', app: { id: 15368 } },
    ],
  });
  const [editedCodexSnap] = collectMergedHistory(postEditedCodexRunner, 'example/project', { limit: 1, policy: codexPolicy });
  expect(auditHistory([editedCodexSnap!], codexPolicy).pullRequests[0]?.findings.map((f) => f.code)).toContain('unreviewedHead');

  // 2) 非 Codex 的 **Reviewed commit:** 留言若於 mergedAt 後才編輯，同樣不可當作合併前審查證據。
  const postEditedMarkerRunner = makeRunner({
    issueComments: [
      {
        user: { login: 'bot-example[bot]' },
        body: `**Reviewed commit:** \`${HEAD}\``,
        created_at: '2026-12-20T11:30:00Z',
        updated_at: '2026-12-21T01:00:00Z',
      },
    ],
    checkRuns: [
      { id: 1, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:10:00Z', app: { id: 15368 } },
    ],
  });
  const [editedMarkerSnap] = collectMergedHistory(postEditedMarkerRunner, 'example/project', { limit: 1, policy: codexPolicy });
  expect(editedMarkerSnap!.reviews).toEqual([]);
  expect(auditHistory([editedMarkerSnap!], codexPolicy).pullRequests[0]?.findings).toEqual([{ code: 'unreviewedHead' }]);

  // 3) 若僅在 mergedAt 前更新（updated_at <= mergedAt），應正常通過審查與檢查。
  const preMergedEditRunner = makeRunner({
    issueComments: [
      {
        user: { login: 'bot-example[bot]' },
        body: validBody,
        created_at: '2026-12-20T11:25:00Z',
        updated_at: '2026-12-20T11:35:00Z',
      },
    ],
    checkRuns: [
      { id: 1, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:10:00Z', app: { id: 15368 } },
    ],
  });
  const [preMergedSnap] = collectMergedHistory(preMergedEditRunner, 'example/project', { limit: 1, policy: codexPolicy });
  expect(auditHistory([preMergedSnap!], codexPolicy).pullRequests[0]?.clean).toBe(true);

  // 3b) Gemini 歷史審計：若信任 bot 失敗留言於 mergedAt 前建立（早於乾淨審查）但於 mergedAt 後再度編輯，
  // 不可回溯至 created_at 讓乾淨審查勝出，必須 fail closed 判為 unreviewedHead；
  // 且歷史上先通過的 Gemini 乾淨審查若後續推新 commit 或 retarget，必須歸類為 staleReview 而非 unreviewedHead。
  const geminiPolicy: Policy = {
    ...policy(),
    review: { kind: 'gemini', logins: ['gemini-code-assist[bot]'], minimum: 1 },
  };
  const baseGeminiRun = makeRunner({
    issueComments: [
      {
        user: { login: 'gemini-code-assist[bot]' },
        body: 'You have reached your daily quota limit.',
        created_at: '2026-12-20T09:00:00Z',
        updated_at: '2026-12-21T01:00:00Z',
      },
    ],
    checkRuns: [
      { id: 1, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:10:00Z', app: { id: 15368 } },
    ],
  });
  const geminiPostEditRun: Runner = (args) => {
    const endpoint = args[0]!;
    if (endpoint.includes('/reviews?')) {
      return [[{
        id: 11,
        user: { login: 'gemini-code-assist[bot]' },
        state: 'COMMENTED',
        commit_id: HEAD,
        body: '## Code Review\n\nNo issues found.',
        submitted_at: '2026-12-20T10:00:00Z',
      }]];
    }
    if (endpoint.includes('/pulls/51/comments?')) return [[]];
    return baseGeminiRun(args);
  };
  const [geminiPostEditedSnap] = collectMergedHistory(geminiPostEditRun, 'example/project', { limit: 1, policy: geminiPolicy });
  expect(auditHistory([geminiPostEditedSnap!], geminiPolicy).pullRequests[0]?.findings).toEqual([{ code: 'unreviewedHead' }]);

  const geminiStaleReport = auditHistory([
    mergedSnapshot({
      number: 501,
      head: ALT_HEAD_1,
      reviews: [{
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: '## Code Review\n\nNo issues found.',
        at: '2026-01-02T00:00:00.000Z',
        inlineCommentCount: 0,
      }],
    }),
    mergedSnapshot({
      number: 502,
      lastBaseChange: '2026-01-03T00:00:00.000Z',
      reviews: [{
        login: 'gemini-code-assist[bot]',
        state: 'COMMENTED',
        commit: HEAD,
        body: '## Code Review\n\nNo issues found.',
        at: '2026-01-02T00:00:00.000Z',
        inlineCommentCount: 0,
      }],
    }),
  ], geminiPolicy);
  expect(geminiStaleReport.pullRequests[0]?.findings).toEqual([{ code: 'staleReview' }]);
  expect(geminiStaleReport.pullRequests[1]?.findings).toEqual([{ code: 'staleReview' }]);

  // 4) 同名檢查同時出現舊 SUCCESS 與缺 started_at 的 queued 重跑（無論 API 回傳順序為何）皆必須保留 UNKNOWN 並擋下。
  const successRun = { id: 1, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:10:00Z', app: { id: 15368 }, check_suite: { id: 901 } };
  const queuedRun = { id: 2, name: 'test', status: 'queued', conclusion: null, started_at: null, completed_at: null, app: { id: 15368 }, check_suite: { id: 901 } };
  for (const checkRuns of [[successRun, queuedRun], [queuedRun, successRun]]) {
    const [ambiguousSnap] = collectMergedHistory(
      makeRunner({
        issueComments: [{ user: { login: 'bot-example[bot]' }, body: validBody, created_at: '2026-12-20T11:25:00Z', updated_at: '2026-12-20T11:35:00Z' }],
        checkRuns,
      }),
      'example/project',
      { limit: 1, policy: codexPolicy },
    );
    expect(ambiguousSnap!.checks).toEqual([{ name: 'test', state: 'UNKNOWN', appId: 15368 }]);
    expect(auditHistory([ambiguousSnap!], codexPolicy).pullRequests[0]?.findings).toEqual([{ code: 'checkFailed', detail: 'test' }]);
  }

  // 5) 同時刻/同 id（或皆缺 id）的 FAILURE 與 SUCCESS 衝突，以及不同 check_suite 的同名檢查，不得被後者 SUCCESS 洗白。
  const failTie = { name: 'test', status: 'completed', conclusion: 'failure', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:05:00Z', app: { id: 15368 }, check_suite: { id: 901 } };
  const passTie = { name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:05:00Z', app: { id: 15368 }, check_suite: { id: 901 } };
  const [tieSnap] = collectMergedHistory(
    makeRunner({
      issueComments: [{ user: { login: 'bot-example[bot]' }, body: validBody, created_at: '2026-12-20T11:25:00Z', updated_at: '2026-12-20T11:35:00Z' }],
      checkRuns: [failTie, passTie],
    }),
    'example/project',
    { limit: 1, policy: codexPolicy },
  );
  expect(tieSnap!.checks).toEqual([{ name: 'test', state: 'UNKNOWN', appId: 15368 }]);

  const suiteFail = { id: 10, name: 'test', status: 'completed', conclusion: 'failure', started_at: '2026-12-20T11:00:00Z', completed_at: '2026-12-20T11:05:00Z', app: { id: 15368 }, check_suite: { id: 901 } };
  const suitePass = { id: 11, name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-12-20T11:10:00Z', completed_at: '2026-12-20T11:15:00Z', app: { id: 15368 }, check_suite: { id: 902 } };
  const [suiteSnap] = collectMergedHistory(
    makeRunner({
      issueComments: [{ user: { login: 'bot-example[bot]' }, body: validBody, created_at: '2026-12-20T11:25:00Z', updated_at: '2026-12-20T11:35:00Z' }],
      checkRuns: [suiteFail, suitePass],
    }),
    'example/project',
    { limit: 1, policy: codexPolicy },
  );
  expect(suiteSnap!.checks).toEqual([
    { name: 'test', state: 'FAILURE', appId: 15368 },
    { name: 'test', state: 'SUCCESS', appId: 15368 },
  ]);
  expect(auditHistory([suiteSnap!], codexPolicy).pullRequests[0]?.findings).toEqual([{ code: 'checkFailed', detail: 'test' }]);
});

test('collectMergedHistory fails closed on repo mismatch, duplicate PRs, bad dates, non-MERGED state, and invalid limits', () => {
  expect(() => collectMergedHistory(() => ({}), 'example/project', { limit: 0 })).toThrow(InputError);
  expect(() => collectMergedHistory(() => ({}), 'example/project', { limit: 51 })).toThrow(InputError);
  expect(() => collectMergedHistory(() => ({}), 'example/project', { limit: Number.NaN })).toThrow(InputError);

  expect(() => collectMergedHistory(() => ({
    data: { repository: { nameWithOwner: 'other/repo', pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } },
  }), 'example/project')).toThrow();

  expect(() => collectMergedHistory(() => ({
    data: {
      repository: {
        nameWithOwner: 'example/project',
        pullRequests: {
          nodes: [
            { id: 'PR_1', number: 1, mergedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
            { id: 'PR_2', number: 1, mergedAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  }), 'example/project')).toThrow();

  expect(() => collectMergedHistory(() => ({
    data: {
      repository: {
        nameWithOwner: 'example/project',
        pullRequests: {
          nodes: [{ id: 'PR_1', number: 1, mergedAt: 'not-a-date', updatedAt: '2026-01-01T00:00:00Z' }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  }), 'example/project')).toThrow();

  // 清單回傳 MERGED，但後續重讀單一 PR 卻顯示為 OPEN 時必須 fail closed。
  expect(() => collectMergedHistory((args) => {
    const endpoint = args[0]!;
    if (endpoint === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!;
      if (query.includes('pullRequests(states:[MERGED]')) {
        return {
          data: {
            repository: {
              nameWithOwner: 'example/project',
              pullRequests: {
                nodes: [{ id: 'PR_1', number: 1, mergedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }],
                pageInfo: { hasNextPage: false, endCursor: null },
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
            nameWithOwner: 'example/project',
            pullRequest: {
              number: 1,
              author: { login: 'author-example' },
              state: 'OPEN',
              isDraft: false,
              isCrossRepository: false,
              headRefOid: HEAD,
              headRefName: 'feature/open',
              baseRefOid: BASE,
              baseRefName: 'main',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
            },
          },
        },
      };
    }
    if (endpoint.includes('/reviews?') || endpoint.includes('/statuses?')) return [[]];
    if (endpoint.includes('/check-runs?')) return [{ check_runs: [] }];
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  }, 'example/project')).toThrow(OperationError);
});

test('CLI audit-history runs offline in baseline and policy modes in English', () => {
  const baseOut: string[] = [];
  expect(main(['audit-history', '--snapshots', 'examples/history.json'], () => { throw new Error('network'); }, (l) => baseOut.push(l))).toBe(1);
  expect(baseOut.join('\n')).toContain('baseline audit');
  expect(baseOut.join('\n')).not.toContain('undefined');
  expect(baseOut.join('\n')).toContain('#103');
  expect(baseOut.join('\n')).toContain('#102');
  expect(baseOut.join('\n')).toContain('#101');

  const jsonOut: string[] = [];
  expect(main(['audit-history', '--snapshots', 'examples/history.json', '--config', 'examples/reviewlatch.json', '--json'], () => { throw new Error('network'); }, (l) => jsonOut.push(l))).toBe(1);
  const parsed = JSON.parse(jsonOut[0]!);
  expect(parsed.schemaVersion).toBe(1);
  expect(parsed.mode).toBe('policy');
  expect(parsed.summary.cleanMerged).toBe(1);
  expect(parsed.summary.riskyMerged).toBe(3);
  expect(parsed.summary.unpinnedCheckPrs).toBe(1);
});

test('CLI audit-history returns 0 when all merged PRs are clean and rejects invalid flag combinations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-history-'));
  try {
    const cleanFile = join(dir, 'clean.json');
    const linkFile = join(dir, 'link.json');
    writeFileSync(cleanFile, JSON.stringify({ schemaVersion: 1, snapshots: [mergedSnapshot({ number: 500 })] }));
    symlinkSync(cleanFile, linkFile);

    const out: string[] = [];
    expect(main(['audit-history', '--snapshots', cleanFile, '--config', 'examples/reviewlatch.json', '--json'], () => { throw new Error('network'); }, (l) => out.push(l))).toBe(0);
    expect(JSON.parse(out[0]!).summary.riskyMerged).toBe(0);

    const emptyFile = join(dir, 'empty.json');
    writeFileSync(emptyFile, JSON.stringify({ schemaVersion: 1, snapshots: [] }));
    const emptyOut: string[] = [];
    expect(main(['audit-history', '--snapshots', emptyFile], () => { throw new Error('network'); }, (l) => emptyOut.push(l))).toBe(0);
    expect(emptyOut[0]).toBe('(baseline audit)');
    expect(emptyOut[2]).toContain('No merged pull requests found to audit.');

    const badInvocations = [
      ['audit-history', '--snapshots', cleanFile, '--repo', 'example/project'],
      ['audit-history', '--snapshots', cleanFile, '--limit', '5'],
      ['audit-history'],
      ['audit-history', '--repo', 'example/project', '--limit', '0'],
      ['audit-history', '--repo', 'example/project', '--limit', '51'],
      ['audit-history', '--repo', 'example/project', '--limit', 'abc'],
      ['audit-history', '--repo', 'example/project', '--locale', 'zh'],
      ['audit-history', '--snapshots', cleanFile, '--format', 'sarif'],
      ['audit-history', '--repo', 'example/project', '--execute'],
      ['audit-history', '--repo', 'example/project', '--publish'],
      ['audit-history', '--repo', 'example/project', '--release'],
      ['audit-history', '--repo', 'example/project', '--expect-head', HEAD],
      ['audit-history', '7', '--repo', 'example/project'],
      ['status', '7', '--repo', 'example/project', '--config', 'examples/reviewlatch.json', '--limit', '5'],
      ['check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json', '--snapshots', cleanFile],
      ['audit-history', '--snapshots', linkFile],
    ];
    for (const argv of badInvocations) {
      expect(main(argv, () => { throw new Error('network'); }, () => {})).toBe(2);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('architectural contract: pure core modules reachable from src/index.ts perform zero I/O', () => {
  const pureFiles = ['index.ts', 'model.ts', 'policy.ts', 'checks.ts', 'readiness.ts', 'gate.ts', 'history.ts'];
  const allowedTargets = new Set(pureFiles.map((f) => `./${f}`));

  for (const file of pureFiles) {
    const raw = readFileSync(join('src', file), 'utf8');
    const codeOnly = stripTsComments(raw);
    const imports = [...codeOnly.matchAll(/(?:import|export)\s+(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
    for (const target of imports) {
      expect(allowedTargets.has(target)).toBe(true);
    }
    expect(codeOnly).not.toMatch(/\bBun\./);
    expect(codeOnly).not.toMatch(/\bprocess\./);
    expect(codeOnly).not.toMatch(/\bfetch\s*\(/);
    expect(codeOnly).not.toMatch(/\bspawnSync\b/);
  }
});

test('architectural contract: src/ is strictly read-only (no GitHub mutations or file writes)', () => {
  const srcFiles = readdirSync('src').filter((f) => f.endsWith('.ts'));
  for (const file of srcFiles) {
    const codeOnly = stripTsComments(readFileSync(join('src', file), 'utf8'));
    expect(codeOnly).not.toContain('--method');
    expect(codeOnly).not.toMatch(/['"](?:PUT|POST|PATCH|DELETE)['"]/);
    expect(codeOnly).not.toMatch(/\bmutation\s*\(/);
    expect(codeOnly).not.toMatch(/\b(?:writeFileSync|appendFileSync|openSync|unlinkSync|rmSync|mkdirSync|mkdtempSync)\b/);
  }
});

test('repository contract: navigation headers and self-contained hero SVG are valid', () => {
  const checkedPaths = [
    ...readdirSync('src').filter((f) => f.endsWith('.ts')).map((f) => join('src', f)),
    ...readdirSync('docs').filter((f) => f.endsWith('.md')).map((f) => join('docs', f)),
    'README.md',
    'README.zh-TW.md',
    'CONTRIBUTING.md',
    'TECHNICAL.md',
    'AGENTS.md',
    'assets/hero-latch-flow.svg',
  ];

  for (const path of checkedPaths) {
    const firstFiveLines = readFileSync(path, 'utf8').split('\n').slice(0, 5).join('\n');
    expect(firstFiveLines).toContain('檔案用途：');
  }

  const svg = readFileSync('assets/hero-latch-flow.svg', 'utf8');
  expect(svg).toContain('<svg ');
  expect(svg.trim().endsWith('</svg>')).toBe(true);
  // 僅允許標準 W3C SVG 命名空間，不允許任何外部 http(s) 圖片或字型資源。
  expect(svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')).not.toMatch(/https?:\/\//i);
  expect(statSync('assets/audit-history-demo.gif').size).toBeGreaterThan(1024);
  expect(statSync('assets/social-preview.png').size).toBeGreaterThan(1024);
});

test('executable documentation contract: README offline commands run and match documented exit codes', () => {
  const readme = readFileSync('README.md', 'utf8');
  expect(readme).toContain('assets/hero-latch-flow.svg');
  expect(readme).toContain('assets/audit-history-demo.gif');
  expect(readme).toContain('CONTRIBUTING.md');
  expect(readme).toContain('bun run demo');
  expect(readme).toContain('bun run demo:audit');
  expect(readme).toContain('bun src/cli.ts check --config examples/reviewlatch.json --snapshot examples/stale.json');

  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  const toArgv = (cmd: string) => cmd.replace(/^bun\s+(?:--no-env-file\s+)?src\/cli\.ts\s+/, '').trim().split(/\s+/);

  expect(main(toArgv(pkg.scripts.demo!), () => { throw new Error('network'); }, () => {})).toBe(0);
  expect(main(['check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/stale.json'], () => { throw new Error('network'); }, () => {})).toBe(1);
  expect(main(toArgv(pkg.scripts['demo:audit']!), () => { throw new Error('network'); }, () => {})).toBe(1);
});

test('action.yml contract: strictly read-only English-only validation', () => {
  const yaml = readFileSync('action.yml', 'utf8');
  expect(yaml).not.toContain('REVIEWLATCH_LOCALE');
  expect(yaml).not.toContain('REVIEWLATCH_PUBLISH');
  expect(yaml).not.toContain('--locale');
  expect(yaml).not.toContain('--publish');

  const runIdx = yaml.indexOf('run: |');
  expect(runIdx).toBeGreaterThan(0);
  // 移除 bun 執行行，僅離線驗證 shell 的輸入驗證與純英文錯誤文案。
  const script = yaml
    .slice(runIdx + 'run: |'.length)
    .split('\n')
    .map((line) => line.replace(/^ {8}/, ''))
    .filter((line) => !line.includes('bun --no-env-file'))
    .join('\n');

  const runAction = (env: Record<string, string>) =>
    spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } });

  for (const [env, expected] of [
    [{ REVIEWLATCH_PR: 'abc', REVIEWLATCH_REPOSITORY: 'example/project', REVIEWLATCH_CONFIG: 'examples/reviewlatch.json' }, 'Invalid input: pull-request'],
    [{ REVIEWLATCH_PR: '1', REVIEWLATCH_REPOSITORY: '--json', REVIEWLATCH_CONFIG: 'examples/reviewlatch.json' }, 'Invalid input: repository'],
    [{ REVIEWLATCH_PR: '1', REVIEWLATCH_REPOSITORY: 'example/project', REVIEWLATCH_CONFIG: '' }, 'Invalid input: config'],
  ] as const) {
    const res = runAction(env);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain(expected);
  }
});

test('auditHistory supports solo policy (review.minimum: 0) while still flagging unresolved threads and CHANGES_REQUESTED', () => {
  const soloPolicy = parsePolicy({
    schemaVersion: 1,
    baseBranches: ['main'],
    releaseBranches: [],
    requiredChecks: [{ name: 'test', appId: 15368 }],
    review: { kind: 'approval', logins: [], minimum: 0 },
    mergeMethod: 'squash',
  });
  const baseMerged = (num: number, overrides: Partial<Snapshot> = {}): Snapshot => ({
    schemaVersion: 1,
    repository: 'example/project',
    number: num,
    author: 'author-example',
    state: 'MERGED',
    draft: false,
    head: HEAD,
    headBranch: `feat/${num}`,
    base: BASE,
    baseBranch: 'main',
    mergeable: 'UNKNOWN',
    mergeState: 'UNKNOWN',
    lastBaseChange: null,
    checks: [{ name: 'test', state: 'SUCCESS', appId: 15368 }],
    reviews: [],
    threads: [],
    dependents: [],
    ...overrides,
  });

  const report = auditHistory([
    baseMerged(201),
    baseMerged(202, { threads: [{ id: 't1', resolved: false, path: 'src/a.ts' }] }),
    baseMerged(203, {
      reviews: [{ login: 'other-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' }],
    }),
  ], soloPolicy);

  expect(report.mode).toBe('policy');
  expect(report.summary.cleanMerged).toBe(1);
  expect(report.summary.riskyMerged).toBe(2);
  expect(report.summary.unreviewedOrStale).toBe(0);
  expect(report.pullRequests.find((p) => p.number === 201)?.clean).toBe(true);
  expect(report.pullRequests.find((p) => p.number === 202)?.findings.map((f) => f.code)).toContain('unresolvedThreads');
  expect(report.pullRequests.find((p) => p.number === 203)?.findings.map((f) => f.code)).toContain('changesRequested');
});
