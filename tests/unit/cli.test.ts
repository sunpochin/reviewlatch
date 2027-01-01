/* 檔案用途：驗證純唯讀、純英文 CLI 的離線與參數邊界；所在層：命令列測試；主要關聯：cli.ts、messages.ts。 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { main, parseArgs } from '../../src/cli.ts';
import { hasMessageKey, listMessageKeys, text, type MessageKey } from '../../src/messages.ts';
import { OperationError } from '../../src/github.ts';
import { fakeGitHub, HEAD, snapshot } from '../fixtures.ts';

const config = 'examples/reviewlatch.json';

test('offline demo runs without authentication or network and includes remediation', () => {
  const output: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--json'], () => { throw new Error('network'); }, (s) => output.push(s))).toBe(0);
  const readyJson = JSON.parse(output[0]!);
  expect(readyJson.decision.ready).toBe(true);
  expect(readyJson.remediation.code).toBe('ready');
  expect(readyJson.remediation.suggestedCommand).toContain('gh pr merge ');
  expect(readyJson.remediation.suggestedCommand).toContain(`--match-head-commit ${readyJson.snapshot.head}`);

  const staleOut: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/stale.json', '--json'], () => { throw new Error('network'); }, (s) => staleOut.push(s))).toBe(1);
  const staleJson = JSON.parse(staleOut[0]!);
  expect(staleJson.decision.ready).toBe(false);
  expect(staleJson.remediation.code).toBe('reviewMissing');
  expect(staleJson.remediation.evidenceStatus).toBe('stale');
  expect(staleJson.remediation.suggestedCommand).toContain('reviewlatch status ');
});

test('status, gate, and threads --json include aligned remediation blocks without changing exit codes', () => {
  const readyGh = fakeGitHub(snapshot());
  const statusOut: string[] = [];
  expect(main(['status', '7', '--repo', 'example/project', '--config', config, '--json'], readyGh.run, (s) => statusOut.push(s))).toBe(0);
  const statusJson = JSON.parse(statusOut[0]!);
  expect(statusJson.remediation.code).toBe('ready');
  expect(statusJson.remediation.suggestedCommand).toBe(`gh pr merge 7 --repo example/project --match-head-commit ${HEAD}`);

  const gateOut: string[] = [];
  expect(main(['gate', '7', '--repo', 'example/project', '--config', config, '--json'], readyGh.run, (s) => gateOut.push(s))).toBe(0);
  const gateJson = JSON.parse(gateOut[0]!);
  expect(gateJson.remediation.code).toBe('ready');
  expect(gateJson.remediation.suggestedCommand).toBe('reviewlatch status 7 --repo example/project --config <CONFIG> --json');

  const threadsCleanOut: string[] = [];
  expect(main(['threads', '7', '--repo', 'example/project', '--config', config, '--json'], readyGh.run, (s) => threadsCleanOut.push(s))).toBe(0);
  const threadsCleanJson = JSON.parse(threadsCleanOut[0]!);
  expect(threadsCleanJson.threads).toEqual([]);
  expect(threadsCleanJson.remediation.code).toBe('ready');
  expect(threadsCleanJson.remediation.safeNextAction).toContain('No unresolved review threads remain.');
  expect(threadsCleanJson.remediation.suggestedCommand).toBe('reviewlatch status 7 --repo example/project --config <CONFIG> --json');

  const blockedThreadsGh = fakeGitHub({
    ...snapshot(),
    threads: [{ id: 'PRRT_open_1', resolved: false, path: 'src/a.ts' }],
  });
  const threadsOpenOut: string[] = [];
  expect(main(['threads', '7', '--repo', 'example/project', '--config', config, '--json'], blockedThreadsGh.run, (s) => threadsOpenOut.push(s))).toBe(1);
  const threadsOpenJson = JSON.parse(threadsOpenOut[0]!);
  expect(threadsOpenJson.remediation.code).toBe('threads');
  expect(threadsOpenJson.remediation.unresolvedThreadIds).toEqual(['PRRT_open_1']);
});

test('outputs explicit English blocked reason for stale snapshot', () => {
  const output: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/stale.json'], () => { throw new Error('network'); }, (s) => output.push(s))).toBe(1);
  expect(output.join('\n')).toContain('Blocked.');
  expect(output.join('\n')).not.toContain('undefined');
});

test('messages table contains non-empty English strings and rejects prototype keys', () => {
  const keys = listMessageKeys();
  expect(keys.length).toBeGreaterThan(20);
  for (const key of keys) {
    const value = text(key);
    expect(typeof value).toBe('string');
    expect(value.trim().length).toBeGreaterThan(0);
    expect(value).not.toContain('undefined');
    expect(hasMessageKey(key)).toBe(true);
  }
  expect(hasMessageKey('__proto__')).toBe(false);
  expect(hasMessageKey('toString')).toBe(false);
  expect(() => text('__proto__' as MessageKey)).toThrow(RangeError);
  expect(() => text('constructor' as MessageKey)).toThrow(RangeError);
});

test('--help outputs English read-only commands without removed commands or flags', () => {
  const helpOut: string[] = [];
  expect(main(['--help'], undefined, (s) => helpOut.push(s))).toBe(0);
  const help = helpOut.join('\n');
  for (const cmd of ['check', 'status', 'threads', 'gate', 'evidence', 'audit-history']) {
    expect(help).toContain(cmd);
  }
  expect(help).toContain('gh pr merge');
  for (const removed of ['--locale', '--publish', '--execute', 'review-post', 'handoff-plan', 'merge N']) {
    expect(help).not.toContain(removed);
  }
});

test('rejects removed commands, removed flags, and trailing flags on --help with exit 2', () => {
  const removedInvocations = [
    ['merge', '7', '--repo', 'example/project', '--config', config],
    ['review-post', '--input', 'payload.json', '--repo', 'example/project'],
    ['handoff-plan', '7', '--repo', 'example/project'],
    ['check', '--config', config, '--snapshot', 'examples/ready.json', '--locale', 'zh'],
    ['status', '7', '--repo', 'example/project', '--config', config, '--execute'],
    ['gate', '7', '--repo', 'example/project', '--config', config, '--publish'],
    ['merge', '7', '--repo', 'example/project', '--config', config, '--expect-head', HEAD],
    ['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1'],
    ['threads', '7', '--repo', 'example/project', '--reply', 'Fixed'],
    ['audit-history', '--snapshots', 'examples/history.json', '--format', 'sarif'],
    ['--help', '--locale', 'en'],
    ['--help', '--json'],
  ];
  for (const argv of removedInvocations) {
    expect(() => parseArgs(argv)).toThrow();
    expect(main(argv, () => { throw new Error('network'); }, () => {})).toBe(2);
  }
});

test('rejects symlinked --config and --snapshot files and handles duplicateFlag cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-cli-'));
  try {
    const target = join(dir, 'target.json');
    const link = join(dir, 'link.json');
    writeFileSync(target, '{}');
    symlinkSync(target, link);

    expect(main(['check', '--config', link, '--snapshot', 'examples/ready.json'], () => { throw new Error('network'); }, () => {})).toBe(2);
    expect(main(['check', '--config', config, '--snapshot', link], () => { throw new Error('network'); }, () => {})).toBe(2);

    const dupOut: string[] = [];
    expect(main(['check', '--config', config, '--config', config, '--snapshot', 'examples/ready.json'], () => { throw new Error('network'); }, (s) => dupOut.push(s))).toBe(2);
    expect(dupOut.join('\n')).toContain('Duplicate flag provided');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surfaces canonical repository name on repoMismatch in text and JSON modes', () => {
  const mismatchRun = () => ({
    data: { repository: { nameWithOwner: 'new-org/new-repo', pullRequest: null } },
  });

  const textOut: string[] = [];
  expect(main(['status', '7', '--repo', 'example/project', '--config', config], mismatchRun, (s) => textOut.push(s))).toBe(2);
  expect(textOut.join('\n')).toContain(text('repoMismatch'));
  expect(textOut.join('\n')).toContain('new-org/new-repo');

  const jsonOut: string[] = [];
  expect(main(['status', '7', '--repo', 'example/project', '--config', config, '--json'], mismatchRun, (s) => jsonOut.push(s))).toBe(2);
  expect(JSON.parse(jsonOut[0]!)).toEqual({
    schemaVersion: 1,
    error: 'repoMismatch',
    detail: 'new-org/new-repo',
    remediation: {
      code: 'repoMismatch',
      retryable: false,
      evidenceStatus: 'unavailable',
      safeNextAction: 'Update --repo to the canonical repository new-org/new-repo returned by GitHub, then rerun ReviewLatch.',
      suggestedCommand: 'reviewlatch status <PR> --repo new-org/new-repo --config <CONFIG> --json',
      failingChecks: [],
      unresolvedThreadIds: [],
    },
  });

  const invalidOut: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--locale', 'zh', '--json'], mismatchRun, (s) => invalidOut.push(s))).toBe(2);
  const invalidJson = JSON.parse(invalidOut[0]!);
  expect(invalidJson.error).toBe('invalid');
  expect(invalidJson.remediation.code).toBe('invalid');
  expect(invalidJson.remediation.retryable).toBe(false);
  expect(invalidJson.remediation.suggestedCommand).toBe('reviewlatch --help');

  for (const [throwErr, code, retryable, evidenceStatus] of [
    [new OperationError('github'), 'github', true, 'unavailable'],
    [new OperationError('changed'), 'changed', true, 'stale'],
    [new Error('boom'), 'error', false, 'unavailable'],
  ] as const) {
    const out: string[] = [];
    expect(main(['status', '7', '--repo', 'example/project', '--config', config, '--json'], () => { throw throwErr; }, (s) => out.push(s))).toBe(2);
    const parsed = JSON.parse(out[0]!);
    expect(parsed.error).toBe(code);
    expect(parsed.remediation.code).toBe(code);
    expect(parsed.remediation.retryable).toBe(retryable);
    expect(parsed.remediation.evidenceStatus).toBe(evidenceStatus);
  }
});
