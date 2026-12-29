/*
檔案用途：驗證 --json 補救封包與 init --suggest 政策建議純函式及 CLI 安全邊界；所在層：單元與端對端測試。
主要關聯：github.ts、gate.ts、policy.ts、cli.ts、index.ts、i18n.ts、dist/cli.mjs。
*/
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from 'bun:test';
import { main, parseArgs } from '../../src/cli.ts';
import { buildErrorRemediation, buildGateRemediation, type Decision } from '../../src/gate.ts';
import { classifyGhFailureDetail, collectMergedHistory, collectSnapshot, OperationError, type Runner } from '../../src/github.ts';
import { SUPPORTED_LOCALES } from '../../src/i18n.ts';
import { classifyCheckNoise, extractWorkflowChecks, GITHUB_ACTIONS_APP_ID, parsePolicy, suggestPolicy } from '../../src/policy.ts';
import type { Snapshot } from '../../src/model.ts';
import { BASE, fakeGitHub, HEAD, policy, snapshot } from '../fixtures.ts';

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

test('OperationError defaults detail from code and classifyGhFailureDetail stays fail-closed without leaking secrets', () => {
  expect(new OperationError('changed').detail).toBe('head_changed');
  expect(new OperationError('expectedHead').detail).toBe('missing_expected_head');
  expect(new OperationError('publicationUnknown').detail).toBe('write_outcome_unknown');
  expect(new OperationError('blocked').detail).toBe('policy_blocked');
  expect(new OperationError('github').detail).toBe('unknown');
  expect(new OperationError('github', { detail: 'rate_limit' }).detail).toBe('rate_limit');

  expect(classifyGhFailureDetail('gh: API rate limit exceeded (HTTP 403)')).toBe('rate_limit');
  expect(classifyGhFailureDetail('gh: You have exceeded a secondary rate limit (HTTP 403)')).toBe('rate_limit');
  expect(classifyGhFailureDetail('gh: Too Many Requests (HTTP 429)')).toBe('rate_limit');
  expect(classifyGhFailureDetail('gh: HTTP 403', '{"message":"abuse detection mechanism"}')).toBe('rate_limit');
  expect(classifyGhFailureDetail('gh: Bad Gateway (HTTP 502)')).toBe('transient_network');
  expect(classifyGhFailureDetail('gh: Service Unavailable (HTTP 503)')).toBe('transient_network');
  expect(classifyGhFailureDetail('gh: Gateway Timeout (HTTP 504)')).toBe('transient_network');
  expect(classifyGhFailureDetail('', '', 'ETIMEDOUT')).toBe('transient_network');
  expect(classifyGhFailureDetail('', '', 'ECONNRESET')).toBe('transient_network');
  expect(classifyGhFailureDetail('dial tcp: EAI_AGAIN')).toBe('transient_network');
  expect(classifyGhFailureDetail('socket hang up')).toBe('transient_network');
  expect(classifyGhFailureDetail('TLS handshake timeout')).toBe('transient_network');
  expect(classifyGhFailureDetail('stream timeout')).toBe('transient_network');
  expect(classifyGhFailureDetail('gh: Bad credentials (HTTP 401)')).toBe('auth_or_permission');
  expect(classifyGhFailureDetail('gh: Resource not accessible by integration (HTTP 403)')).toBe('auth_or_permission');
  expect(classifyGhFailureDetail('not logged into any GitHub hosts')).toBe('auth_or_permission');
  expect(classifyGhFailureDetail('gh: Not Found (HTTP 404)')).toBe('not_found');
  expect(classifyGhFailureDetail('gh: Could not resolve to a Repository with the name example/missing.')).toBe('not_found');
  expect(classifyGhFailureDetail('gh: Could not resolve to a PullRequest with the number of 999.')).toBe('not_found');
  expect(classifyGhFailureDetail('gh: Unprocessable Entity (HTTP 422)\n{"message":"rate limit field text"}')).toBe('unknown');
  expect(classifyGhFailureDetail('gh: Internal Server Error (HTTP 500) ghp_FAKE_SECRET_TOKEN')).toBe('unknown');
  expect(classifyGhFailureDetail('', '{"message":"opaque failure"}')).toBe('unknown');
  // stdout 假冒 429 狀態不可覆蓋 stderr 明確回報的 422。
  expect(classifyGhFailureDetail('gh: Unprocessable Entity (HTTP 422)', '{"status":429}')).toBe('unknown');
  // stderr JSON status 不可覆蓋同段 stderr 的明確 HTTP header 狀態碼。
  expect(classifyGhFailureDetail('gh: Unprocessable Entity (HTTP 422)\n{"message":"bad","status":429}')).toBe('unknown');
  expect(classifyGhFailureDetail('gh: Forbidden (HTTP 403)\n{"status":"503"}')).toBe('auth_or_permission');
  // 無 HTTP 標頭時，stdout 任意本文（含留言文字或偽造關鍵字）不可觸發 retryable: true。
  expect(classifyGhFailureDetail('gh: graphql error', '{"data":{"body":"API rate limit exceeded; socket hang up"}}')).toBe('unknown');
  expect(classifyGhFailureDetail('gh: Forbidden (HTTP 403)', '{"body":"abuse detection mechanism"}')).toBe('auth_or_permission');
  // HTTP 403 時，僅解析 stdout 結構化 JSON message / errors[].type 判斷速率限制。
  expect(classifyGhFailureDetail('gh: Forbidden (HTTP 403)', '{"message":"You have exceeded a secondary rate limit"}')).toBe('rate_limit');
  // 僅在無明確 HTTP 標頭行時才退回 stderr 的 JSON status 欄位。
  expect(classifyGhFailureDetail('{"status":429,"message":"Too Many Requests"}')).toBe('rate_limit');
});

test('collectSnapshot and collectMergedHistory classify pagination gaps as incomplete_evidence', () => {
  const fake = fakeGitHub();
  const repeatCursorRunner: Runner = (args) => {
    if (args.some((a) => a.includes('reviewThreads('))) {
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: 'cursor-repeat' },
              },
            },
          },
        },
      };
    }
    return fake.run(args);
  };
  let caught: unknown;
  try {
    collectSnapshot(repeatCursorRunner, 'example/project', 7, policy());
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(OperationError);
  expect((caught as OperationError).detail).toBe('incomplete_evidence');

  const truncatedRestRunner: Runner = (args) => {
    if (args[0]?.includes('/check-runs?')) {
      return [{ total_count: 2, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 } }] }];
    }
    return fake.run(args);
  };
  caught = undefined;
  try {
    collectSnapshot(truncatedRestRunner, 'example/project', 7, policy());
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(OperationError);
  expect((caught as OperationError).detail).toBe('incomplete_evidence');

  caught = undefined;
  try {
    collectMergedHistory(() => ({
      data: {
        repository: {
          nameWithOwner: 'example/project',
          pullRequests: {
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: 'next-1' },
          },
        },
      },
    }), 'example/project', { limit: 1 });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(OperationError);
  expect((caught as OperationError).detail).toBe('incomplete_evidence');
});

test('buildGateRemediation and buildErrorRemediation enforce fail-closed retryability and next actions', () => {
  expect(buildGateRemediation({ ready: true, reasons: [], reviewers: ['reviewer-example'] })).toEqual({
    code: 'ready',
    retryable: false,
    evidenceStatus: 'complete',
    safeNextAction: 'proceed',
  });
  expect(buildGateRemediation({ ready: false, reasons: [], reviewers: [] })).toEqual({
    code: 'unknown_blocked',
    retryable: false,
    evidenceStatus: 'unknown',
    safeNextAction: 'escalate_to_human',
  });
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'threadsIncomplete' }], reviewers: [] })).toEqual({
    code: 'threadsIncomplete',
    retryable: true,
    evidenceStatus: 'incomplete',
    safeNextAction: 'retry_with_backoff',
  });
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'mergeable', detail: 'UNKNOWN' }], reviewers: [] })).toEqual({
    code: 'mergeable',
    retryable: true,
    evidenceStatus: 'incomplete',
    safeNextAction: 'retry_with_backoff',
  });
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'mergeState', detail: 'UNKNOWN' }], reviewers: [] })).toEqual({
    code: 'mergeState',
    retryable: true,
    evidenceStatus: 'incomplete',
    safeNextAction: 'retry_with_backoff',
  });
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'mergeable', detail: 'CONFLICTING' }], reviewers: [] })).toEqual({
    code: 'mergeable',
    retryable: false,
    evidenceStatus: 'complete',
    safeNextAction: 'fix_pr_or_checks',
  });
  // 混合暫時性 UNKNOWN 與不可重試阻擋時，必須 fail-closed 回傳 retryable: false 且指向不可重試項目。
  const mixed: Decision = {
    ready: false,
    reasons: [{ code: 'mergeable', detail: 'UNKNOWN' }, { code: 'reviewMissing' }],
    reviewers: [],
  };
  expect(buildGateRemediation(mixed)).toEqual({
    code: 'reviewMissing',
    retryable: false,
    evidenceStatus: 'incomplete',
    safeNextAction: 'obtain_review',
  });
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'release', detail: 'main' }], reviewers: [] }).safeNextAction)
    .toBe('request_release_authorization');
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'threads', detail: '2' }], reviewers: [] }).safeNextAction)
    .toBe('resolve_threads');
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'dependents', detail: '8' }], reviewers: [] }).safeNextAction)
    .toBe('handle_dependents');
  expect(buildGateRemediation({ ready: false, reasons: [{ code: 'changesRequested' }], reviewers: [] }).safeNextAction)
    .toBe('escalate_to_human');

  expect(buildErrorRemediation({ errorCode: 'publicationUnknown' })).toEqual({
    code: 'publication_unknown',
    retryable: false,
    evidenceStatus: 'unknown',
    safeNextAction: 'inspect_remote_before_retry',
  });
  expect(buildErrorRemediation({ errorCode: 'changed' })).toEqual({
    code: 'head_changed',
    retryable: true,
    evidenceStatus: 'stale',
    safeNextAction: 'refresh_and_recheck',
  });
  expect(buildErrorRemediation({ errorCode: 'expectedHead' })).toEqual({
    code: 'missing_expected_head',
    retryable: false,
    evidenceStatus: 'invalid_input',
    safeNextAction: 'fix_input_or_policy',
  });
  expect(buildErrorRemediation({ errorCode: 'invalid', field: 'config' })).toEqual({
    code: 'invalid_input',
    retryable: false,
    evidenceStatus: 'invalid_input',
    safeNextAction: 'fix_input_or_policy',
  });
  expect(buildErrorRemediation({ errorCode: 'blocked' })).toEqual({
    code: 'policy_blocked',
    retryable: false,
    evidenceStatus: 'complete',
    safeNextAction: 'fix_pr_or_checks',
  });
  expect(buildErrorRemediation({ errorCode: 'github', detail: 'rate_limit' })).toEqual({
    code: 'github_rate_limit',
    retryable: true,
    evidenceStatus: 'incomplete',
    safeNextAction: 'retry_with_backoff',
  });
  expect(buildErrorRemediation({ errorCode: 'github', detail: 'transient_network' })).toEqual({
    code: 'github_transient_error',
    retryable: true,
    evidenceStatus: 'incomplete',
    safeNextAction: 'retry_with_backoff',
  });
  expect(buildErrorRemediation({ errorCode: 'github', detail: 'incomplete_evidence' })).toEqual({
    code: 'github_incomplete_evidence',
    retryable: true,
    evidenceStatus: 'incomplete',
    safeNextAction: 'retry_with_backoff',
  });
  expect(buildErrorRemediation({ errorCode: 'github', detail: 'auth_or_permission' })).toEqual({
    code: 'github_auth_error',
    retryable: false,
    evidenceStatus: 'unknown',
    safeNextAction: 'escalate_to_human',
  });
  expect(buildErrorRemediation({ errorCode: 'github', detail: 'not_found' })).toEqual({
    code: 'github_not_found',
    retryable: false,
    evidenceStatus: 'unknown',
    safeNextAction: 'fix_input_or_policy',
  });
  expect(buildErrorRemediation({ errorCode: 'github', detail: 'malformed_response' })).toEqual({
    code: 'github_malformed_response',
    retryable: false,
    evidenceStatus: 'unknown',
    safeNextAction: 'escalate_to_human',
  });
  expect(buildErrorRemediation({ errorCode: 'github' })).toEqual({
    code: 'github_error',
    retryable: false,
    evidenceStatus: 'unknown',
    safeNextAction: 'escalate_to_human',
  });
  expect(buildErrorRemediation({ errorCode: 'unexpected' })).toEqual({
    code: 'internal_error',
    retryable: false,
    evidenceStatus: 'unknown',
    safeNextAction: 'escalate_to_human',
  });
});

test('CLI --json preserves existing keys and exit codes while attaching remediation envelopes', () => {
  const readyOut: string[] = [];
  expect(main(['check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json', '--json'], () => { throw new Error('network'); }, (l) => readyOut.push(l))).toBe(0);
  const readyJson = JSON.parse(readyOut[0]!);
  expect(readyJson.decision.ready).toBe(true);
  expect(readyJson.code).toBe('ready');
  expect(readyJson.retryable).toBe(false);
  expect(readyJson.evidenceStatus).toBe('complete');
  expect(readyJson.safeNextAction).toBe('proceed');
  expect(readyJson.remediation).toEqual({
    code: 'ready',
    retryable: false,
    evidenceStatus: 'complete',
    safeNextAction: 'proceed',
  });

  const staleOut: string[] = [];
  expect(main(['check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/stale.json', '--json'], () => { throw new Error('network'); }, (l) => staleOut.push(l))).toBe(1);
  const staleJson = JSON.parse(staleOut[0]!);
  expect(staleJson.decision.ready).toBe(false);
  expect(staleJson.retryable).toBe(false);
  expect(staleJson.remediation.code).toBe(staleJson.code);

  const errRateOut: string[] = [];
  expect(main(['status', '7', '--repo', 'example/project', '--config', 'examples/reviewlatch.json', '--json'], () => {
    throw new OperationError('github', { detail: 'rate_limit' });
  }, (l) => errRateOut.push(l))).toBe(2);
  const errRateJson = JSON.parse(errRateOut[0]!);
  expect(errRateJson.error).toBe('github');
  expect(errRateJson.code).toBe('github_rate_limit');
  expect(errRateJson.retryable).toBe(true);
  expect(errRateJson.evidenceStatus).toBe('incomplete');
  expect(errRateJson.safeNextAction).toBe('retry_with_backoff');
  expect(errRateJson.remediation.code).toBe('github_rate_limit');

  const errPubOut: string[] = [];
  expect(main(['merge', '7', '--repo', 'example/project', '--config', 'examples/reviewlatch.json', '--execute', '--expect-head', HEAD, '--json'], () => {
    throw new OperationError('publicationUnknown');
  }, (l) => errPubOut.push(l))).toBe(2);
  const errPubJson = JSON.parse(errPubOut[0]!);
  expect(errPubJson.error).toBe('publicationUnknown');
  expect(errPubJson.retryable).toBe(false);
  expect(errPubJson.safeNextAction).toBe('inspect_remote_before_retry');

  const invalidOut: string[] = [];
  expect(main(['init', '--json'], () => { throw new Error('network'); }, (l) => invalidOut.push(l))).toBe(2);
  const invalidJson = JSON.parse(invalidOut[0]!);
  expect(invalidJson.error).toBe('invalid');
  expect(invalidJson.field).toBe('initMode');
  expect(invalidJson.safeNextAction).toBe('fix_input_or_policy');

  const fake = fakeGitHub();
  const mergeOut: string[] = [];
  expect(main(['merge', '7', '--repo', 'example/project', '--config', 'examples/reviewlatch.json', '--json'], fake.run, (l) => mergeOut.push(l))).toBe(0);
  const mergeJson = JSON.parse(mergeOut[0]!);
  expect(mergeJson.merged).toBe(false);
  expect(mergeJson.remediation.safeNextAction).toBe('proceed');

  const threadsOut: string[] = [];
  expect(main(['threads', '7', '--repo', 'example/project', '--config', 'examples/reviewlatch.json', '--json'], fake.run, (l) => threadsOut.push(l))).toBe(0);
  const threadsJson = JSON.parse(threadsOut[0]!);
  expect(threadsJson.threads).toEqual([]);
  expect(threadsJson.remediation.code).toBe('ready');

  const historyOut: string[] = [];
  expect(main(['audit-history', '--snapshots', 'examples/history.json', '--json'], () => { throw new Error('network'); }, (l) => historyOut.push(l))).toBe(1);
  const historyJson = JSON.parse(historyOut[0]!);
  expect(historyJson.remediation.code).toBe('history_gaps_found');

  const handoffOut: string[] = [];
  expect(main(['handoff-plan', '--snapshot', 'examples/ready.json', '--json'], () => { throw new Error('network'); }, (l) => handoffOut.push(l))).toBe(0);
  const handoffJson = JSON.parse(handoffOut[0]!);
  expect(handoffJson.remediation.code).toBe('handoff_idle');

  // 非冪等寫入指令一旦進入 --execute，即使收到 rate_limit 也不可回傳 retryable: true，必須要求先檢查遠端狀態。
  const mutDir = mkdtempSync(join(tmpdir(), 'rl-mut-51-'));
  try {
    const payloadFile = join(mutDir, 'payload.json');
    writeFileSync(payloadFile, JSON.stringify({
      prNumber: 7,
      round: 1,
      maxRounds: 3,
      headSha: HEAD,
      baseRef: 'main',
      mergeBaseSha: BASE,
      reviewerModel: 'reviewer-example',
      implementerModel: 'implementer-example',
      reviewerContext: 'clean-subagent',
      checkedAreas: ['tests'],
      verificationCommands: ['bun run test'],
      limitations: ['synthetic'],
      findings: [],
    }));
    const mutPostOut: string[] = [];
    expect(main(['review-post', '--input', payloadFile, '--repo', 'example/project', '--execute', '--json'], () => {
      throw new OperationError('github', { detail: 'rate_limit' });
    }, (l) => mutPostOut.push(l))).toBe(2);
    const mutPostJson = JSON.parse(mutPostOut[0]!);
    expect(mutPostJson.error).toBe('github');
    expect(mutPostJson.retryable).toBe(false);
    expect(mutPostJson.evidenceStatus).toBe('unknown');
    expect(mutPostJson.safeNextAction).toBe('inspect_remote_before_retry');

    const mutThreadOut: string[] = [];
    expect(main(['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1', '--execute', '--json'], () => {
      throw new OperationError('github', { detail: 'transient_network' });
    }, (l) => mutThreadOut.push(l))).toBe(2);
    const mutThreadJson = JSON.parse(mutThreadOut[0]!);
    expect(mutThreadJson.retryable).toBe(false);
    expect(mutThreadJson.safeNextAction).toBe('inspect_remote_before_retry');
  } finally {
    rmSync(mutDir, { recursive: true, force: true });
  }

  // GraphQL 混合 RATE_LIMITED 與 FORBIDDEN 必須 fail-closed 為 unknown（不可重試）。
  let mixedErr: unknown;
  try {
    collectSnapshot(() => ({
      errors: [{ type: 'RATE_LIMITED', message: 'slow down' }, { type: 'FORBIDDEN', message: 'denied' }],
    }), 'example/project', 7, policy());
  } catch (err) {
    mixedErr = err;
  }
  expect(mixedErr).toBeInstanceOf(OperationError);
  expect((mixedErr as OperationError).detail).toBe('unknown');
});

test('extractWorkflowChecks handles multi-job, matrix expressions, triggers, comments, CRLF, and malformed YAML', () => {
  const candidates = extractWorkflowChecks([
    {
      path: '.github/workflows/ci.yml',
      content: [
        'name: CI # workflow title',
        'on:',
        '  push:',
        '    branches: [main]',
        '  pull_request: # PR trigger',
        'jobs:',
        '  unit_test:',
        '    name: "Unit #1 Test" # preserve hash inside quotes',
        '    runs-on: ubuntu-latest',
        '  matrix_job:',
        '    name: Build (${{ matrix.os }})',
        '    runs-on: ${{ matrix.os }}',
        '  lint:',
        '    runs-on: ubuntu-latest',
        '',
      ].join('\r\n'),
    },
    {
      path: '.github/workflows/indent0.yml',
      content: 'on:\n- pull_request\n- push\njobs:\n  check:\n    runs-on: ubuntu-latest\n',
    },
    {
      path: '.github/workflows/flowmap.yml',
      content: 'on: { pull_request: {}, push: {} }\njobs:\n  verify:\n    runs-on: ubuntu-latest\n',
    },
    {
      path: '.github/workflows/nightly.yaml',
      content: 'on: [schedule, workflow_dispatch]\njobs:\n  nightly-scan:\n    name: Nightly Scan\n    runs-on: ubuntu-latest\n',
    },
    {
      path: '.github/workflows/empty.yml',
      content: '   # empty workflow\n{{{ invalid',
    },
  ]);

  expect(candidates).toEqual([
    { name: 'Unit #1 Test', sourceFile: '.github/workflows/ci.yml', appId: GITHUB_ACTIONS_APP_ID, triggers: ['push', 'pull_request'] },
    { name: 'matrix_job', sourceFile: '.github/workflows/ci.yml', appId: GITHUB_ACTIONS_APP_ID, triggers: ['push', 'pull_request'] },
    { name: 'lint', sourceFile: '.github/workflows/ci.yml', appId: GITHUB_ACTIONS_APP_ID, triggers: ['push', 'pull_request'] },
    { name: 'check', sourceFile: '.github/workflows/indent0.yml', appId: GITHUB_ACTIONS_APP_ID, triggers: ['pull_request', 'push'] },
    { name: 'verify', sourceFile: '.github/workflows/flowmap.yml', appId: GITHUB_ACTIONS_APP_ID, triggers: ['pull_request', 'push'] },
    { name: 'Nightly Scan', sourceFile: '.github/workflows/nightly.yaml', appId: GITHUB_ACTIONS_APP_ID, triggers: ['schedule', 'workflow_dispatch'] },
  ]);
});

test('classifyCheckNoise and suggestPolicy filter empirical noise without false positives and emit parsePolicy-valid drafts', () => {
  expect(classifyCheckNoise('reviewlatch/pr-7')).toMatchObject({ category: 'reviewlatch_self', noisy: true });
  expect(classifyCheckNoise('codecov/patch')).toMatchObject({ category: 'coverage', noisy: true });
  expect(classifyCheckNoise('auto-label')).toMatchObject({ category: 'label_triage_stale_bot', noisy: true });
  expect(classifyCheckNoise('cla/assistant')).toMatchObject({ category: 'label_triage_stale_bot', noisy: true });
  expect(classifyCheckNoise('netlify/docs/deploy-preview')).toMatchObject({ category: 'docs_preview_deploy', noisy: true });
  expect(classifyCheckNoise('docker-build')).toMatchObject({ category: 'core_ci', noisy: false });
  expect(classifyCheckNoise('clang-format')).toMatchObject({ category: 'lint_type_security', noisy: false });
  expect(classifyCheckNoise('claude-review')).toMatchObject({ category: 'other', noisy: false });

  const suggestion = suggestPolicy({
    workflows: [
      {
        path: '.github/workflows/ci.yml',
        content: 'on: [pull_request, push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n  docs:\n    name: Deploy Docs\n    runs-on: ubuntu-latest\n  flaky_skip:\n    runs-on: ubuntu-latest\n',
      },
      {
        path: '.github/workflows/release.yml',
        content: 'on: workflow_dispatch\njobs:\n  publish:\n    name: Manual Release\n    runs-on: ubuntu-latest\n  seen_in_history:\n    runs-on: ubuntu-latest\n',
      },
      {
        path: '.github/workflows/too-long.yml',
        content: '\n'.repeat(10_005),
      },
    ],
    snapshots: [
      mergedSnapshot({
        number: 10,
        baseBranch: 'trunk',
        checks: [
          { name: 'test', state: 'SUCCESS', appId: 15368 },
          { name: 'legacy-lint', state: 'SUCCESS', appId: null },
          { name: 'codecov/project', state: 'FAILURE', appId: 254 },
          { name: 'reviewlatch/pr-10', state: 'SUCCESS', appId: null },
          { name: 'flaky_skip', state: 'SKIPPED', appId: 15368 },
          { name: 'labeler', state: 'NEUTRAL', appId: 15368 },
          { name: 'seen_in_history', state: 'SUCCESS', appId: 15368 },
        ],
      }),
      mergedSnapshot({
        number: 11,
        baseBranch: 'trunk',
        checks: [
          { name: 'test', state: 'FAILURE', appId: 15368 },
          { name: 'flaky_skip', state: 'SUCCESS', appId: 15368 },
          { name: 'multi-app', state: 'SUCCESS', appId: 100 },
        ],
      }),
      mergedSnapshot({
        number: 12,
        baseBranch: 'main',
        checks: [
          { name: 'multi-app', state: 'SUCCESS', appId: 200 },
        ],
      }),
    ],
  });

  expect(() => parsePolicy(suggestion.policy)).not.toThrow();
  expect(suggestion.policy.baseBranches).toEqual(['trunk']);
  expect(suggestion.requiresManualReview).toBe(true);
  expect(suggestion.suggestedChecks.map((c) => c.name)).toEqual(['legacy-lint', 'multi-app', 'seen_in_history', 'test']);
  expect(suggestion.suggestedChecks.find((c) => c.name === 'test')).toEqual({
    name: 'test',
    appId: 15368,
    source: 'both',
    category: 'core_ci',
    observedCount: 2,
    passRate: 0.5,
  });
  expect(suggestion.suggestedChecks.find((c) => c.name === 'legacy-lint')?.appId).toBeNull();
  expect(suggestion.suggestedChecks.find((c) => c.name === 'multi-app')?.appId).toBeNull();
  expect(suggestion.excludedChecks.map((e) => e.name)).toEqual([
    'Deploy Docs',
    'Manual Release',
    'codecov/project',
    'flaky_skip',
    'labeler',
    'reviewlatch/pr-10',
  ]);
  expect(suggestion.warnings.some((w) => w.includes('maintainer-login'))).toBe(true);
  expect(suggestion.warnings.some((w) => w.includes('legacy-lint'))).toBe(true);
  expect(suggestion.warnings.some((w) => w.includes('multi-app'))).toBe(true);
  expect(suggestion.warnings.some((w) => w.includes('seen_in_history'))).toBe(true);
  expect(suggestion.warnings.some((w) => w.includes('too-long.yml'))).toBe(true);

  const emptyFallback = suggestPolicy({});
  expect(() => parsePolicy(emptyFallback.policy)).not.toThrow();
  expect(emptyFallback.policy.requiredChecks).toEqual([{ name: 'ci', appId: GITHUB_ACTIONS_APP_ID }]);
  expect(emptyFallback.requiresManualReview).toBe(true);
});

test('CLI init --suggest defaults to stdout, guards --write/--force and symlinks, supports offline/live/locales', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-init-51-'));
  try {
    const wfDir = join(dir, 'workflows');
    mkdirSync(wfDir);
    writeFileSync(
      join(wfDir, 'ci.yml'),
      'on: [pull_request, push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n  docs:\n    name: Build Docs\n    runs-on: ubuntu-latest\n',
    );
    const outPath = join(dir, 'reviewlatch.json');

    // 預設僅輸出至 stdout，不可在磁碟建立任何檔案。
    const stdoutLines: string[] = [];
    expect(
      main(['init', '--suggest', '--workflows-dir', wfDir, '--snapshots', 'examples/history.json', '--json'], () => { throw new Error('network'); }, (l) => stdoutLines.push(l)),
    ).toBe(0);
    expect(existsSync(outPath)).toBe(false);
    const initJson = JSON.parse(stdoutLines[0]!);
    expect(initJson.schemaVersion).toBe(1);
    expect(initJson.written).toBe(false);
    expect(initJson.requiresManualReview).toBe(true);
    expect(initJson.remediation.code).toBe('manual_review_required');
    expect(() => parsePolicy(initJson.policy)).not.toThrow();
    expect(initJson.policy.requiredChecks.map((c: { name: string }) => c.name)).toEqual(['legacy-lint', 'test']);

    // --write 建立新檔成功；未加 --force 不可覆寫既存在檔案。
    const writeLines: string[] = [];
    expect(main(['init', '--suggest', '--workflows-dir', wfDir, '--write', outPath, '--json'], () => { throw new Error('network'); }, (l) => writeLines.push(l))).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    expect(JSON.parse(writeLines[0]!).written).toBe(true);
    expect(JSON.parse(readFileSync(outPath, 'utf8')).requiredChecks).toEqual([{ name: 'test', appId: 15368 }]);

    const overwriteFail: string[] = [];
    expect(main(['init', '--suggest', '--workflows-dir', wfDir, '--write', outPath, '--json'], () => { throw new Error('network'); }, (l) => overwriteFail.push(l))).toBe(2);
    expect(JSON.parse(overwriteFail[0]!).field).toBe('initWriteExists');

    const overwriteHuman: string[] = [];
    expect(main(['init', '--suggest', '--workflows-dir', wfDir, '--write', outPath, '--locale', 'zh'], () => { throw new Error('network'); }, (l) => overwriteHuman.push(l))).toBe(2);
    expect(overwriteHuman[0]).toContain('--force');

    expect(main(['init', '--suggest', '--workflows-dir', wfDir, '--write', outPath, '--force', '--json'], () => { throw new Error('network'); }, () => {})).toBe(0);

    // 符號連結防禦：workflows-dir、workflow 檔案、--write 目標皆須 fail-closed（exit 2）。
    const symDir = join(dir, 'sym-wf');
    symlinkSync(wfDir, symDir);
    expect(main(['init', '--suggest', '--workflows-dir', symDir], () => { throw new Error('network'); }, () => {})).toBe(2);

    const symTarget = join(dir, 'secret.yml');
    writeFileSync(symTarget, 'on: push\njobs:\n  secret:\n    runs-on: ubuntu-latest\n');
    const symWfDir = join(dir, 'wf-with-symfile');
    mkdirSync(symWfDir);
    symlinkSync(symTarget, join(symWfDir, 'linked.yml'));
    expect(main(['init', '--suggest', '--workflows-dir', symWfDir], () => { throw new Error('network'); }, () => {})).toBe(2);

    const symWrite = join(dir, 'sym-out.json');
    symlinkSync(outPath, symWrite);
    expect(main(['init', '--suggest', '--workflows-dir', wfDir, '--write', symWrite, '--force'], () => { throw new Error('network'); }, () => {})).toBe(2);

    // 超過 256 KB 的 workflow 檔案必須拒絕。
    const bigWfDir = join(dir, 'wf-big');
    mkdirSync(bigWfDir);
    writeFileSync(join(bigWfDir, 'huge.yml'), `#${'x'.repeat(262_145)}\n`);
    expect(main(['init', '--suggest', '--workflows-dir', bigWfDir], () => { throw new Error('network'); }, () => {})).toBe(2);

    // 缺乏 workflowsDir 時仍可產出有效草稿並附上警告。
    const missingOut: string[] = [];
    expect(main(['init', '--suggest', '--workflows-dir', join(dir, 'does-not-exist'), '--json'], () => { throw new Error('network'); }, (l) => missingOut.push(l))).toBe(0);
    const missingJson = JSON.parse(missingOut[0]!);
    expect(missingJson.requiresManualReview).toBe(true);
    expect(missingJson.warnings.length).toBeGreaterThan(0);

    // 模擬 --repo 唯讀模式。
    const liveRunner: Runner = (args) => {
      const endpoint = args[0]!;
      if (endpoint === 'graphql') {
        const query = args.find((a) => a.startsWith('query='))!;
        if (query.includes('pullRequests(states:[MERGED]')) {
          return {
            data: {
              repository: {
                nameWithOwner: 'example/project',
                pullRequests: {
                  nodes: [{ id: 'PR_9', number: 9, mergedAt: '2026-01-10T10:00:00Z', updatedAt: '2026-01-10T10:00:05Z' }],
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
                number: 9,
                author: { login: 'author-example' },
                state: 'MERGED',
                isDraft: false,
                isCrossRepository: false,
                headRefOid: HEAD,
                headRefName: 'feature/init-live',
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
      if (endpoint.includes('/check-runs?')) {
        return [{
          check_runs: [{
            id: 1,
            name: 'test',
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-01-10T09:00:00Z',
            completed_at: '2026-01-10T09:05:00Z',
            app: { id: 15368 },
          }],
        }];
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    };
    const liveOut: string[] = [];
    expect(main(['init', '--suggest', '--workflows-dir', wfDir, '--repo', 'example/project', '--limit', '1', '--json'], liveRunner, (l) => liveOut.push(l))).toBe(0);
    expect(JSON.parse(liveOut[0]!).suggestedChecks[0]).toMatchObject({ name: 'test', source: 'both', passRate: 1 });

    // 六語皆須輸出完整文案且不含 undefined。
    for (const locale of SUPPORTED_LOCALES) {
      const locOut: string[] = [];
      expect(main(['init', '--suggest', '--workflows-dir', wfDir, '--locale', locale], () => { throw new Error('network'); }, (l) => locOut.push(l))).toBe(0);
      expect(locOut.join('\n')).not.toContain('undefined');
      expect(locOut.join('\n')).toContain('"schemaVersion": 1');
    }

    // 非法旗標組合皆須 exit 2。
    const badArgs = [
      ['init'],
      ['init', '--suggest', '--config', 'examples/reviewlatch.json'],
      ['init', '--suggest', '--repo', 'example/project', '--snapshots', 'examples/history.json'],
      ['init', '--suggest', '--snapshots', 'examples/history.json', '--limit', '5'],
      ['init', '--suggest', '--force'],
      ['init', '--suggest', '--execute'],
      ['init', '--suggest', '--publish'],
      ['init', '--suggest', '--release'],
      ['init', '--suggest', '--expect-head', HEAD],
      ['init', '--suggest', '--format', 'sarif'],
      ['init', '--suggest', '--input', 'examples/ready.json'],
      ['init', '--suggest', '--resolve', 'PRRT_1'],
      ['init', '--suggest', '7'],
      ['check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json', '--suggest'],
      ['status', '7', '--repo', 'example/project', '--config', 'examples/reviewlatch.json', '--write', outPath],
    ];
    for (const argv of badArgs) {
      expect(() => parseArgs(argv)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dist/cli.mjs end-to-end emits remediation envelope and supports init --suggest', () => {
  // CI 在全新 checkout 執行 bun run test 時尚未產生 dist/，須先自行建置以維持測試獨立性並避免測到過期產物。
  const buildRes = spawnSync('bun', ['run', 'build'], { encoding: 'utf8' });
  expect(buildRes.status).toBe(0);
  const cliPath = resolve('dist/cli.mjs');
  expect(existsSync(cliPath)).toBe(true);

  const checkRes = spawnSync('node', [cliPath, 'check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json', '--json'], { encoding: 'utf8' });
  expect(checkRes.status).toBe(0);
  const checkJson = JSON.parse(checkRes.stdout);
  expect(checkJson.decision.ready).toBe(true);
  expect(checkJson.code).toBe('ready');
  expect(checkJson.remediation.safeNextAction).toBe('proceed');

  const dir = mkdtempSync(join(tmpdir(), 'rl-e2e-51-'));
  try {
    const wfDir = join(dir, 'workflows');
    mkdirSync(wfDir);
    writeFileSync(join(wfDir, 'ci.yml'), 'on: pull_request\njobs:\n  unit:\n    name: Unit Tests\n    runs-on: ubuntu-latest\n');
    const initRes = spawnSync('node', [cliPath, 'init', '--suggest', '--workflows-dir', wfDir, '--snapshots', 'examples/history.json', '--json'], { encoding: 'utf8' });
    expect(initRes.status).toBe(0);
    const initJson = JSON.parse(initRes.stdout);
    expect(initJson.written).toBe(false);
    expect(initJson.remediation.code).toBe('manual_review_required');
    expect(() => parsePolicy(initJson.policy)).not.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
