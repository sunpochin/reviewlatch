/*
檔案用途：驗證純零 I/O 的修復建議產生器涵蓋全部 ReasonCode 與錯誤碼；所在層：核心單元測試。
主要關聯：src/remediation.ts、src/index.ts、src/cli.ts。
*/
import { expect, test } from 'bun:test';
import {
  buildDecisionRemediation,
  buildErrorRemediation,
  type ErrorRemediationCode,
  type EvidenceStatus,
  type ReasonCode,
} from '../../src/index.ts';
import { HEAD, snapshot } from '../fixtures.ts';
import { UNKNOWN_COMMIT_SHA } from '../../src/model.ts';

test('ready merge decision emits native gh pr merge command pinned to head SHA', () => {
  const s = snapshot();
  const rem = buildDecisionRemediation(s, { ready: true, reasons: [], reviewers: ['reviewer-example'] }, { purpose: 'merge' });
  expect(rem).toEqual({
    code: 'ready',
    retryable: false,
    evidenceStatus: 'complete',
    safeNextAction: expect.stringContaining('explicit user authorization'),
    suggestedCommand: `gh pr merge ${s.number} --repo ${s.repository} --match-head-commit ${HEAD}`,
    failingChecks: [],
    unresolvedThreadIds: [],
  });
});

test('ready review decision (gate) and threads decision direct to status without overstating checks', () => {
  const s = snapshot();
  const gateRem = buildDecisionRemediation(s, { ready: true, reasons: [], reviewers: ['reviewer-example'] }, { purpose: 'review' });
  expect(gateRem.code).toBe('ready');
  expect(gateRem.retryable).toBe(false);
  expect(gateRem.evidenceStatus).toBe('complete');
  expect(gateRem.suggestedCommand).toBe(`reviewlatch status ${s.number} --repo ${s.repository} --config <CONFIG> --json`);
  expect(gateRem.suggestedCommand).not.toContain('gh pr merge');

  const threadsRem = buildDecisionRemediation(s, { ready: true, reasons: [], reviewers: [] }, { purpose: 'threads' });
  expect(threadsRem.code).toBe('ready');
  expect(threadsRem.safeNextAction).toContain('No unresolved review threads remain.');
  expect(threadsRem.safeNextAction).not.toContain('Review freshness and thread checks passed');
  expect(threadsRem.suggestedCommand).toBe(`reviewlatch status ${s.number} --repo ${s.repository} --config <CONFIG> --json`);
  expect(threadsRem.suggestedCommand).not.toContain('gh pr merge');
});

test('handles all 13 ReasonCode values deterministically with expected retryability and evidenceStatus', () => {
  const s = snapshot();
  const cases: Array<[ReasonCode, boolean, EvidenceStatus, string]> = [
    ['closed', false, 'complete', `gh pr view 7 --repo example/project`],
    ['draft', false, 'complete', `gh pr ready 7 --repo example/project`],
    ['base', false, 'complete', `reviewlatch status 7 --repo example/project --config <CONFIG> --json`],
    ['threadsIncomplete', true, 'incomplete', `reviewlatch status 7 --repo example/project --config <CONFIG> --json`],
    ['changesRequested', false, 'complete', `reviewlatch threads 7 --repo example/project --config <CONFIG> --json`],
    ['threads', false, 'complete', `reviewlatch threads 7 --repo example/project --config <CONFIG> --json`],
    ['reviewMissing', false, 'stale', `reviewlatch status 7 --repo example/project --config <CONFIG> --json`],
    ['checkMissing', true, 'incomplete', `reviewlatch status 7 --repo example/project --config <CONFIG> --json`],
    ['checkFailed', true, 'complete', `gh pr checks 7 --repo example/project`],
    ['mergeable', true, 'complete', `reviewlatch status 7 --repo example/project --config <CONFIG> --json`],
    ['mergeState', true, 'complete', `reviewlatch status 7 --repo example/project --config <CONFIG> --json`],
    ['dependents', false, 'complete', `reviewlatch status 7 --repo example/project --config <CONFIG> --json`],
    ['release', false, 'complete', `reviewlatch status 7 --repo example/project --config <CONFIG> --release --json`],
  ];

  for (const [code, retryable, evidenceStatus, suggestedCommand] of cases) {
    const rem = buildDecisionRemediation(
      s,
      { ready: false, reasons: [{ code, detail: code === 'checkFailed' ? 'lint' : undefined }], reviewers: [] },
      { purpose: 'merge' },
    );
    expect(rem.code).toBe(code);
    expect(rem.retryable).toBe(retryable);
    expect(rem.evidenceStatus).toBe(evidenceStatus);
    expect(rem.suggestedCommand).toBe(suggestedCommand);
    expect(rem.safeNextAction.length).toBeGreaterThan(10);
  }
});

test('selects primary reason by priority and deduplicates/sorts failingChecks and unresolvedThreadIds', () => {
  const s = {
    ...snapshot(),
    threads: [
      { id: 'PRRT_b', resolved: false, path: 'b.ts' },
      { id: 'PRRT_done', resolved: true, path: 'c.ts' },
      { id: 'PRRT_a', resolved: false, path: 'a.ts' },
      { id: 'PRRT_a', resolved: false, path: 'a.ts' },
    ],
  };
  const rem = buildDecisionRemediation(s, {
    ready: false,
    reasons: [
      { code: 'release', detail: 'main' },
      { code: 'checkFailed', detail: 'test' },
      { code: 'checkMissing', detail: 'build' },
      { code: 'checkFailed', detail: 'test' },
      { code: 'threads', detail: '2' },
      { code: 'changesRequested' },
    ],
    reviewers: [],
  });
  expect(rem.code).toBe('changesRequested');
  expect(rem.failingChecks).toEqual(['build', 'test']);
  expect(rem.unresolvedThreadIds).toEqual(['PRRT_a', 'PRRT_b']);

  const closedWins = buildDecisionRemediation(s, {
    ready: false,
    reasons: [{ code: 'checkFailed', detail: 'test' }, { code: 'closed' }],
    reviewers: [],
  });
  expect(closedWins.code).toBe('closed');

  const emptyBlocked = buildDecisionRemediation(s, { ready: false, reasons: [], reviewers: [] });
  expect(emptyBlocked.code).toBe('error');
  expect(emptyBlocked.evidenceStatus).toBe('unavailable');
  expect(emptyBlocked.retryable).toBe(false);
});

test('never interpolates unvalidated branch names or malformed target fields into suggestedCommand', () => {
  const malicious = {
    ...snapshot(),
    repository: 'bad/repo; rm -rf /',
    number: -1,
    head: 'not-a-sha;echo pwn',
    baseBranch: 'main; whoami',
  };
  const readyRem = buildDecisionRemediation(malicious, { ready: true, reasons: [], reviewers: [] });
  expect(readyRem.suggestedCommand).toBe('gh pr merge <PR> --repo <OWNER/REPO> --match-head-commit <FULL_40_CHAR_SHA>');

  const baseRem = buildDecisionRemediation(malicious, {
    ready: false,
    reasons: [{ code: 'base', detail: 'main; whoami' }],
    reviewers: [],
  });
  expect(baseRem.suggestedCommand).toBe('reviewlatch status <PR> --repo <OWNER/REPO> --config <CONFIG> --json');
  expect(baseRem.suggestedCommand).not.toContain('whoami');

  const zeroHeadRem = buildDecisionRemediation(
    { ...snapshot(), head: UNKNOWN_COMMIT_SHA },
    { ready: true, reasons: [], reviewers: ['reviewer-example'] },
  );
  expect(zeroHeadRem.suggestedCommand).toBe('gh pr merge 7 --repo example/project --match-head-commit <FULL_40_CHAR_SHA>');

  for (const purpose of ['review', 'threads'] as const) {
    const releaseRem = buildDecisionRemediation(
      snapshot(),
      { ready: false, reasons: [{ code: 'release', detail: 'main' }], reviewers: [] },
      { purpose },
    );
    expect(releaseRem.suggestedCommand).toBe('reviewlatch status 7 --repo example/project --config <CONFIG> --release --json');
  }
});

test('handles all 6 ErrorRemediationCode values and validates repoMismatch canonical repo', () => {
  const expected: Array<[ErrorRemediationCode, boolean, EvidenceStatus, string]> = [
    ['github', true, 'unavailable', 'gh auth status'],
    ['changed', true, 'stale', 'reviewlatch status <PR> --repo <OWNER/REPO> --config <CONFIG> --json'],
    ['repoMismatch', false, 'unavailable', 'reviewlatch status <PR> --repo new-org/new-repo --config <CONFIG> --json'],
    ['git', false, 'unavailable', 'git status --short'],
    ['invalid', false, 'unavailable', 'reviewlatch --help'],
    ['error', false, 'unavailable', 'reviewlatch --help'],
  ];

  for (const [code, retryable, evidenceStatus, suggestedCommand] of expected) {
    const rem = buildErrorRemediation(code, code === 'repoMismatch' ? 'new-org/new-repo' : undefined);
    expect(rem.code).toBe(code);
    expect(rem.retryable).toBe(retryable);
    expect(rem.evidenceStatus).toBe(evidenceStatus);
    expect(rem.suggestedCommand).toBe(suggestedCommand);
    expect(rem.failingChecks).toEqual([]);
    expect(rem.unresolvedThreadIds).toEqual([]);
  }

  const badCanonical = buildErrorRemediation('repoMismatch', 'bad/repo; id');
  expect(badCanonical.suggestedCommand).toBe('reviewlatch status <PR> --repo <OWNER/REPO> --config <CONFIG> --json');
  expect(badCanonical.safeNextAction).not.toContain('id');
});
