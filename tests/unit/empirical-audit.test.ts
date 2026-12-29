/*
檔案用途：以合成資料離線驗證 150 倉庫批次審計 runner 與匿名聚合/圖表匯出邏輯；所在層：單元測試。
主要關聯：scripts/empirical-audit-runner.mjs、scripts/empirical-audit-analyze.mjs。
*/
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import {
  buildAuditArgv,
  classifyFailure,
  computeRateLimitWaitMs,
  parseManifest,
  parseRateLimitHeaders,
  repoCacheKey,
  runBatchAudit,
} from '../../scripts/empirical-audit-runner.mjs';
import {
  analyzeCheckpoints,
  assertNoIdentityLeak,
  bucketCheckName,
  renderInteractiveChartHtml,
} from '../../scripts/empirical-audit-analyze.mjs';

function syntheticReport(repo, overrides = []) {
  return {
    schemaVersion: 1,
    repository: repo,
    mode: 'baseline',
    summary: {
      totalMerged: 2,
      cleanMerged: 0,
      riskyMerged: 2,
      unreviewedOrStale: 1,
      changesRequested: 0,
      unresolvedThreads: 1,
      checkGaps: 1,
      baseViolations: 0,
      unpinnedCheckPrs: 1,
    },
    pullRequests: overrides.length ? overrides : [
      {
        number: 101,
        head: 'a'.repeat(40),
        baseBranch: 'main',
        author: 'alice-synth',
        clean: true,
        reviewers: ['bob-synth'],
        unresolvedThreads: 0,
        unpinnedChecks: false,
        findings: [],
      },
      {
        number: 102,
        head: 'b'.repeat(40),
        baseBranch: 'main',
        author: 'carol-synth',
        clean: false,
        reviewers: [],
        unresolvedThreads: 6,
        unpinnedChecks: true,
        findings: [
          { code: 'staleReview' },
          { code: 'unresolvedThreads', detail: '6' },
          { code: 'checkFailed', detail: 'unit-test-matrix' },
        ],
      },
    ],
  };
}

test('runner validates manifest, enforces read-only argv, classifies errors, and computes quota waits', () => {
  const entries = parseManifest([
    { repo: 'acme-one/alpha', cohort: 'ai-tooling' },
    { repo: 'acme-two/beta', cohort: 'python' },
  ]);
  expect(entries).toEqual([
    { repo: 'acme-one/alpha', cohort: 'ai-tooling', anonId: 'repo-001' },
    { repo: 'acme-two/beta', cohort: 'python', anonId: 'repo-002' },
  ]);
  expect(() => parseManifest([{ repo: '-bad/repo', cohort: 'python' }])).toThrow();
  expect(() => parseManifest([
    { repo: 'acme/dup', cohort: 'python' },
    { repo: 'ACME/DUP', cohort: 'python' },
  ])).toThrow();

  const argv = buildAuditArgv('/tmp/dist/cli.mjs', 'acme-one/alpha', 20);
  expect(argv).toEqual(['/tmp/dist/cli.mjs', 'audit-history', '--repo', 'acme-one/alpha', '--limit', '20', '--json']);
  expect(argv).not.toContain('--execute');
  expect(argv).not.toContain('--publish');

  expect(classifyFailure('API rate limit exceeded', 2)).toBe('rate_limit');
  expect(classifyFailure('HTTP 503 Service Unavailable', 2)).toBe('transient');
  expect(classifyFailure('invalid: review.commit', 2)).toBe('invalid_review_commit');
  expect(classifyFailure('', 2, JSON.stringify({ schemaVersion: 1, error: 'invalid', field: 'review.commit' }))).toBe('invalid_review_commit');
  expect(classifyFailure('', 2, JSON.stringify({ schemaVersion: 1, error: 'github' }))).toBe('github_operation_error');
  expect(classifyFailure('Could not resolve to a repository', 2)).toBe('not_found');

  const nowMs = 1_700_000_000_000;
  expect(computeRateLimitWaitMs(
    { core: { remaining: 1000, reset: 1_700_000_100 }, graphql: { remaining: 1000, reset: 1_700_000_100 } },
    { minCoreRemaining: 200, minGraphqlRemaining: 300 },
    nowMs,
  )).toBe(0);
  expect(computeRateLimitWaitMs(
    { core: { remaining: 50, reset: 1_700_000_120 }, graphql: { remaining: 1000, reset: 1_700_000_060 } },
    { minCoreRemaining: 200, minGraphqlRemaining: 300 },
    nowMs,
  )).toBe(135_000);

  expect(parseRateLimitHeaders([
    'HTTP/2.0 200 OK',
    'X-Ratelimit-Limit: 5000',
    'X-Ratelimit-Remaining: 0',
    'X-Ratelimit-Reset: 1798478601',
    'X-Ratelimit-Used: 5000',
    '',
    '{"errors":[{"type":"RATE_LIMIT"}]}',
  ].join('\r\n'))).toEqual({
    limit: 5000,
    used: 5000,
    remaining: 0,
    reset: 1798478601,
  });
});

test('runner caches checkpoints atomically, resumes cleanly, retries transient failures, and respects stopOnRateLimit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-emp-runner-'));
  try {
    const entries = parseManifest([
      { repo: 'synth-org/one', cohort: 'ai-tooling' },
      { repo: 'synth-org/two', cohort: 'python' },
      { repo: 'synth-org/three', cohort: 'devops-cloud' },
    ]);
    const calls = [];
    let transientSeen = false;
    const sleeps = [];

    const first = await runBatchAudit({
      entries,
      cacheDir: dir,
      limit: 20,
      concurrency: 1,
      maxRetries: 2,
      baseBackoffMs: 10,
      checkRateLimit: async () => ({
        core: { remaining: 4000, reset: 1_700_000_500 },
        graphql: { remaining: 4000, reset: 1_700_000_500 },
      }),
      sleep: async (ms) => { sleeps.push(ms); },
      execAudit: async (repo) => {
        calls.push(repo);
        if (repo === 'synth-org/two' && !transientSeen) {
          transientSeen = true;
          return { exitCode: 2, stdout: '', stderr: 'HTTP 502 Bad Gateway' };
        }
        if (repo === 'synth-org/three') {
          return { exitCode: 2, stdout: '', stderr: 'invalid: review.commit' };
        }
        return { exitCode: 1, stdout: JSON.stringify(syntheticReport(repo)), stderr: '' };
      },
      log: () => {},
    });

    expect(first.okCount).toBe(2);
    expect(first.errorCount).toBe(1);
    expect(sleeps).toEqual([10]);
    // synth-org/two 重試一次，總呼叫次數為 4。
    expect(calls).toEqual(['synth-org/one', 'synth-org/two', 'synth-org/two', 'synth-org/three']);

    const cachedThree = JSON.parse(readFileSync(join(dir, 'repos', `${repoCacheKey('synth-org/three')}.json`), 'utf8'));
    expect(cachedThree.status).toBe('error');
    expect(cachedThree.errorKind).toBe('invalid_review_commit');

    const resumeCalls = [];
    const resumed = await runBatchAudit({
      entries,
      cacheDir: dir,
      limit: 20,
      concurrency: 1,
      execAudit: async (repo) => {
        resumeCalls.push(repo);
        return { exitCode: 0, stdout: JSON.stringify(syntheticReport(repo)), stderr: '' };
      },
      checkRateLimit: async () => ({ core: { remaining: 4000, reset: 1 }, graphql: { remaining: 4000, reset: 1 } }),
      log: () => {},
    });
    expect(resumeCalls).toEqual([]);
    expect(resumed.cached).toBe(3);

    const stopDir = mkdtempSync(join(tmpdir(), 'rl-emp-stop-'));
    try {
      const stopped = await runBatchAudit({
        entries,
        cacheDir: stopDir,
        limit: 20,
        concurrency: 1,
        stopOnRateLimit: true,
        minCoreRemaining: 200,
        minGraphqlRemaining: 300,
        checkRateLimit: async () => ({
          core: { remaining: 100, reset: 1_700_000_999 },
          graphql: { remaining: 4000, reset: 1_700_000_999 },
        }),
        execAudit: async () => { throw new Error('should not execute'); },
        log: () => {},
      });
      expect(stopped.stoppedByRateLimit).toBe(true);
      expect(stopped.okCount).toBe(0);
    } finally {
      rmSync(stopDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzer produces anonymized stats, anomalies, leak-free HTML, and blocks identity leaks', () => {
  expect(bucketCheckName('codecov/patch')).toBe('coverage');
  expect(bucketCheckName('eslint-check')).toBe('lint_format_type_security');
  expect(bucketCheckName('Vercel Preview')).toBe('docs_preview_deploy');
  expect(bucketCheckName('stale-labeler')).toBe('label_triage_stale_bot');
  expect(bucketCheckName('ubuntu-latest test matrix')).toBe('ci_test_build_matrix');
  expect(bucketCheckName('custom-corp-gate')).toBe('other');

  const records = [
    {
      schemaVersion: 1,
      anonId: 'repo-001',
      cohort: 'ai-tooling',
      repo: 'secret-owner/hidden-proj',
      limit: 2,
      durationMs: 4200,
      status: 'ok',
      exitCode: 1,
      report: syntheticReport('secret-owner/hidden-proj', [
        {
          number: 901,
          head: 'c'.repeat(40),
          baseBranch: 'main',
          author: 'private-user',
          clean: false,
          reviewers: ['reviewer-one'],
          unresolvedThreads: 7,
          unpinnedChecks: true,
          findings: [
            { code: 'unresolvedThreads', detail: '7' },
            { code: 'changesRequested' },
            { code: 'checkFailed', detail: 'ci-secret-job' },
          ],
        },
        {
          number: 902,
          head: 'd'.repeat(40),
          baseBranch: 'main',
          author: 'private-user-2',
          clean: false,
          reviewers: [],
          unresolvedThreads: 0,
          unpinnedChecks: false,
          findings: [{ code: 'staleReview' }, { code: 'checkMissing' }],
        },
      ]),
    },
    {
      schemaVersion: 1,
      anonId: 'repo-002',
      cohort: 'python',
      repo: 'other-owner/edge-proj',
      limit: 2,
      durationMs: 1200,
      status: 'error',
      exitCode: 2,
      errorKind: 'invalid_review_commit',
      stderrSummary: 'invalid: review.commit',
    },
  ];

  const summary = analyzeCheckpoints(records, {
    generatedAt: '2026-12-29T00:00:00.000Z',
    targetRepos: 2,
    wallClockSec: 5.4,
  });

  expect(summary.studyScope.completedRepos).toBe(1);
  expect(summary.studyScope.failedRepos).toBe(1);
  expect(summary.studyScope.totalMergedPrs).toBe(2);
  expect(summary.aggregate.unresolvedThreadsPrs).toBe(1);
  expect(summary.aggregate.approvedWithUnresolvedThreads).toBe(1);
  expect(summary.aggregate.changesRequested).toBe(1);
  expect(summary.aggregate.staleReview).toBe(1);
  expect(summary.aggregate.checkMissingPrs).toBe(1);
  expect(summary.aggregate.checkFailedPrs).toBe(1);
  expect(summary.aggregate.unpinnedCheckPrs).toBe(1);
  expect(summary.anomalies.some((a) => a.category === 'unresolved_thread_storm')).toBe(true);
  expect(summary.anomalies.some((a) => a.category === 'changes_requested_merged')).toBe(true);
  expect(summary.anomalies.some((a) => a.category === 'api_edge_case')).toBe(true);

  const html = renderInteractiveChartHtml(summary);
  expect(html).toContain('ReviewLatch — 150-Repo Empirical OSS Audit');
  expect(html).not.toContain('secret-owner/hidden-proj');
  expect(html).not.toContain('ci-secret-job');
  expect(html).not.toContain('c'.repeat(40));
  expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org)/i);
  const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  expect(inlineScript).toBeDefined();
  // 直接以 Function 建構子驗證內嵌 JS 語法，防止樣板字串跳脫遺漏導致離線圖表載入即失效。
  expect(() => new Function(inlineScript!)).not.toThrow();

  assertNoIdentityLeak(html, {
    sensitiveRepos: ['secret-owner/hidden-proj', 'other-owner/edge-proj'],
    sensitiveShas: ['c'.repeat(40), 'd'.repeat(40)],
  });
  expect(() => assertNoIdentityLeak({ bad: 'secret-owner/hidden-proj' }, { sensitiveRepos: ['secret-owner/hidden-proj'] })).toThrow();
  expect(() => assertNoIdentityLeak({ repo: 'repo-001' })).toThrow();
});
