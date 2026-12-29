/* 檔案用途：驗證 CLI 的離線、權限、多語系與審查寫入邊界；所在層：命令列測試；主要關聯：cli.ts。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { main, parseArgs } from '../../src/cli.ts';
import { detectLocale, listMessageKeys, SUPPORTED_LOCALES, text } from '../../src/i18n.ts';
import { BASE, fakeGitHub, HEAD } from '../fixtures.ts';

const config = 'examples/reviewlatch.json';

test('offline demo runs without authentication or network', () => {
  const output: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--json'], () => { throw new Error('network'); }, (s) => output.push(s))).toBe(0);
  expect(JSON.parse(output[0]!).decision.ready).toBe(true);
});

test.each(['en', 'zh', 'id', 'ja', 'ko', 'es'] as const)('outputs an explicit blocked example in %s', (locale) => {
  const output: string[] = [];
  expect(main(['check', '--config', config, '--snapshot', 'examples/stale.json', '--locale', locale], undefined, (s) => output.push(s))).toBe(1);
  expect(output.join('\n')).not.toContain('undefined');
});

test('detectLocale and CLI --locale support en, zh, id, ja, ko, es and reject invalid locales', () => {
  expect(detectLocale('ja_JP.UTF-8')).toBe('ja');
  expect(detectLocale('ja-JP')).toBe('ja');
  expect(detectLocale('ko_KR.UTF-8')).toBe('ko');
  expect(detectLocale('ko-KR')).toBe('ko');
  expect(detectLocale('es_ES.UTF-8')).toBe('es');
  expect(detectLocale('es-419')).toBe('es');
  expect(detectLocale('jafake')).toBe('en');
  expect(detectLocale('kofake')).toBe('en');
  expect(detectLocale('esfake')).toBe('en');

  for (const locale of SUPPORTED_LOCALES) {
    const helpOut: string[] = [];
    expect(main(['--help', '--locale', locale], undefined, (s) => helpOut.push(s))).toBe(0);
    expect(helpOut.join('\n')).toContain('ReviewLatch');
    expect(helpOut.join('\n')).toContain('--locale en|zh|id|ja|ko|es');
    expect(helpOut.join('\n')).not.toContain('undefined');

    for (const key of listMessageKeys()) {
      const value = text(key, locale);
      expect(typeof value).toBe('string');
      expect(value.trim().length).toBeGreaterThan(0);
      expect(value).not.toContain('undefined');
    }
  }

  for (const [langEnv, expected] of [
    ['ja_JP.UTF-8', 'ja'],
    ['ko_KR.UTF-8', 'ko'],
    ['es_ES.UTF-8', 'es'],
  ] as const) {
    const saved = { LC_ALL: process.env.LC_ALL, LC_MESSAGES: process.env.LC_MESSAGES, LANG: process.env.LANG };
    try {
      // 清除更高優先權的環境變數，確保 CLI 直接讀到 LANG。
      delete process.env.LC_ALL;
      delete process.env.LC_MESSAGES;
      process.env.LANG = langEnv;
      const out: string[] = [];
      expect(main(['check', '--config', config, '--snapshot', 'examples/stale.json'], undefined, (s) => out.push(s))).toBe(1);
      expect(out.join('\n')).toContain(text('blocked', expected));
      expect(out.join('\n')).not.toContain('undefined');
    } finally {
      if (saved.LC_ALL === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = saved.LC_ALL;
      if (saved.LC_MESSAGES === undefined) delete process.env.LC_MESSAGES; else process.env.LC_MESSAGES = saved.LC_MESSAGES;
      if (saved.LANG === undefined) delete process.env.LANG; else process.env.LANG = saved.LANG;
    }
  }

  expect(main(['check', '--config', config, '--snapshot', 'examples/ready.json', '--locale', 'fr'], undefined, () => {})).toBe(2);
  expect(() => parseArgs(['--help', '--locale', 'fr'])).toThrow();
  expect(() => parseArgs(['--help', '--locale', 'ja_JP'])).toThrow();
  expect(() => parseArgs(['--help', '--locale', 'jp'])).toThrow();
  expect(() => parseArgs(['--help', '--locale', 'kr'])).toThrow();
});

test('rejects mutation flags on read-only commands', () => {
  expect(() => parseArgs(['status', '7', '--repo', 'example/project', '--config', config, '--execute'])).toThrow();
  expect(() => parseArgs(['threads', '7', '--repo', 'example/project', '--config', config, '--execute'])).toThrow();
  expect(() => parseArgs(['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1', '--reply-ids', 'PRRT_2', '--execute'])).toThrow();
  expect(() => parseArgs(['check', '--config', config, '--snapshot', 'examples/ready.json', '--publish'])).toThrow();
});

test('publishing invalidates an older green status before collecting evidence', () => {
  const fake = fakeGitHub(); const output: string[] = [];
  const run = (args: string[]) => {
    if (args[0]!.includes('/reviews?')) throw new Error('private error detail');
    return fake.run(args);
  };
  expect(main(['gate', '7', '--repo', 'example/project', '--config', config, '--publish', '--json'], run, (s) => output.push(s))).toBe(2);
  expect(fake.calls.filter((a) => a.includes('POST'))).toHaveLength(1);
  expect(fake.calls.find((a) => a.includes('POST'))).toContain('state=pending');
  expect(output.join('')).not.toContain('private error detail');
});

test('review-post supports dry-run and execute modes via CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-review-post-'));
  try {
    const payloadFile = join(dir, 'payload.json');
    writeFileSync(
      payloadFile,
      JSON.stringify({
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
      }),
    );

    const dryOut: string[] = [];
    expect(
      main(
        ['review-post', '--input', payloadFile, '--repo', 'example/project', '--json'],
        () => { throw new Error('dry-run should not call GitHub'); },
        (s) => dryOut.push(s),
      ),
    ).toBe(0);
    expect(JSON.parse(dryOut[0]!).dryRun).toBe(true);

    const execOut: string[] = [];
    expect(
      main(
        ['review-post', '--input', payloadFile, '--repo', 'example/project', '--execute', '--json'],
        () => ({ html_url: 'https://github.com/example/project/pull/7#issuecomment-1' }),
        (s) => execOut.push(s),
      ),
    ).toBe(0);
    const parsed = JSON.parse(execOut[0]!);
    expect(parsed.dryRun).toBe(false);
    expect(parsed.decision.action).toBe('clean');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('threads --resolve --reply supports dry-run and execute modes via CLI', () => {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'graphql' && (args.find((a) => a.startsWith('query=')) ?? '').includes('reviewThreads(')) {
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ id: 'PRRT_1', isResolved: false, isOutdated: false, path: 'src/a.ts', line: 5, comments: { nodes: [{ databaseId: 101 }] } }],
              },
            },
          },
        },
      };
    }
    if (args[0] === 'graphql') return { data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: true } } } };
    if (args[0]!.includes('/comments/101/replies')) return { html_url: 'https://github.com/example/project/pull/7#reply-1' };
    throw new Error(`Unexpected call: ${args.join(' ')}`);
  };

  const dryOut: string[] = [];
  expect(
    main(['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1', '--reply', 'Fixed', '--json'], run, (s) => dryOut.push(s)),
  ).toBe(0);
  expect(JSON.parse(dryOut[0]!).dryRun).toBe(true);
  expect(calls).toHaveLength(1);

  const execOut: string[] = [];
  expect(
    main(['threads', '7', '--repo', 'example/project', '--resolve', 'PRRT_1', '--reply', 'Fixed', '--execute', '--json'], run, (s) => execOut.push(s)),
  ).toBe(0);
  const res = JSON.parse(execOut[0]!);
  expect(res.dryRun).toBe(false);
  expect(res.resolved).toEqual(['PRRT_1']);
  expect(res.replied).toHaveLength(1);
});
