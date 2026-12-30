/* 檔案用途：驗證純唯讀、純英文 CLI 的離線與參數邊界；所在層：命令列測試；主要關聯：cli.ts、messages.ts。 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { main, parseArgs } from '../../src/cli.ts';
import { hasMessageKey, listMessageKeys, text, type MessageKey } from '../../src/messages.ts';
import { markdownCell, markdownHistory } from '../../src/markdown.ts';
import { auditHistory } from '../../src/history.ts';
import { fakeGitHub, HEAD } from '../fixtures.ts';

const config = 'examples/reviewlatch.json';

test('offline demo runs without authentication or network', () => {
  const output: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--json'], () => { throw new Error('network'); }, (s) => output.push(s))).toBe(0);
  expect(JSON.parse(output[0]!).decision.ready).toBe(true);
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
  for (const cmd of ['check', 'status', 'threads', 'gate', 'audit-history']) {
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

test('Markdown summary escapes untrusted text and strips controls', () => {
  const value = markdownCell('|<img>`\n![x](https://example.invalid)\u202e\x1b\x7f');
  expect(value).toContain('&#124;&#60;img&#62;&#96; ');
  for (const bad of ['|', '<', '>', '`', '\n', '\u202e', '\x1b', '\x7f', 'https:']) expect(value).not.toContain(bad);
});

test('Markdown empty history and English headers', () => {
  const output = markdownHistory(auditHistory([], null));
  expect(output).toContain('Field');
  expect(output).toContain('No merged pull requests found to audit');
  expect(output).toContain('| --- | --- |');
});

test('CLI Markdown status preserves ready/blocked and argument error exit codes', () => {
  const out: string[] = [];
  const write = (s: string) => out.push(s);
  const args = ['check', '--config', config, '--format', 'markdown', '--snapshot'];
  expect(main([...args, 'examples/ready.json'], undefined, write)).toBe(0);
  expect(out.at(-1)).toContain('Ready for the requested operation');
  expect(main([...args, 'examples/stale.json'], undefined, write)).toBe(1);
  expect(out.at(-1)).toContain('Blocked');
  expect(main([...args, 'examples/ready.json', '--json'], undefined, write)).toBe(2);
  expect(JSON.parse(out.at(-1)!).error).toBe('invalid');
  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--format', 'xml'], undefined, write)).toBe(2);
});

test('CLI Markdown supports status, gate and audit-history without changing outcomes', () => {
  const outputs: string[] = [];
  const write = (s: string) => outputs.push(s);
  for (const command of ['status', 'gate']) {
    const args = [command, '7', '--repo', 'example/project', '--config', config];
    const baseline = main(args, fakeGitHub().run, write);
    expect(main([...args, '--format', 'markdown'], fakeGitHub().run, write)).toBe(baseline);
    expect(outputs.at(-1)).toContain('| Field | Value |');
  }
  const args = ['audit-history', '--snapshots', 'examples/history.json', '--config', config];
  const baseline = main(args, undefined, write);
  expect(main([...args, '--format', 'markdown'], undefined, write)).toBe(baseline);
  expect(outputs.at(-1)).toContain('| Field | Value |');
});
