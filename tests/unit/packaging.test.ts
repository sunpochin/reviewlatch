/*
檔案用途：驗證零依賴 Node.js/Bun 打包產物與 GitHub Actions Marketplace 中繼資料；所在層：整合與打包測試。
主要關聯：src/bin.ts、src/cli.ts、src/index.ts、package.json、action.yml。
*/
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');

test('zero-dependency Node ESM bundle runs CLI and pure API without Bun runtime', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'rl-pkg-'));
  try {
    const cliOut = join(outDir, 'cli.mjs');
    const libOut = join(outDir, 'index.mjs');

    const buildCli = spawnSync('bun', ['build', 'src/bin.ts', '--target=node', '--outfile', cliOut], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(buildCli.status).toBe(0);

    const buildLib = spawnSync('bun', ['build', 'src/index.ts', '--target=node', '--outfile', libOut], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(buildLib.status).toBe(0);

    // 驗證三語說明皆可由純 Node.js 執行，不應觸發 __require.main 或 Bun.* 例外。
    for (const locale of ['en', 'zh', 'id'] as const) {
      const help = spawnSync('node', [cliOut, '--help', '--locale', locale], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect(help.status).toBe(0);
      expect(help.stderr).toBe('');
      expect(help.stdout).toContain('audit-history');
    }

    const ready = spawnSync('node', [cliOut, 'check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(ready.status).toBe(0);
    expect(ready.stdout).toContain('Ready for the requested operation.');

    const stale = spawnSync('node', [cliOut, 'check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/stale.json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(stale.status).toBe(1);

    const audit = spawnSync('node', [cliOut, 'audit-history', '--snapshots', 'examples/history.json', '--config', 'examples/reviewlatch.json', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(audit.status).toBe(1);
    const parsedAudit = JSON.parse(audit.stdout);
    expect(parsedAudit.schemaVersion).toBe(1);
    expect(parsedAudit.summary.riskyMerged).toBe(3);

    // 驗證 Node ESM 可直接 import dist/index.mjs 並呼叫純決策函式。
    const libCheck = spawnSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `import * as rl from ${JSON.stringify(`file://${libOut}`)};
         import { readFileSync } from 'node:fs';
         const pol = rl.parsePolicy(JSON.parse(readFileSync('examples/reviewlatch.json', 'utf8')));
         const snap = rl.parseSnapshot(JSON.parse(readFileSync('examples/ready.json', 'utf8')));
         const dec = rl.evaluate(snap, pol, { purpose: 'merge' });
         if (!dec.ready) process.exit(1);
         const hist = rl.parseHistoryBundle(JSON.parse(readFileSync('examples/history.json', 'utf8')));
         const rep = rl.auditHistory(hist, pol);
         if (rep.summary.riskyMerged !== 3) process.exit(1);`,
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
    expect(libCheck.stderr).toBe('');
    expect(libCheck.status).toBe(0);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('action.yml and package.json expose GitHub Actions Marketplace and npm bin/exports contracts', () => {
  const action = readFileSync(join(ROOT, 'action.yml'), 'utf8');
  expect(action).toContain('author: sunpochin');
  expect(action).toContain('branding:');
  expect(action).toMatch(/^\s+icon:\s*shield/m);
  expect(action).toMatch(/^\s+color:\s*blue/m);

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    bin?: Record<string, string>;
    exports?: { '.'?: Record<string, string> };
    scripts?: Record<string, string>;
    engines?: Record<string, string>;
  };
  expect(pkg.bin?.reviewlatch).toBe('./dist/cli.mjs');
  expect(pkg.exports?.['.']?.bun).toBe('./src/index.ts');
  expect(pkg.exports?.['.']?.import).toBe('./dist/index.mjs');
  expect(pkg.scripts?.prepack).toBe('bun run build');
  expect(pkg.engines?.node).toBe('>=18.0.0');
  expect(pkg.engines?.bun).toBe('>=1.4.2');
});
