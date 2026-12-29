/* 檔案用途：驗證 Node.js 與 Bun 雙執行環境與 npm/npx 打包相容性；所在層：整合相容測試；主要關聯：src/bin.ts、src/cli.ts、scripts/build-npm.mjs、package.json。 */
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { beforeAll, expect, test } from 'bun:test';

let buildResult: ReturnType<typeof spawnSync>;

beforeAll(() => {
  buildResult = spawnSync('bun', ['run', 'build'], { encoding: 'utf8' });
});

test('bun run build emits executable Node ESM dist artifacts without __require.main', () => {
  expect(buildResult.status).toBe(0);
  const cli = readFileSync('dist/cli.mjs', 'utf8');
  expect(cli.startsWith('#!/usr/bin/env node\n')).toBe(true);
  expect(cli).not.toContain('__require.main');
  expect(cli).not.toContain('#!/usr/bin/env bun');
  // 檢查 POSIX 執行位元，確保 npx/bin symlink 可直接執行。
  if (process.platform !== 'win32') {
    expect((statSync('dist/cli.mjs').mode & 0o111) !== 0).toBe(true);
  }
  const index = readFileSync('dist/index.mjs', 'utf8');
  expect(index).not.toContain('__require.main');
});

test('node dist/cli.mjs runs check once on ready.json (0) and stale.json (1)', () => {
  const ready = spawnSync('node', ['dist/cli.mjs', 'check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json', '--json'], { encoding: 'utf8' });
  expect(ready.status).toBe(0);
  // 單次 JSON 解析可驗證 src/cli.ts 守衛未在打包檔中與 src/bin.ts 重複執行 main()。
  const readyLines = ready.stdout.trim().split('\n');
  expect(readyLines).toHaveLength(1);
  expect(JSON.parse(readyLines[0]!).decision.ready).toBe(true);

  const stale = spawnSync('node', ['dist/cli.mjs', 'check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/stale.json'], { encoding: 'utf8' });
  expect(stale.status).toBe(1);
});

test('node dist/cli.mjs audit-history runs offline history bundle and exits 1', () => {
  const audit = spawnSync('node', ['dist/cli.mjs', 'audit-history', '--snapshots', 'examples/history.json', '--config', 'examples/reviewlatch.json'], { encoding: 'utf8' });
  expect(audit.status).toBe(1);
});

test('node src/cli.ts runs natively via strip-types when Node supports it', () => {
  const ver = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
  const major = Number(ver.stdout.trim().split('.')[0] ?? 0);
  if (ver.status !== 0 || major < 23) return;
  const direct = spawnSync('node', ['src/cli.ts', 'check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json', '--json'], { encoding: 'utf8' });
  expect(direct.status).toBe(0);
  const lines = direct.stdout.trim().split('\n');
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!).decision.ready).toBe(true);
});

test('node dynamically imports dist/index.mjs and evaluates snapshots accurately', () => {
  const script = `
    import { readFileSync } from 'node:fs';
    import { evaluate, parsePolicy, parseSnapshot } from './dist/index.mjs';
    const policy = parsePolicy(JSON.parse(readFileSync('examples/reviewlatch.json', 'utf8')));
    const ready = parseSnapshot(JSON.parse(readFileSync('examples/ready.json', 'utf8')));
    const stale = parseSnapshot(JSON.parse(readFileSync('examples/stale.json', 'utf8')));
    console.log(JSON.stringify({ ready: evaluate(ready, policy).ready, stale: evaluate(stale, policy).ready }));
  `;
  const result = spawnSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout.trim())).toEqual({ ready: true, stale: false });
});

test('npm pack --dry-run succeeds cleanly and includes dist artifacts', () => {
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' });
  expect(pack.status).toBe(0);
  const parsed = JSON.parse(pack.stdout) as Array<{ files: Array<{ path: string }> }> | Record<string, { files: Array<{ path: string }> }>;
  const first = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  const paths = new Set(first!.files.map((f) => f.path));
  expect(paths.has('dist/cli.mjs')).toBe(true);
  expect(paths.has('dist/index.mjs')).toBe(true);
});
