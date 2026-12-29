/*
檔案用途：驗證唯讀背景熵減腳本之指標漂移、相對連結、目錄穿越防護、導覽標頭與真實倉庫相容性；所在層：單元與契約測試。
主要關聯：scripts/garden-check.mjs、.github/workflows/gardening.yml、README.md、README.zh-TW.md、docs/adversarial-benchmark.md。
*/
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test } from 'bun:test';
import { detectLocale, extractCommandContexts, extractMarkdownLinks, formatHumanReport, main, maskMarkdownInternal, runGardenCheck, SUPPORTED_LOCALES } from '../../scripts/garden-check.mjs';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const GARDEN_SCRIPT = resolve(REPO_ROOT, 'scripts/garden-check.mjs');

function writeFixture(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

// 建立最小且完整對應本倉庫契約的合成工作樹，供各項漂移情境做單點突變驗證。
function createCleanSyntheticRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'rl-garden-'));

  writeFixture(
    root,
    'docs/adversarial-benchmark.md',
    [
      '<!-- 檔案用途：合成對抗基準報告；所在層：安全基準文件；主要關聯：README.md。 -->',
      '# Adversarial Benchmark Report',
      '',
      '- Wave 4 — Full regression result: **326/326** adversarial & benign control cases pass.',
      '- Wave 5 — Result: **374/374** benchmark cases pass (**100.0% recall, 0% false positives**).',
      '',
      '## Verification',
      '',
      '- `bun run test` -> `499 pass, 0 fail` (including `374` cases in `tests/unit/adversarial-benchmark.test.ts`).',
    ].join('\n'),
  );

  writeFixture(
    root,
    'docs/security.md',
    [
      '<!-- 檔案用途：合成安全邊界說明；所在層：安全文件；主要關聯：README.md。 -->',
      '# Security Model',
      '',
      'See [benchmark](adversarial-benchmark.md#verification) and [root README](../README.md).',
    ].join('\n'),
  );

  writeFixture(
    root,
    'README.md',
    [
      '<!-- 檔案用途：合成英文專案入口；所在層：根目錄；主要關聯：README.zh-TW.md、docs/adversarial-benchmark.md。 -->',
      '# Synthetic Repo',
      '',
      '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-374%2F374%20pass%20(0%25%20FP)-10b981?style=flat-square)',
      '',
      '[繁體中文](README.zh-TW.md) · [Security](docs/security.md) · [Benchmark](docs/adversarial-benchmark.md) · [Jump](#hardened-against-374-adversarial--control-cases)',
      '',
      '## Hardened Against 374 Adversarial & Control Cases',
      '',
      'Hardened across Round 1 (249 cases), Round 2 (306 cases), and **326/326** after Round 3/4 regressions, through Round 5 up to **374/374 passing adversarial and benign control cases**.',
    ].join('\n'),
  );

  writeFixture(
    root,
    'README.zh-TW.md',
    [
      '<!-- 檔案用途：合成繁中專案入口；所在層：根目錄；主要關聯：README.md、docs/adversarial-benchmark.md。 -->',
      '# 合成專案',
      '',
      '[English](README.md) · [紅藍對抗報告](docs/adversarial-benchmark.md) · [外部連結](https://github.com/example/project)',
      '',
      '## 經過 374 題紅藍對抗與良性對照淬鍊',
      '',
      '從第 1 輪 249 題、第 2 輪 306 題、第 3/4 輪審查回歸的 326/326，一路修補至 **374/374 全數通過**。',
    ].join('\n'),
  );

  writeFixture(
    root,
    'src/sample.ts',
    [
      '/* 檔案用途：合成純函式模組；所在層：核心；主要關聯：README.md。 */',
      'export const READY = true;',
    ].join('\n'),
  );

  writeFixture(
    root,
    'scripts/helper.mjs',
    [
      '#!/usr/bin/env node',
      '/* 檔案用途：合成輔助腳本；所在層：維護腳本；主要關聯：src/sample.ts。 */',
      'export const VERSION = 1;',
    ].join('\n'),
  );

  writeFixture(
    root,
    'tests/unit/adversarial-benchmark.test.ts',
    [
      '/* 檔案用途：合成對抗基準測試樁；所在層：單元測試；主要關聯：docs/adversarial-benchmark.md。 */',
      'import { test } from "bun:test";',
      'test("synthetic benchmark case", () => {});',
    ].join('\n'),
  );

  writeFixture(root, 'LICENSE', 'MIT License\n\nCopyright (c) 2026 Example\n');
  writeFixture(root, 'package.json', '{\n  "name": "synthetic-fixture",\n  "private": true\n}\n');

  return root;
}

test('clean synthetic repository passes with zero findings in both API and CLI JSON modes', () => {
  const dir = createCleanSyntheticRepo();
  try {
    const report = runGardenCheck(dir);
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.checked.authoritativeBenchmarkTotal).toBe(374);

    let out = '';
    let err = '';
    const code = main(['--root', dir, '--json'], (s: string) => { out += s; }, (s: string) => { err += s; });
    expect(code).toBe(0);
    expect(err).toBe('');
    const parsed: unknown = JSON.parse(out);
    expect(typeof parsed === 'object' && parsed !== null && 'ok' in parsed && parsed.ok === true).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flags stale README badge, English/Chinese headings, and unqualified headline ratios while allowing Round 1-4 history', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：合成英文專案入口；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
        '# Synthetic Repo',
        '',
        '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-326%2F326%20pass%20(0%25%20FP)-10b981?style=flat-square)',
        '',
        '## Hardened Against 326 Adversarial & Control Cases',
        '',
        'From Round 1 (249 cases) and Round 2 (306 cases) up to **326/326 passing adversarial and benign control cases**.',
      ].join('\n'),
    );

    writeFixture(
      dir,
      'README.zh-TW.md',
      [
        '<!-- 檔案用途：合成繁中專案入口；所在層：根目錄；主要關聯：README.md。 -->',
        '# 合成專案',
        '',
        '## 經過 326 題紅藍對抗與良性對照淬鍊',
        '',
        '從第 1 輪 249 題與第 2 輪 306 題，一路修補至 **326/326 全數通過**。',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const driftFindings = report.findings.filter((f: { code: string }) => f.code === 'BENCHMARK_COUNT_DRIFT');
    expect(driftFindings.length).toBeGreaterThanOrEqual(5);
    for (const f of driftFindings) {
      expect(f.remediation.length).toBeGreaterThan(10);
      expect(f.line).toBeGreaterThanOrEqual(1);
    }

    let humanOut = '';
    const exitCode = main(['--root', dir, '--locale', 'en'], (s: string) => { humanOut += s; }, () => {});
    expect(exitCode).toBe(1);
    expect(humanOut).toContain('[BENCHMARK_COUNT_DRIFT]');
    expect(humanOut).toContain('Remediation:');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed when latest benchmark wave is not a 100% pass or when README has badge without benchmark heading', () => {
  const dir = createCleanSyntheticRepo();
  try {
    // 若最新一輪為 380/382（非 100% 通過），不得退回上一輪 374/374 靜默放行。
    writeFixture(
      dir,
      'docs/adversarial-benchmark.md',
      [
        '<!-- 檔案用途：合成對抗基準報告；所在層：安全基準文件；主要關聯：README.md。 -->',
        '# Adversarial Benchmark Report',
        '- Wave 5 — Result: **374/374** benchmark cases pass.',
        '- Wave 6 — Result: **380/382** benchmark cases pass (2 regressions pending).',
        '- `bun run test` -> (including `382` cases in `tests/unit/adversarial-benchmark.test.ts`).',
      ].join('\n'),
    );

    // 同時移除 README.md 的基準標題但保留徽章，確認缺少標題也會被攔截。
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：合成英文專案入口；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
        '# Synthetic Repo',
        '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-374%2F374%20pass%20(0%25%20FP)-10b981?style=flat-square)',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    expect(report.checked.authoritativeBenchmarkTotal).toBe(382);

    const benchDrift = report.findings.filter(
      (f: { code: string; path: string }) => f.code === 'BENCHMARK_COUNT_DRIFT' && f.path === 'docs/adversarial-benchmark.md',
    );
    expect(benchDrift.length).toBe(1);
    expect(benchDrift[0]?.message).toContain('380/382');

    const readmeDrift = report.findings.filter(
      (f: { code: string; path: string }) => f.code === 'BENCHMARK_COUNT_DRIFT' && f.path === 'README.md',
    );
    expect(readmeDrift.some((f: { message: string }) => f.message.includes('without a matching benchmark section heading'))).toBe(true);
    expect(readmeDrift.some((f: { message: string }) => f.message.includes('374/374'))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detects orphan/contradictory doc metrics, empty benchmark suites, and stale empirical JSON ratios', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'docs/adversarial-benchmark.md',
      [
        '<!-- 檔案用途：合成對抗基準報告；所在層：安全基準文件；主要關聯：README.md。 -->',
        '# Adversarial Report',
        '- Wave 5 — Result: **374/374** benchmark cases pass.',
        '- `bun run test` -> (including `326` cases in `tests/unit/adversarial-benchmark.test.ts`).',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'tests/unit/adversarial-benchmark.test.ts',
      [
        '/* 檔案用途：合成對抗測試；所在層：單元測試；主要關聯：docs/adversarial-benchmark.md。 */',
        '// test("commented out should not count", () => {});',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/data/empirical-150-summary.json',
      JSON.stringify({
        studyScope: { totalMergedPrs: 3000 },
        aggregate: {
          flaggedExcludingChecks: 1800,
          cleanExcludingChecks: 1200,
          flaggedMerged: 2600,
          cleanMerged: 400,
          unresolvedThreadsPrs: 300,
          approvedWithUnresolvedThreads: 120,
        },
      }),
    );
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：合成英文專案入口；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
        '# Synthetic Repo',
        '',
        '> - **57.7%** (1,720 / 2,980) had gaps; see [report](docs/empirical-150-audit.md).',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/empirical-150-audit.md',
      '<!-- 檔案用途：合成實證報告；所在層：研究文件；主要關聯：README.md。 -->\n# Empirical\n',
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const orphanFindings = report.findings.filter((f: { code: string }) => f.code === 'ORPHAN_DOC_METRIC');
    expect(orphanFindings.map((f: { path: string }) => f.path)).toEqual([
      'README.md',
      'docs/adversarial-benchmark.md',
      'tests/unit/adversarial-benchmark.test.ts',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detects broken relative links and blocks path traversal escaping --root', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'docs/links.md',
      [
        '<!-- 檔案用途：合成連結測試文件；所在層：技術文件；主要關聯：README.md。 -->',
        '# Link Matrix',
        '',
        '- Valid sibling: [security](security.md#top)',
        '- Missing doc: [ghost](missing-guide.md)',
        '- Missing image: <img src="../assets/missing.svg" alt="missing" />',
        '- Parent escape: [escape](../../etc/passwd)',
        '- Absolute path: [abs](/etc/hosts)',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const broken = report.findings.filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/links.md');
    const traversal = report.findings.filter((f: { code: string; path: string }) => f.code === 'LINK_PATH_TRAVERSAL' && f.path === 'docs/links.md');
    expect(broken.map((f: { line: number }) => f.line)).toEqual([5, 6]);
    expect(traversal.map((f: { line: number }) => f.line)).toEqual([7, 8]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handles CommonMark edge cases: empty frontmatter, HTML-commented fences, quoted/list fences, nested links, escaped !, data-src, mid-line <!--, and O(n) ratio clauses', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(dir, 'docs/foo(1).md', '<!-- 檔案用途：含括號檔名測試；所在層：文件；主要關聯：README.md。 -->\n# Paren\n');
    writeFixture(
      dir,
      'docs/commonmark-edges.md',
      [
        '---',
        '---',
        '<!-- 檔案用途：驗證空 frontmatter 與 CommonMark 邊界；所在層：測試文件；主要關聯：README.md。 -->',
        '# CommonMark Edges',
        '',
        '<!--',
        '```markdown',
        '-->',
        '',
        '> ```sh',
        '> [quoted-fence-ignored](nonexistent-quoted.md)',
        '> ```',
        '',
        '10. List item with indented fence:',
        '    ```markdown',
        '    [list-fence-ignored](nonexistent-list.md)',
        '    ```',
        '',
        'Escaped punctuation target: [paren](foo\\(1\\).md) and protocol-relative [cdn](//cdn.example.com/lib.js) and [vscode](vscode://file/test).',
        'Data attribute ignored: <img data-src="nonexistent-lazy.png" src="foo(1).md" />',
        'Paragraph line one',
        '[Note]: mid-paragraph colon is not a link reference definition',
        '',
        '[valid-ref]: security.md',
        '[bad-ref]: missing-ref.md',
        '',
        'Escaped bang is still a link: \\![bang-link](missing-bang.md)',
        'Nested image link checks both: [![logo](missing-inner.svg)](missing-outer.md)',
        'Mid-line unclosed comment <!-- does not swallow subsequent lines!',
        'After mid-line unclosed comment: [still-checked](missing-after-comment.md)',
        '',
        '---',
      ].join('\n'),
    );

    // 確認大量重複 `99/99` 字串在無回溯條件下能於毫秒內線性完成，且真正進入 checkReadmeBenchmarkClaims 驗證。
    const repeatedRatios = Array.from({ length: 400 }, () => '99/99').join(' ');
    const startMs = performance.now();
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：合成 README 基準段落；所在層：測試文件；主要關聯：docs/adversarial-benchmark.md。 -->',
        '# ReviewLatch',
        '',
        '## Hardened Against 374 Adversarial Cases',
        `374/374 passing adversarial cases. ${repeatedRatios}`,
        '',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(500);
    expect(report.ok).toBe(false);
    expect(
      report.findings.filter((f: { code: string; path: string }) => f.code === 'BENCHMARK_COUNT_DRIFT' && f.path === 'README.md').length,
    ).toBe(400);

    const brokenLines = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/commonmark-edges.md')
      .map((f: { message: string }) => f.message);

    expect(brokenLines.some((m: string) => m.includes('missing-ref.md'))).toBe(true);
    expect(brokenLines.some((m: string) => m.includes('missing-bang.md'))).toBe(true);
    expect(brokenLines.some((m: string) => m.includes('missing-inner.svg'))).toBe(true);
    expect(brokenLines.some((m: string) => m.includes('missing-outer.md'))).toBe(true);
    expect(brokenLines.some((m: string) => m.includes('missing-after-comment.md'))).toBe(true);
    expect(brokenLines.some((m: string) => m.includes('nonexistent-quoted.md'))).toBe(false);
    expect(brokenLines.some((m: string) => m.includes('nonexistent-list.md'))).toBe(false);
    expect(brokenLines.some((m: string) => m.includes('nonexistent-lazy.png'))).toBe(false);
    expect(brokenLines.some((m: string) => m.includes('mid-paragraph'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores pseudo-links inside fenced code blocks, multi-backtick code spans, and HTML comments', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'docs/code-examples.md',
      [
        '<!-- 檔案用途：驗證程式碼區塊與行內反引號不誤報假連結；所在層：測試文件；主要關聯：README.md。 -->',
        '# Code Examples',
        '',
        'Inline single-tick `[not-a-link](nonexistent-1.md)` and double-tick ``[still-code](`nonexistent-2.md`)``.',
        'Inline unclosed comment token inside backticks `<!-- unclosed` must not swallow real prose!',
        '',
        '<!-- [commented-out](nonexistent-comment.md) -->',
        '',
        '```markdown',
        '[fenced-example](nonexistent-3.md)',
        '<img src="nonexistent-4.png" />',
        '```',
        '',
        '~~~sh',
        '# [tilde-fenced](nonexistent-5.md)',
        '~~~',
        '',
        'Escaped bracket \\[escaped](nonexistent-6.md) and pure anchor [top](#code-examples) and [mail](mailto:security@example.com).',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detects missing navigation headers on .md/.ts/.mjs while exempting JSON, LICENSE, and YAML frontmatter skills', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(dir, 'src/no-header.ts', 'export const x = 42;\n');
    writeFixture(dir, 'scripts/no-header.mjs', 'export const y = 42;\n');
    writeFixture(dir, 'docs/no-header.md', '# Missing Header\n');
    writeFixture(
      dir,
      'integrations/skill/SKILL.md',
      [
        '---',
        'name: sample-skill',
        'description: frontmatter before navigation header',
        '---',
        '',
        '<!-- 檔案用途：驗證 YAML frontmatter 後方的導覽標頭；所在層：外掛技能；主要關聯：README.md。 -->',
        '# Sample Skill',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const missingPaths = report.findings
      .filter((f: { code: string }) => f.code === 'MISSING_NAVIGATION_HEADER')
      .map((f: { path: string }) => f.path);
    expect(missingPaths).toEqual(['docs/no-header.md', 'scripts/no-header.mjs', 'src/no-header.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supports all 6 CLI locales (en, zh, id, ja, ko, es), auto-detects locale boundaries, and rejects invalid --locale', () => {
  expect(detectLocale('zh_TW.UTF-8')).toBe('zh');
  expect(detectLocale('id-ID')).toBe('id');
  expect(detectLocale('ja_JP.UTF-8')).toBe('ja');
  expect(detectLocale('ko_KR.UTF-8')).toBe('ko');
  expect(detectLocale('es_ES.UTF-8')).toBe('es');
  expect(detectLocale('zhfake')).toBe('en');

  const dir = createCleanSyntheticRepo();
  try {
    for (const locale of SUPPORTED_LOCALES) {
      let helpOut = '';
      expect(main(['--help', '--locale', locale], (s: string) => { helpOut += s; }, () => {})).toBe(0);
      expect(helpOut).toContain('garden-check.mjs');
      expect(helpOut).not.toContain('undefined');

      let passOut = '';
      expect(main(['--root', dir, '--locale', locale], (s: string) => { passOut += s; }, () => {})).toBe(0);
      expect(passOut).toContain('374/374');
      expect(passOut).not.toContain('undefined');
    }

    writeFixture(dir, 'src/missing-header.ts', 'export const z = 1;\n');
    for (const locale of SUPPORTED_LOCALES) {
      let failOut = '';
      expect(main(['--root', dir, '--locale', locale], (s: string) => { failOut += s; }, () => {})).toBe(1);
      expect(failOut).toContain('[MISSING_NAVIGATION_HEADER]');
      expect(failOut).not.toContain('undefined');
    }

    expect(main(['--locale', 'fr'], () => {}, () => {})).toBe(2);
    expect(main(['--locale', 'en', '--locale', 'zh'], () => {}, () => {})).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skips symbolic links during traversal, blocks symlink link traversal, and rejects invalid CLI flags with exit 2', () => {
  const dir = createCleanSyntheticRepo();
  const outsideDir = mkdtempSync(join(tmpdir(), 'rl-outside-'));
  try {
    writeFileSync(join(outsideDir, 'secret.ts'), 'export const leaked = true;\n', 'utf8');
    // 工作樹內的 symlink 檔案與 symlink 目錄應被安全跳過，不會觸發 MISSING_NAVIGATION_HEADER 或外部讀取。
    symlinkSync(join(outsideDir, 'secret.ts'), join(dir, 'src/linked-secret.ts'));
    symlinkSync(outsideDir, join(dir, 'linked-outside-dir'));

    const cleanReport = runGardenCheck(dir);
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.checked.skippedSymlinks).toBe(2);

    // 若 Markdown 相對連結指向逃逸至 --root 外部的 symlink，必須攔截為 LINK_PATH_TRAVERSAL。
    writeFixture(
      dir,
      'docs/symlink-escape.md',
      [
        '<!-- 檔案用途：驗證透過 symlink 逃逸的連結攔截；所在層：安全測試；主要關聯：README.md。 -->',
        '# Symlink Escape',
        'Bad link: [leak](../linked-outside-dir/secret.ts)',
      ].join('\n'),
    );
    const escapeReport = runGardenCheck(dir);
    expect(escapeReport.ok).toBe(false);
    expect(escapeReport.findings.some((f: { code: string }) => f.code === 'LINK_PATH_TRAVERSAL')).toBe(true);

    // Symlink 作為 --root 本身時必須直接以 exit 2 拒絕。
    const rootLink = join(outsideDir, 'root-symlink');
    symlinkSync(dir, rootLink);
    expect(main(['--root', rootLink], () => {}, () => {})).toBe(2);
    expect(main(['--unknown-flag'], () => {}, () => {})).toBe(2);
    expect(main(['--root'], () => {}, () => {})).toBe(2);
    expect(main(['--json', '--json'], () => {}, () => {})).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('real repository passes node scripts/garden-check.mjs with exit 0 and gardening.yml stays strictly read-only', () => {
  const proc = spawnSync('node', [GARDEN_SCRIPT, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  expect(proc.status).toBe(0);
  expect(proc.stderr).toBe('');
  const parsed: unknown = JSON.parse(proc.stdout);
  expect(
    typeof parsed === 'object'
      && parsed !== null
      && 'ok' in parsed
      && parsed.ok === true,
  ).toBe(true);

  const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/gardening.yml'), 'utf8');
  expect(workflow.split('\n').slice(0, 3).join('\n')).toContain('檔案用途：');
  expect(workflow).toContain('workflow_dispatch:');
  expect(workflow).toContain("cron: '0 3 * * 1'");
  expect(workflow).toContain('contents: read');
  expect(workflow).toContain('persist-credentials: false');
  expect(workflow).toContain('GITHUB_STEP_SUMMARY');
  expect(workflow).not.toMatch(/contents:\s*write/i);
  expect(workflow).not.toMatch(/pull-requests:\s*write/i);
  expect(workflow).not.toMatch(/\bgit\s+(?:commit|push)\b/i);
  expect(workflow).not.toMatch(/\bgh\s+pr\s+(?:create|merge)\b/i);
});

test('gardening.yml shell summary renderer formats clean, drifted, and backtick/pipe-containing reports safely to GITHUB_STEP_SUMMARY', () => {
  const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/gardening.yml'), 'utf8');
  const runIdx = workflow.indexOf('run: |');
  expect(runIdx).toBeGreaterThan(0);
  const rawBlock = workflow
    .slice(runIdx + 'run: |'.length)
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');

  const dir = createCleanSyntheticRepo();
  const runnerTemp = mkdtempSync(join(tmpdir(), 'rl-garden-summary-'));
  try {
    const cleanSummary = join(runnerTemp, 'summary-clean.md');
    const cleanScript = rawBlock.replace(
      'node scripts/garden-check.mjs --json',
      `node "${GARDEN_SCRIPT}" --root "${dir}" --json`,
    );
    const cleanRun = spawnSync('bash', ['-euo', 'pipefail', '-c', cleanScript], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_STEP_SUMMARY: cleanSummary },
    });
    expect(cleanRun.status).toBe(0);
    expect(readFileSync(cleanSummary, 'utf8')).toContain('CLEAN (0 findings)');

    // 製造檔名含反引號與直線的缺標頭檔案，確認 GITHUB_STEP_SUMMARY 內的反引號與表格欄位皆被安全跳脫。
    writeFixture(dir, 'src/bad`pipe|name`.ts', 'export const bad = 1;\n');
    const driftSummary = join(runnerTemp, 'summary-drift.md');
    const driftScript = rawBlock.replace(
      'node scripts/garden-check.mjs --json',
      `node "${GARDEN_SCRIPT}" --root "${dir}" --json`,
    );
    const driftRun = spawnSync('bash', ['-euo', 'pipefail', '-c', driftScript], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_STEP_SUMMARY: driftSummary },
    });
    expect(driftRun.status).toBe(1);
    const driftMd = readFileSync(driftSummary, 'utf8');
    expect(driftMd).toContain('DRIFT DETECTED');
    expect(driftMd).toContain('MISSING_NAVIGATION_HEADER');
    expect(driftMd).toContain('src/bad&#96;pipe&#124;name&#96;.ts:1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});

test('handles HTML-comment fences, indented code vs list items, 40k unmatched brackets, quoted titles, multiline HTML tags, and escaped targets', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(dir, 'docs/a(b).md', '<!-- 檔案用途：括號檔名目標；所在層：測試；主要關聯：README.md。 -->\n# Paren\n');
    writeFixture(
      dir,
      'docs/markdown-edge-cases.md',
      [
        '<!-- 檔案用途：驗證 Markdown 解析邊界與效能；所在層：單元測試；主要關聯：README.md。 -->',
        '# Edge Cases',
        '',
        '<!--',
        '```',
        '-->',
        '[after-comment-fence](missing-after-comment.md)',
        '',
        '    [indented-code-example](missing-indented-code.md)',
        '',
        '- List item',
        '    [list-continuation-link](missing-in-list.md)',
        '',
        '[![badge](https://example.org/badge.svg)](missing-outer-badge-link.md)',
        '[quoted-title](missing-quoted.md "a ( title")',
        '[escaped-target](a\\(b\\).md)',
        '<a',
        '  href="missing-multiline-html.md">Multiline</a>',
        '',
        '['.repeat(40000),
      ].join('\n'),
    );

    const startedAt = Date.now();
    const report = runGardenCheck(dir);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1500);
    expect(report.ok).toBe(false);
    const broken = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/markdown-edge-cases.md')
      .map((f: { line: number; message: string }) => ({ line: f.line, message: f.message }));

    // indented-code-example (第 9 行) 與 escaped-target (第 16 行) 皆不得誤報；多行 <a> 起始於第 17 行，其餘真實斷鏈需全數抓出。
    expect(broken.map((b) => b.line)).toEqual([7, 12, 14, 15, 17]);
    expect(broken.some((b) => b.message.includes('missing-indented-code.md'))).toBe(false);
    expect(broken.some((b) => b.message.includes('a\\(b\\).md'))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('flags regex.test() false suites, unequal latest wave counts, invalid empirical schema, I/O errors, and large piped stdout without truncation', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'tests/unit/adversarial-benchmark.test.ts',
      [
        '/* 檔案用途：假測試定義探針；所在層：單元測試；主要關聯：docs/adversarial-benchmark.md。 */',
        'const regex = /x/;',
        'const matched = regex.test("x");',
        'export { matched };',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/adversarial-benchmark.md',
      [
        '<!-- 檔案用途：矛盾波次測試報告；所在層：測試；主要關聯：README.md。 -->',
        '- Wave 5 — Result: **374/374** benchmark cases pass.',
        '- Wave 6 — Result: **374/375** benchmark cases pass.',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：合成實證驗證入口；所在層：根目錄；主要關聯：docs/empirical-150-audit.md。 -->',
        '> - **99.9%** (999 / 1,000) sample claim; see [report](docs/empirical-150-audit.md).',
      ].join('\n'),
    );
    writeFixture(dir, 'docs/empirical-150-audit.md', '<!-- 檔案用途：實證報告；所在層：文件；主要關聯：README.md。 -->\n# E\n');
    writeFixture(dir, 'docs/data/empirical-150-summary.json', '{}');

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    expect(report.findings.some((f: { message: string }) => f.message.includes('374/375'))).toBe(true);
    expect(report.findings.some((f: { path: string }) => f.path === 'docs/data/empirical-150-summary.json')).toBe(true);

    const empPath = join(dir, 'docs/data/empirical-150-summary.json');
    chmodSync(empPath, 0o000);
    const ioCode = main(['--root', dir, '--json'], () => {}, () => {});
    chmodSync(empPath, 0o644);
    expect(ioCode).toBe(2);

    const bigDir = createCleanSyntheticRepo();
    try {
      for (let i = 0; i < 220; i += 1) {
        writeFixture(bigDir, `src/missing-${String(i).padStart(3, '0')}.ts`, `export const v${i} = ${i};\n`);
      }
      const proc = spawnSync('node', [GARDEN_SCRIPT, '--root', bigDir, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      expect(proc.status).toBe(1);
      expect(proc.stdout.length).toBeGreaterThan(65536);
      const parsed: unknown = JSON.parse(proc.stdout);
      expect(typeof parsed === 'object' && parsed !== null && 'ok' in parsed && parsed.ok === false).toBe(true);
    } finally {
      rmSync(bigDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('maintains strict O(n) linear runtime against unclosed HTML tags, inline comments, ascending backticks, unclosed link parens, and backslash bombs', () => {
  const dir = createCleanSyntheticRepo();
  try {
    const ascendingTicks = Array.from({ length: 280 }, (_, idx) => '`'.repeat(idx + 1)).join(' ');
    writeFixture(
      dir,
      'docs/adversarial-linear.md',
      [
        '<!-- 檔案用途：驗證 O(n) 線性防回溯邊界；所在層：效能回歸測試；主要關聯：scripts/garden-check.mjs。 -->',
        '# Linear Time Stress Test',
        '',
        '<a '.repeat(80000),
        '',
        `x${'<!--'.repeat(60000)}`,
        '',
        ascendingTicks,
        '',
        '[a]('.repeat(60000),
        '',
        `[b](${'\\'.repeat(150000)}`,
      ].join('\n'),
    );

    const t0 = Date.now();
    const report = runGardenCheck(dir);
    const elapsedMs = Date.now() - t0;

    expect(report.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(1500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('localizes all CLI error details, finding messages, and remediations across all 6 locales and handles CommonMark edge cases', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(dir, 'docs/my file.md', '<!-- 檔案用途：含空白檔名目標；所在層：測試；主要關聯：README.md。 -->\n# Space\n');
    writeFixture(dir, 'docs/a<b.md', '<!-- 檔案用途：含小於號檔名；所在層：測試；主要關聯：README.md。 -->\n# Angle\n');
    writeFixture(
      dir,
      'docs/adversarial-benchmark.md',
      [
        '<!-- 檔案用途：合成對抗基準報告；所在層：安全基準文件；主要關聯：README.md。 -->',
        '- Wave 5 — Result: **374/374** benchmark cases pass.',
        'Active note <!-- inactive `999` cases in `tests/unit/adversarial-benchmark.test.ts` -->',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/p2-edges.md',
      [
        '<!-- 檔案用途：驗證 CommonMark 引用區塊與參考連結邊界；所在層：測試；主要關聯：README.md。 -->',
        '>     indented inside quote',
        '[outside-quote](missing-outside-quote.md)',
        '',
        '[mid-angle](a<b.md) text <br>',
        '',
        '- [ref-space]: <my file.md>',
        '- [ref-missing]: <missing ref file.md>',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const brokenMsgs = report.findings.map((f: { message: string }) => f.message);
    expect(brokenMsgs.some((m) => m.includes('missing-outside-quote.md'))).toBe(true);
    expect(brokenMsgs.some((m) => m.includes('missing ref file.md'))).toBe(true);
    expect(brokenMsgs.some((m) => m.includes('my file.md'))).toBe(false);
    expect(brokenMsgs.some((m) => m.includes('a<b.md'))).toBe(false);
    expect(brokenMsgs.some((m) => m.includes('999'))).toBe(false);

    const expectedUnknownArg: Record<string, string> = {
      en: 'Unknown argument: --bogus',
      zh: '未知的命令列參數：--bogus',
      id: 'Argumen tidak dikenal: --bogus',
      ja: '不明な引数: --bogus',
      ko: '알 수 없는 인자: --bogus',
      es: 'Argumento desconocido: --bogus',
    };
    const expectedMissingTarget: Record<string, string> = {
      en: 'does not exist',
      zh: '不存在',
      id: 'tidak ada',
      ja: '存在しません',
      ko: '존재하지 않습니다',
      es: 'no existe',
    };

    for (const locale of SUPPORTED_LOCALES) {
      let errOut = '';
      expect(main(['--locale', locale, '--bogus'], () => {}, (s: string) => { errOut += s; })).toBe(2);
      expect(errOut).toContain(expectedUnknownArg[locale]);

      let humanOut = '';
      expect(main(['--root', dir, '--locale', locale], (s: string) => { humanOut += s; }, () => {})).toBe(1);
      expect(humanOut).toContain(expectedMissingTarget[locale]);
      if (locale !== 'en') {
        expect(humanOut).not.toContain('does not exist');
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2 cross-checks documented bun run scripts, reviewlatch subcommands/flags, and action.yml inputs while exempting RFC proposals', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({
        name: 'synthetic-fixture',
        private: true,
        scripts: {
          test: 'bun test',
          demo: 'bun src/cli.ts check',
        },
      }, null, 2),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        "const VALUE_FLAGS = new Set(['--config', '--repo', '--expect-head', '--locale']);",
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        "  if (!['check', 'status', 'merge', 'audit-history'].includes(result.command)) throw new Error('cmd');",
        "  if (argv.includes('--json') || argv.includes('--execute')) return result;",
        '  return result;',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      [
        '# 檔案用途：合成 Action 定義；所在層：根目錄；主要關聯：examples/gate.yml。',
        'name: Synthetic',
        'inputs:',
        '  repository:',
        '    required: true',
        '  pull-request:',
        '    required: true',
        '  config:',
        '    required: true',
        'runs:',
        '  using: composite',
        '  steps: []',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/rfc-future-flag.md',
      [
        '<!-- 檔案用途：合成未來 RFC 提案；所在層：設計文件；主要關聯：src/cli.ts。 -->',
        '# Proposed RFC',
        'Future syntax: `reviewlatch future-subcommand --future-flag` and `bun run future:script`.',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/usage.md',
      [
        '<!-- 檔案用途：合成使用說明；所在層：文件；主要關聯：src/cli.ts。 -->',
        '# Usage',
        '',
        'Valid commands:',
        '```sh',
        'bun run test',
        'reviewlatch merge 42 --repo acme/api --config reviewlatch.json \\',
        '  --execute --expect-head 0123456789abcdef0123456789abcdef01234567',
        '```',
        '',
        'Drifted commands:',
        '```sh',
        'bun run missing:script',
        'npx reviewlatch ghost-cmd --repo acme/api',
        'bun src/cli.ts status 42 --repo acme/api --ghost-flag',
        '```',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'examples/gate.yml',
      [
        '# 檔案用途：合成 Action 範例；所在層：範例；主要關聯：action.yml。',
        'jobs:',
        '  gate:',
        '    steps:',
        '      - uses: sunpochin/reviewlatch@0123456789abcdef0123456789abcdef01234567',
        '        with:',
        '          repository: acme/api',
        '          pull-request: 1',
        '          ghost-input: true',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    expect(report.checked.commandRefsChecked).toBeGreaterThan(0);

    // RFC 提案不應被報錯，而真實文件與範例中的三類漂移皆必須被精準攔截。
    expect(report.findings.some((f: { path: string }) => f.path === 'docs/rfc-future-flag.md')).toBe(false);
    const codes = report.findings.map((f: { code: string }) => f.code);
    expect(codes).toContain('DOC_SCRIPT_DRIFT');
    expect(codes.filter((c: string) => c === 'DOC_CLI_DRIFT').length).toBe(2);
    expect(codes).toContain('DOC_ACTION_INPUT_DRIFT');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('covers escaped backticks, list-contained fences, multiline links, unquoted HTML attrs, HTML entities, masked badges, action key order, unusable sources, bun targets, prose CLI, and value-flag skipping', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(dir, 'docs/a&b.md', '<!-- 檔案用途：測試 HTML 字元參考解碼；所在層：文件；主要關聯：README.md。 -->\n# Amp\n');
    writeFixture(dir, 'scripts/helper.mjs', '/* 檔案用途：合成輔助腳本；所在層：腳本；主要關聯：package.json。 */\nexport const ok = true;\n');
    writeFixture(
      dir,
      'docs/commonmark-regressions.md',
      [
        '<!-- 檔案用途：驗證 CommonMark 與徽章／語法解析迴歸邊界；所在層：測試文件；主要關聯：README.md。 -->',
        '# CommonMark Regressions',
        '',
        'Escaped tick \\` [missing-escaped.md](missing-escaped.md) and a stray \\` tick. Real span `` `a\\` `` [inside-real-must-still-mask](missing-inside.md) `tail`',
        '',
        '- ```',
        '  [inside-list-fence](missing-in-list.md)',
        '',
        '[outside-list-fence](missing-after-list.md)',
        '',
        '[multi](',
        'missing-multi.md',
        ')',
        '',
        '<a href=missing-unquoted.md>unquoted</a>',
        '[amp](a&amp;b.md)',
        '[dec-amp](a&#38;b.md)',
        '',
        'The reviewlatch tool checks documentation. Wait: `reviewlatch threads 1 --repo acme/api --reply "Please check --ghost here"`.',
        'Valid bun targets: `bun run test.unit` and `bun run scripts/helper.mjs`, missing: `bun run missing.script` and `bun run scripts/ghost.mjs`.',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：驗證同行遮罩徽章不誤報；所在層：文件；主要關聯：docs/adversarial-benchmark.md。 -->',
        '# ReviewLatch',
        '<!-- ![A](https://img.shields.io/badge/adversarial%20benchmark-1%2F1%20pass) --> Prose with active text.',
        '[![Bench](https://img.shields.io/badge/adversarial%20benchmark-374%2F374%20pass)](docs/adversarial-benchmark.md)',
        '',
        '## Hardened Against 374 Adversarial Cases',
        '374/374 passing adversarial cases.',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic', scripts: { 'test.unit': 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--reply"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["threads", "status"].includes(result.command)) throw new Error("cmd");',
        '  return result;',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      [
        '# 檔案用途：合成 Action 定義；所在層：根目錄；主要關聯：.github/workflows/ci.yml。',
        'inputs:',
        '  repository:',
        '    required: true',
      ].join('\n'),
    );
    writeFixture(
      dir,
      '.github/workflows/ci.yml',
      [
        '# 檔案用途：合成工作流程；所在層：CI；主要關聯：action.yml。',
        'jobs:',
        '  check:',
        '    steps:',
        '      - name: Check',
        '        uses: sunpochin/reviewlatch@v1',
        '        with:',
        '          unsupported-key: true',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    const broken = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/commonmark-regressions.md')
      .map((f: { message: string }) => f.message);

    expect(broken.some((m: string) => m.includes('missing-escaped.md'))).toBe(true);
    expect(broken.some((m: string) => m.includes('missing-after-list.md'))).toBe(true);
    expect(broken.some((m: string) => m.includes('missing-multi.md'))).toBe(true);
    expect(broken.some((m: string) => m.includes('missing-unquoted.md'))).toBe(true);
    expect(broken.some((m: string) => m.includes('a&amp;b.md'))).toBe(false);
    expect(broken.some((m: string) => m.includes('a&#38;b.md'))).toBe(false);
    expect(broken.some((m: string) => m.includes('missing-in-list.md'))).toBe(false);

    // 註解內徽章在同一行有文字時仍不得誤報。
    expect(report.findings.some((f: { code: string; path: string }) => f.code === 'BENCHMARK_COUNT_DRIFT' && f.path === 'README.md')).toBe(false);
    // 散文 "reviewlatch tool" 與 --reply "..." 內的 --ghost 皆不可誤報。
    expect(report.findings.some((f: { code: string }) => f.code === 'DOC_CLI_DRIFT')).toBe(false);
    // test.unit 與 scripts/helper.mjs 放行，僅 missing.script 與 scripts/ghost.mjs 報錯。
    const scriptDrifts = report.findings.filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT').map((f: { message: string }) => f.message);
    expect(scriptDrifts.some((m: string) => m.includes('test.unit'))).toBe(false);
    expect(scriptDrifts.some((m: string) => m.includes('scripts/helper.mjs'))).toBe(false);
    expect(scriptDrifts.some((m: string) => m.includes('missing.script'))).toBe(true);
    expect(scriptDrifts.some((m: string) => m.includes('scripts/ghost.mjs'))).toBe(true);
    // 先 name 後 uses 的 Action step 仍須抓出 unsupported-key。
    expect(report.findings.some((f: { code: string; message: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT' && f.message.includes('unsupported-key'))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gardening workflow summary formats literal filenames with underscores and distinguishes invalid/empty surfaces and unreadable package.json', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(dir, 'package.json', '{ invalid json');
    writeFixture(dir, 'action.yml', 'name: Empty\ninputs: {}\n');
    writeFixture(
      dir,
      'docs/use.md',
      [
        '<!-- 檔案用途：測試空白與毀損來源；所在層：文件；主要關聯：package.json。 -->',
        '- `reviewlatch`',
        '',
        '```yaml',
        'steps:',
        '  - uses: sunpochin/reviewlatch@v1',
        '    with:',
        '      foo: bar',
        '```',
      ].join('\n'),
    );
    const report = runGardenCheck(dir);
    expect(report.findings.some((f: { code: string; path: string }) => f.code === 'DOC_SCRIPT_DRIFT' && f.path === 'package.json')).toBe(true);
    expect(report.findings.some((f: { code: string; message: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT' && f.message.includes('foo'))).toBe(true);

    // 驗證 gardening.yml 的摘要渲染腳本會使用反引號 code span 保留 docs/__missing__.md 的雙底線。
    const wfText = readFileSync(join(REPO_ROOT, '.github/workflows/gardening.yml'), 'utf8');
    const scriptMatch = /node -e '([\s\S]*?)'\n\n\s*exit "\$CHECK_EXIT"/.exec(wfText);
    expect(scriptMatch).not.toBeNull();
    const reportFile = join(dir, 'garden-report.json');
    writeFileSync(
      reportFile,
      JSON.stringify({
        ok: false,
        checked: { filesScanned: 1, markdownFiles: 1, headerFilesChecked: 1, linksChecked: 0, authoritativeBenchmarkTotal: null },
        findings: [{ code: 'BROKEN_RELATIVE_LINK', path: 'docs/__missing__.md', line: 12, message: 'Missing', remediation: 'Fix' }],
      }),
    );
    const rendered = spawnSync('node', ['-e', scriptMatch![1]], {
      env: { ...process.env, REPORT_FILE: reportFile, CHECK_EXIT: '1', GITHUB_STEP_SUMMARY: '' },
      encoding: 'utf8',
    });
    expect(rendered.status).toBe(0);
    expect(rendered.stdout).toContain('| `BROKEN_RELATIVE_LINK` | <code>docs/&#95;&#95;missing&#95;&#95;.md:12</code> |');
    expect(rendered.stdout).not.toContain('__missing__');

    // 驗證含反斜線跳脫底線的路徑（docs/a\_b.md）會先跳脫反斜線成 &#92;，不渲染為 \&#95;。
    writeFileSync(
      reportFile,
      JSON.stringify({
        ok: false,
        checked: { filesScanned: 1, markdownFiles: 1, headerFilesChecked: 1, linksChecked: 0, authoritativeBenchmarkTotal: null },
        findings: [{ code: 'BROKEN_RELATIVE_LINK', path: 'docs/a\\_b.md', line: 3, message: 'Missing', remediation: 'Fix' }],
      }),
    );
    const escapedRender = spawnSync('node', ['-e', scriptMatch![1]], {
      env: { ...process.env, REPORT_FILE: reportFile, CHECK_EXIT: '1', GITHUB_STEP_SUMMARY: '' },
      encoding: 'utf8',
    });
    expect(escapedRender.status).toBe(0);
    expect(escapedRender.stdout).toContain('<code>docs/a&#92;&#95;b.md:3</code>');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handles quoted attr href false positives, multiline YAML scalars, command substitution, chained CLI, multiline code spans, O(n) backticks, and script names with extensions', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({
        name: 'synthetic',
        scripts: { test: 'bun test', 'test.unit': 'bun test', 'check.js': 'echo ok' },
      }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--config", "--reply"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["threads", "status"].includes(result.command)) throw new Error("cmd");',
        '  const jsonFlag = argv.includes("--json");',
        '  return { result, jsonFlag };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      [
        '# 檔案用途：合成 Action 定義；所在層：根目錄；主要關聯：.github/workflows/ci.yml。',
        'inputs:',
        '  config:',
        '    required: true',
      ].join('\n'),
    );
    writeFixture(
      dir,
      '.github/workflows/ci.yml',
      [
        '# 檔案用途：合成工作流程；所在層：CI；主要關聯：action.yml。',
        'jobs:',
        '  check:',
        '    steps:',
        '      - name: Check',
        '        uses: sunpochin/reviewlatch@v1',
        '        with:',
        '          config: |',
        '            nested: true',
      ].join('\n'),
    );
    const stressTicks = Array.from({ length: 800 }, (_, i) => '`'.repeat(i + 1)).join(' ');
    const longTitle2200 = 'a'.repeat(2200);
    const longTitleNearCap = 'b'.repeat(4000);
    const proseParagraphs = Array.from({ length: 25000 }, (_, idx) => `p${idx}`).join('\n\n');

    writeFixture(
      dir,
      'docs/edge-cases.md',
      [
        '<!-- 檔案用途：驗證連結、指令分隔與線性掃描邊界；所在層：文件；主要關聯：README.md。 -->',
        '# Edge Cases',
        '',
        '<a title="example href=missing.md">No link</a>',
        `<a title="${longTitle2200} href=missing.md">Long title 2200</a>`,
        `<a title='${longTitleNearCap} href=missing.md'>Long title near cap</a>`,
        '',
        '```sh',
        'result=$(reviewlatch status 1 --repo acme/api --config config.json --json)',
        'reviewlatch status 1 --reply "a)b && c" && reviewlatch ghost --bad',
        'reviewlatch status 1 --json # explanatory comment; reviewlatch phantom-after-comment',
        'reviewlatch status 1 --reply "# quoted hash; not comment" && reviewlatch status 1 --repo acme/app#1',
        'reviewlatch status 1 \\#literal; reviewlatch escaped-hash-cmd',
        'reviewlatch status 1 docs/foo#bar; reviewlatch word-hash-cmd',
        '```',
        '',
        'Run `reviewlatch threads 1',
        '--ghost` now.',
        '',
        'Declared script with .js suffix: `bun run check.js`.',
        '',
        `x ${stressTicks}`,
        '',
        proseParagraphs,
        '',
        'Trailing <!-- comment --> and `code`.',
      ].join('\n'),
    );

    const startMs = performance.now();
    const report = runGardenCheck(dir);
    const elapsedMs = performance.now() - startMs;

    expect(elapsedMs).toBeLessThan(1500);
    // title 內的 href=missing.md（含超過 2048 與接近 4096 上限的引號屬性）不可誤報為斷連。
    expect(report.findings.some((f: { code: string }) => f.code === 'BROKEN_RELATIVE_LINK')).toBe(false);
    // config: | 底下縮排的 nested: true 不可誤報為 Action input。
    expect(report.findings.some((f: { code: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT')).toBe(false);
    // package.json 已宣告 check.js 時，bun run check.js 不可誤報為缺檔。
    expect(report.findings.some((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')).toBe(false);

    const cliDriftFindings = report.findings.filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT');
    const cliDrifts = cliDriftFindings.map((f: { message: string }) => f.message);
    // --json) 與 # 註解後的 phantom-after-comment 不可誤報；保留字詞內/跳脫的 # 後續分號指令仍須檢查。
    expect(cliDrifts.some((m: string) => m.includes('--json)'))).toBe(false);
    expect(cliDrifts.some((m: string) => m.includes('phantom-after-comment'))).toBe(false);
    // && 後的 ghost、跳脫 \# 後的 escaped-hash-cmd 與字詞內 # 後的 word-hash-cmd 皆須觸發 docCliSubcommandDrift。
    for (const expectedSub of ['ghost', 'escaped-hash-cmd', 'word-hash-cmd']) {
      expect(
        cliDriftFindings.some(
          (f: { messageKey?: string; params?: { subcommand?: string } }) =>
            f.messageKey === 'docCliSubcommandDrift' && f.params?.subcommand === expectedSub,
        ),
      ).toBe(true);
    }
    expect(
      cliDriftFindings.some(
        (f: { messageKey?: string; params?: { flag?: string } }) =>
          f.messageKey === 'docCliFlagDrift' && f.params?.flag === '--ghost',
      ),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enforces cross-OS exact-case relative links (e.g. docs/SECURITY.MD vs docs/security.md) and entity-aware fragment/scheme splitting', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'docs/foo#bar.md',
      '<!-- 檔案用途：含井號檔名目標；所在層：測試文件；主要關聯：README.md。 -->\n# Hash File\n',
    );
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：驗證跨系統大小寫敏感連結與字元參考片段切分；所在層：測試；主要關聯：docs/security.md。 -->',
        '# Exact Case & Entity Links',
        '',
        '- Wrong file case: [wrong-file](docs/SECURITY.MD)',
        '- Wrong dir case: [wrong-dir](DOCS/security.md)',
        '- Entity hash filename: [hash-ok](docs/foo&#35;bar.md) and [hash-frag](docs/foo&#35;bar.md#section)',
        '- Missing entity hash filename: [hash-missing](docs/missing&#35;bar.md)',
        '- Entity external scheme skipped: [https-entity](&#x68;ttps://example.com/docs)',
        '- Entity file scheme blocked: [file-entity](&#x66;ile:///etc/passwd)',
        '',
        '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-374%2F374%20pass%20(0%25%20FP)-10b981?style=flat-square)',
        '## Hardened Against 374 Adversarial & Control Cases',
        '374/374 passing adversarial cases.',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const broken = report.findings.filter(
      (f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'README.md',
    );

    // 即使在 macOS APFS / Windows NTFS 不分大小寫檔案系統，錯誤大小寫仍須被攔截。
    expect(broken.some((f: { message: string }) => f.message.includes('docs/SECURITY.MD'))).toBe(true);
    expect(broken.some((f: { message: string }) => f.message.includes('DOCS/security.md'))).toBe(true);
    // `foo&#35;bar.md` 應還原為 `foo#bar.md` 而非被 `.split('#')` 截斷成 `foo`；`&#x68;ttps://...` 應識別為外部 URI 跳過。
    expect(broken.some((f: { message: string }) => f.message.includes('foo&#35;bar.md'))).toBe(false);
    expect(broken.some((f: { message: string }) => f.message.includes('missing&#35;bar.md'))).toBe(true);
    expect(broken.some((f: { message: string }) => f.message.includes('&#x68;ttps://'))).toBe(false);
    expect(broken.some((f: { messageKey?: string }) => f.messageKey === 'fileUriLink')).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handles CommonMark 0.31.2 empty self-closing HTML comments <!--> and <!---> at both block and inline positions and rejects 0/0 waves', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'docs/self-closing-comments.md',
      [
        '<!-- 檔案用途：驗證 CommonMark 空自閉合 HTML 註解不吞沒後續內文；所在層：測試文件；主要關聯：README.md。 -->',
        '# Self-Closing HTML Comments',
        '',
        '<!-->',
        '[after-block-short](missing-after-block-short.md)',
        '',
        '<!--->',
        '[after-block-triple](missing-after-block-triple.md)',
        '',
        'Inline short <!--> [after-inline-short](missing-after-inline-short.md) and triple <!---> [after-inline-triple](missing-after-inline-triple.md).',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/adversarial-benchmark.md',
      [
        '<!-- 檔案用途：驗證 0/0 基準波次失敗關閉；所在層：測試；主要關聯：README.md。 -->',
        '- Wave 1 — Result: **0/0** benchmark cases pass.',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const broken = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/self-closing-comments.md')
      .map((f: { message: string }) => f.message);

    expect(broken.some((m: string) => m.includes('missing-after-block-short.md'))).toBe(true);
    expect(broken.some((m: string) => m.includes('missing-after-block-triple.md'))).toBe(true);
    expect(broken.some((m: string) => m.includes('missing-after-inline-short.md'))).toBe(true);
    expect(broken.some((m: string) => m.includes('missing-after-inline-triple.md'))).toBe(true);
    expect(
      report.findings.some(
        (f: { code: string; messageKey?: string; path: string }) =>
          f.code === 'BENCHMARK_COUNT_DRIFT'
          && f.messageKey === 'incompleteLatestWave'
          && f.path === 'docs/adversarial-benchmark.md',
      ),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runs extractCommandContexts and full runGardenCheck in < 150 ms on 1,500 ascending unmatched backtick runs with CLI/script checks active', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-perf', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status", "check"].includes(result.command)) throw new Error("cmd");',
        '  return result;',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      '# 檔案用途：合成 Action；所在層：根目錄；主要關聯：package.json。\ninputs:\n  repository:\n    required: true\n',
    );

    const ascending1500 = Array.from({ length: 1500 }, (_, idx) => '`'.repeat(idx + 1)).join(' ');
    const mdDoc = [
      '<!-- 檔案用途：驗證 1,500 組遞增未閉合反引號在指令抽取與全庫檢查皆維持嚴格線性時間；所在層：效能測試；主要關聯：scripts/garden-check.mjs。 -->',
      '# Backtick Linear Scaling',
      '',
      `\`bun run test\` ${ascending1500}`,
    ].join('\n');
    writeFixture(dir, 'docs/ascending-1500.md', mdDoc);

    // 先做一次微型預熱以排除首次函式編譯開銷，接著量測 1,500 組真實未閉合遞增反引號的純演算法耗時。
    extractCommandContexts('`bun run test`', true);

    const tExtract0 = performance.now();
    const extracted = extractCommandContexts(mdDoc, true);
    const extractMs = performance.now() - tExtract0;
    expect(extracted).toEqual([{ line: 4, text: 'bun run test' }]);
    expect(extractMs).toBeLessThan(150);

    const tFull0 = performance.now();
    const report = runGardenCheck(dir);
    const fullMs = performance.now() - tFull0;

    expect(report.ok).toBe(true);
    expect(report.checked.commandRefsChecked).toBeGreaterThanOrEqual(1);
    expect(fullMs).toBeLessThan(150);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gardening.yml summary escapes backslash-pipes cleanly, guards truncated/non-JSON crashes, and suppresses false N/N banner on incompleteLatestWave', () => {
  const wfText = readFileSync(join(REPO_ROOT, '.github/workflows/gardening.yml'), 'utf8');
  const scriptMatch = /node -e '([\s\S]*?)'\n\n\s*exit "\$CHECK_EXIT"/.exec(wfText);
  expect(scriptMatch).not.toBeNull();
  const dir = mkdtempSync(join(tmpdir(), 'rl-wf-guard-'));
  try {
    // 1. 截斷或非 JSON 崩潰輸出（例如 OOM exit 137 或空檔案）必須落入 Execution Error 而非拋出 SyntaxError。
    const corruptReport = join(dir, 'corrupt.json');
    writeFileSync(corruptReport, '{"ok":false', 'utf8');
    const crashRun = spawnSync('node', ['-e', scriptMatch![1]], {
      env: { ...process.env, REPORT_FILE: corruptReport, CHECK_EXIT: '137', GITHUB_STEP_SUMMARY: '' },
      encoding: 'utf8',
    });
    expect(crashRun.status).toBe(0);
    expect(crashRun.stdout).toContain('## Documentation Gardening — Execution Error');
    expect(crashRun.stdout).toContain('exited with code `137`');

    const truncatedExit1 = spawnSync('node', ['-e', scriptMatch![1]], {
      env: { ...process.env, REPORT_FILE: corruptReport, CHECK_EXIT: '1', GITHUB_STEP_SUMMARY: '' },
      encoding: 'utf8',
    });
    expect(truncatedExit1.status).toBe(0);
    expect(truncatedExit1.stdout).toContain('## Documentation Gardening — Execution Error');

    // 2. 含有 `a\|b` 與 incompleteLatestWave (380/382) 時：不得印出誤導性的 `382/382`，且 `a\|b` 必須轉為 `a&#92;&#124;b` 不斷欄。
    const waveReport = join(dir, 'wave-drift.json');
    writeFileSync(
      waveReport,
      JSON.stringify({
        ok: false,
        checked: {
          filesScanned: 10,
          markdownFiles: 4,
          headerFilesChecked: 8,
          linksChecked: 12,
          authoritativeBenchmarkTotal: 382,
        },
        findings: [
          {
            code: 'BENCHMARK_COUNT_DRIFT',
            messageKey: 'incompleteLatestWave',
            path: 'docs/a\\|b.md',
            line: 9,
            message: 'Latest wave 380/382 on a\\|b',
            remediation: 'Fix a\\|b',
          },
        ],
      }),
      'utf8',
    );
    const waveRun = spawnSync('node', ['-e', scriptMatch![1]], {
      env: { ...process.env, REPORT_FILE: waveReport, CHECK_EXIT: '1', GITHUB_STEP_SUMMARY: '' },
      encoding: 'utf8',
    });
    expect(waveRun.status).toBe(0);
    expect(waveRun.stdout).toContain('DRIFT DETECTED (1 finding(s))');
    expect(waveRun.stdout).not.toContain('Authoritative adversarial benchmark**: `382/382`');
    expect(waveRun.stdout).toContain('<code>docs/a&#92;&#124;b.md:9</code>');
    expect(waveRun.stdout).toContain('Latest wave 380/382 on a&#92;&#124;b');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extracts Markdown code-block bodies directly without fence delimiters, container prefixes, or HTML comment masking inside code blocks', () => {
  // 直接驗證 maskMarkdownInternal 在 maskCodeBlocks === false 時亦不會對圍欄／縮排程式碼區塊執行行內 <!-- ... --> 遮罩。
  const rawMd = [
    'Prose before <!-- masked prose comment --> here.',
    '',
    '```sh reviewlatch status 1 --ghost-in-info-string',
    'echo "<!-- keep fenced comment -->"',
    'reviewlatch status 1 --repo acme/api --config c.json --fenced-bad',
    '```',
    '',
    '    <!-- keep indented comment -->',
    '    bun run indented-missing',
  ].join('\n');

  const unmaskedBlocks = maskMarkdownInternal(rawMd, { maskCodeBlocks: false, maskInlineCode: false });
  expect(unmaskedBlocks).not.toContain('masked prose comment');
  expect(unmaskedBlocks).toContain('<!-- keep fenced comment -->');
  expect(unmaskedBlocks).toContain('<!-- keep indented comment -->');

  const extracted = extractCommandContexts(rawMd, true);
  expect(extracted.some((e: { text: string }) => e.text.includes('--ghost-in-info-string'))).toBe(false);
  expect(extracted.some((e: { text: string }) => e.text.includes('--fenced-bad'))).toBe(true);
  expect(extracted.some((e: { text: string }) => e.text === 'bun run indented-missing')).toBe(true);

  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic', scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--config", "--reply"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status", "threads"].includes(result.command)) throw new Error("cmd");',
        '  return result;',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      [
        '# 檔案用途：合成 Action 定義；所在層：根目錄；主要關聯：README.md。',
        'inputs:',
        '  repository:',
        '    required: true',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/code-blocks.md',
      [
        '<!-- 檔案用途：驗證圍欄與縮排程式碼區塊直接抽取；所在層：測試文件；主要關聯：README.md。 -->',
        '# Code Block Extraction',
        '',
        '```sh reviewlatch status 1 --info-ghost && bun run info-fake-script',
        '# <!--',
        'reviewlatch status 1 --repo acme/api --config c.json --inside-comment-sandwich',
        'bun run sandwich-missing-script',
        '# -->',
        '```',
        '',
        '> ```yaml',
        '> steps:',
        '>   # <!--',
        '>   - uses: sunpochin/reviewlatch@v1',
        '>     with:',
        '>       quoted-bad-input: true',
        '>   # -->',
        '> ```',
        '',
        '- ```sh',
        '  reviewlatch status 1 --repo acme/api --config c.json \\',
        '    --list-continued-bad',
        '  ```',
        '',
        '```yaml',
        '- uses: sunpochin/reviewlatch@v1',
        '```',
        '',
        'Separating prose between two fenced YAML blocks.',
        '',
        '```yaml',
        '  with:',
        '    unrelated-second-block-input: true',
        '```',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const cliFlags = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT')
      .map((f: { params?: { flag?: string } }) => f.params?.flag);
    expect(cliFlags).not.toContain('--info-ghost');
    expect(cliFlags).toContain('--inside-comment-sandwich');
    expect(cliFlags).toContain('--list-continued-bad');

    const scripts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')
      .map((f: { params?: { script?: string } }) => f.params?.script);
    expect(scripts).not.toContain('info-fake-script');
    expect(scripts).toContain('sandwich-missing-script');

    const actionInputs = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT')
      .map((f: { params?: { input?: string } }) => f.params?.input);
    expect(actionInputs).toContain('quoted-bad-input');
    // 兩個獨立圍欄區塊不可跨越中間散文串接成同一個 step。
    expect(actionInputs).not.toContain('unrelated-second-block-input');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifies CLI --help/-h scope, --flag=value and single-dash rejection, $(...) stack placeholder, YAML run: parsing, and unquoted bunRunRe', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic', scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--config", "--expect-head", "--reply", "--locale"]);',
        'export function parseArgs(argv: string[]) {',
        '  if (argv[0] === "--help" || argv[0] === "-h") return null;',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status", "merge", "threads"].includes(result.command)) throw new Error("cmd");',
        '  if (argv.includes("--json") || argv.includes("--execute")) return result;',
        '  return result;',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      '.github/workflows/verify.yml',
      [
        '# 檔案用途：驗證 YAML run 縮排、尾端註解與單雙引號解包；所在層：CI；主要關聯：src/cli.ts。',
        'jobs:',
        '  verify:',
        '    steps:',
        '      - run: |',
        '          bun run test',
        '        env:',
        '          NOTE: bun run not-a-script-in-env',
        '      - run: reviewlatch status 1 --repo acme/api --config c.json # trailing comment --fake-flag and bun run fake-yaml-comment',
        "      - run: 'reviewlatch threads 1 --repo acme/api --reply ''ok --ignored'' --yaml-single-bad' # single-quoted comment",
        '      - run: "reviewlatch threads 1 --repo acme/api --reply \\"ok --ignored a\\\\\\\\b\\" --yaml-double-bad" # double-quoted comment',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'docs/cli-and-shell.md',
      [
        '<!-- 檔案用途：驗證 CLI 旗標與 shell $(...) 堆疊解析；所在層：測試文件；主要關聯：src/cli.ts。 -->',
        '# CLI & Shell Surface',
        '',
        '```sh',
        '# Top-level help without subcommand stays valid:',
        'reviewlatch --help',
        'reviewlatch -h',
        'reviewlatch --help --locale zh',
        '',
        '# Subcommand --help / -h, --flag=value, and non-numeric single-dash flags fail:',
        'reviewlatch status 1 --repo acme/api --config c.json --help',
        'reviewlatch status 1 --repo acme/api --config c.json -h',
        'reviewlatch status 1 --repo=acme/api --config c.json',
        'reviewlatch status 1 --repo acme/api --config c.json -v',
        '',
        '# Unquoted $(...) preserves trailing outer flags while still checking inner commands:',
        'reviewlatch merge 42 --repo acme/api --config c.json --expect-head $(git rev-parse HEAD) --after-cmdsub-bad',
        'reviewlatch merge $(reviewlatch bad-inner-subcmd) --repo acme/api --config c.json --expect-head $(echo $(git rev-parse HEAD)) --outer-second-bad',
        '(reviewlatch status 1 --repo acme/api --config c.json --subshell-bad) && reviewlatch status 1 --repo acme/api --config c.json --chained-after-subshell-bad',
        '',
        '# bunRunRe ignores shell # comments and quoted strings, but catches active commands & $(...):',
        '# bun run comment-only-fake',
        'bun run test # bun run inline-comment-fake',
        'echo "Run bun run double-quoted-fake first"',
        "echo 'Run bun run single-quoted-fake next'",
        'echo "bun run still-quoted-fake" && bun run real-chained-missing',
        'out=$(bun run cmdsub-missing-script)',
        '```',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const cliFindings = report.findings.filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT');
    const flaggedCliFlags = cliFindings
      .filter((f: { messageKey?: string }) => f.messageKey === 'docCliFlagDrift')
      .map((f: { params?: { flag?: string; subcommand?: string } }) => `${f.params?.subcommand}:${f.params?.flag}`);

    expect(flaggedCliFlags).toContain('status:--help');
    expect(flaggedCliFlags).toContain('status:-h');
    expect(flaggedCliFlags).toContain('status:--repo=acme/api');
    expect(flaggedCliFlags).toContain('status:-v');
    expect(flaggedCliFlags).toContain('merge:--after-cmdsub-bad');
    expect(flaggedCliFlags).toContain('merge:--outer-second-bad');
    expect(flaggedCliFlags).toContain('status:--subshell-bad');
    expect(flaggedCliFlags).toContain('status:--chained-after-subshell-bad');
    expect(flaggedCliFlags).toContain('threads:--yaml-single-bad');
    expect(flaggedCliFlags).toContain('threads:--yaml-double-bad');
    // 頂層 --help / -h 與被引號包覆或位於 YAML # 註解內的旗標不得誤報。
    expect(flaggedCliFlags.some((x: string) => x.startsWith('--help:') || x.startsWith('-h:'))).toBe(false);
    expect(flaggedCliFlags.some((x: string) => x.includes('--fake-flag') || x.includes('--ignored'))).toBe(false);

    const flaggedSubcmds = cliFindings
      .filter((f: { messageKey?: string }) => f.messageKey === 'docCliSubcommandDrift')
      .map((f: { params?: { subcommand?: string } }) => f.params?.subcommand);
    expect(flaggedSubcmds).toContain('bad-inner-subcmd');

    const flaggedScripts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')
      .map((f: { params?: { script?: string } }) => f.params?.script);
    expect(flaggedScripts).toEqual(['real-chained-missing', 'cmdsub-missing-script']);

    // 驗證 2,000 組連續未加引號的 $(...) 緩衝堆疊仍以嚴格線性時間完成且保留尾端旗標。
    const manyCmdSubs = Array.from({ length: 2000 }, (_, i) => `$(echo ${i})`).join(' ');
    writeFixture(
      dir,
      'docs/cmdsub-linear.md',
      [
        '<!-- 檔案用途：驗證大量 $(...) 命令替換堆疊之線性耗時；所在層：效能測試；主要關聯：scripts/garden-check.mjs。 -->',
        '# Linear $(...) Stack',
        '',
        '```sh',
        `reviewlatch status 1 --repo acme/api --config c.json ${manyCmdSubs} --trailing-linear-bad`,
        '```',
      ].join('\n'),
    );
    const t0 = performance.now();
    const linearReport = runGardenCheck(dir);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(200);
    expect(
      linearReport.findings.some(
        (f: { code: string; path: string; params?: { flag?: string } }) =>
          f.code === 'DOC_CLI_DRIFT'
          && f.path === 'docs/cmdsub-linear.md'
          && f.params?.flag === '--trailing-linear-bad',
      ),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supports CommonMark escaped \\<!-- comments, parenthesized link titles, and multiline reference link definitions', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic', scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'docs/escaped-and-links.md',
      [
        '<!-- 檔案用途：驗證 \\<!-- 跳脫、括號連結標題與跨行參考連結定義；所在層：測試文件；主要關聯：docs/security.md。 -->',
        '# CommonMark Escapes & Link Variants',
        '',
        'Escaped comment opener stays active: \\<!-- [active-after-esc](missing-escaped-comment.md) and `bun run bad-escaped-comment-script` --> <!-- [real-masked](ignored-real-comment.md) -->',
        'Even backslashes before comment still masks: \\\\<!-- [masked-after-double-slash](ignored-double-slash.md) -->',
        '',
        'Parenthesized titles:',
        '- Valid: [sec-ok](security.md (Security Model))',
        '- Missing with parenthesized title: [paren-missing](missing-paren-title.md (Missing Target))',
        '- Escaped inner parens in title: [paren-esc](missing-escaped-inner-parens.md (Title \\(v2\\)))',
        '- Angle dest with parenthesized title: [angle-paren](<missing angle paren.md> (Angle Title))',
        '- Unescaped inner ( aborts inline link: [aborted-paren](missing-aborted-inner-paren.md (Bad (Nested) Title))',
        '',
        '[multi-ref-1]:',
        '  missing-multi-ref-1.md',
        '  "Optional title on third line"',
        '[multi-ref-2]:',
        '  missing-multi-ref-2.md (Inline Paren Title)',
        '',
        '> [quoted-multi-ref]:',
        '>   missing-quoted-multi-ref.md',
        '',
        '- [list-multi-ref]:',
        '    missing-list-multi-ref.md',
        '',
        '> [mismatched-quote-depth]:',
        'not-in-blockquote.md',
        '',
        '[not-ref-before-heading]:',
        '# Real Heading',
        '',
        '[not-ref-before-setext]:',
        '---',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：驗證 \\<!-- 不遮蔽過期基準宣稱；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
        '# Synthetic Repo',
        '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-374%2F374%20pass%20(0%25%20FP)-10b981?style=flat-square)',
        '## Hardened Against 374 Adversarial & Control Cases',
        '\\<!-- Stale claim 999/999 passing adversarial cases -->',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const brokenMessages = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/escaped-and-links.md')
      .map((f: { message: string }) => f.message);

    for (const expectedTarget of [
      'missing-escaped-comment.md',
      'missing-paren-title.md',
      'missing-escaped-inner-parens.md',
      'missing angle paren.md',
      'missing-multi-ref-1.md',
      'missing-multi-ref-2.md',
      'missing-quoted-multi-ref.md',
      'missing-list-multi-ref.md',
    ]) {
      expect(brokenMessages.some((m: string) => m.includes(expectedTarget))).toBe(true);
    }

    for (const mustNotFlag of [
      'ignored-real-comment.md',
      'ignored-double-slash.md',
      'security.md',
      'missing-aborted-inner-paren.md',
      'not-in-blockquote.md',
      'Real',
      '#',
      '---',
    ]) {
      expect(brokenMessages.some((m: string) => m.includes(mustNotFlag))).toBe(false);
    }

    // \<!-- 後方的行內指令與 README 過期指標皆維持啟用並觸發檢查。
    expect(
      report.findings.some(
        (f: { code: string; params?: { script?: string } }) =>
          f.code === 'DOC_SCRIPT_DRIFT' && f.params?.script === 'bad-escaped-comment-script',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f: { code: string; path: string }) =>
          f.code === 'BENCHMARK_COUNT_DRIFT' && f.path === 'README.md',
      ),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('does not join shell continuation backslashes inside # comments in Markdown fences or YAML run blocks while preserving quoted/escaped # continuations', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-shell-cont', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--note"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status", "check"].includes(result.command)) throw new Error("cmd");',
        '  const jsonFlag = argv.includes("--json");',
        '  return { result, jsonFlag };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      '# 檔案用途：合成 Action；所在層：根目錄；主要關聯：package.json。\ninputs:\n  repository:\n    required: true\n',
    );

    // Markdown fence 與 YAML run: | 中的 `# comment \` 不得吞沒下一行的 `reviewlatch ghost`。
    writeFixture(
      dir,
      'docs/comment-backslash.md',
      [
        '<!-- 檔案用途：測試註解尾端反斜線不續行；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Comment Backslash',
        '',
        '```sh',
        'reviewlatch status --json # explanation \\',
        'echo next && reviewlatch ghost',
        'reviewlatch status --note "#keep-hash" \\',
        '  --json',
        'reviewlatch check --note \\#escaped-hash \\',
        '  --json',
        '```',
      ].join('\n'),
    );

    writeFixture(
      dir,
      '.github/workflows/comment-backslash.yml',
      [
        '# 檔案用途：測試 YAML run 區塊註解尾端反斜線不續行；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: Comment Backslash',
        'on: push',
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          reviewlatch status --json # explanation \\',
        '          echo next && reviewlatch ghost',
        '          reviewlatch status --note "#keep-hash" \\',
        '            --json',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const mdDrift = report.findings.filter(
      (f: { code: string; path: string; line: number }) =>
        f.code === 'DOC_CLI_DRIFT' && f.path === 'docs/comment-backslash.md',
    );
    const wfDrift = report.findings.filter(
      (f: { code: string; path: string; line: number }) =>
        f.code === 'DOC_CLI_DRIFT' && f.path === '.github/workflows/comment-backslash.yml',
    );
    expect(mdDrift.length).toBe(1);
    expect(mdDrift[0].line).toBe(6);
    expect(wfDrift.length).toBe(1);
    expect(wfDrift[0].line).toBe(10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handles 10,000 shell continuation lines in < 150ms, preserves exact POSIX backslash-newline concatenation on foo\\\\\\n#bar, deduplicates $(...) token termination, and normalizes CRLF YAML', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-posix-cont', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--note"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["gate", "status", "check"].includes(result.command)) throw new Error("cmd");',
        '  const jsonFlag = argv.includes("--json");',
        '  return { result, jsonFlag };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      '# 檔案用途：合成 Action；所在層：根目錄；主要關聯：package.json。\ninputs:\n  repository:\n    required: true\n',
    );

    // 驗證無空白續行 `echo foo\\\n#bar && reviewlatch ghost` 不會被誤插入空白變成註解，且 `OUT="$(reviewlatch gate 1 --bad)"` 只發出一筆漂移。
    writeFixture(
      dir,
      'docs/posix-continuation.md',
      [
        '<!-- 檔案用途：驗證 POSIX 反斜線續行無空白拼接與 $(...) 權杖終止去重；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# POSIX Continuation & Command Substitution',
        '',
        '```sh',
        'echo foo\\',
        '#bar && reviewlatch ghost',
        'echo "quoted\\',
        '#hash" && reviewlatch ghost-after-dq',
        'OUT="$(reviewlatch gate 1 --bad)"',
        'reviewlatch status\\',
        '  --json',
        '```',
      ].join('\n'),
    );

    writeFixture(
      dir,
      '.github/workflows/posix-continuation.yml',
      [
        '# 檔案用途：驗證 YAML run 區塊保留基準縮排後之次行空白與緊鄰 #bar 續行；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: POSIX Continuation YAML',
        'on: push',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          echo foo\\',
        '          #bar && reviewlatch ghost',
        '          reviewlatch status\\',
        '            --json',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const mdFindings = report.findings.filter(
      (f: { code: string; path: string }) => f.code === 'DOC_CLI_DRIFT' && f.path === 'docs/posix-continuation.md',
    );
    const mdGhostFindings = mdFindings.filter(
      (f: { params?: { subcommand?: string } }) => f.params?.subcommand === 'ghost',
    );
    expect(mdGhostFindings.length).toBe(1);
    expect(mdGhostFindings[0].line).toBe(5);

    const mdAfterDqFindings = mdFindings.filter(
      (f: { params?: { subcommand?: string } }) => f.params?.subcommand === 'ghost-after-dq',
    );
    expect(mdAfterDqFindings.length).toBe(1);
    expect(mdAfterDqFindings[0].line).toBe(7);

    const mdBadFlagFindings = mdFindings.filter(
      (f: { params?: { subcommand?: string; flag?: string } }) =>
        f.params?.subcommand === 'gate' && f.params?.flag === '--bad',
    );
    expect(mdBadFlagFindings.length).toBe(1);
    expect(mdFindings.length).toBe(3);

    // 單引號內的尾端反斜線在 POSIX shell 屬純字面字元而非續行，不可刪除反斜線或將兩行合併。
    expect(extractCommandContexts("```sh\necho 'foo\\\nbar'\n```", true)).toEqual([
      { line: 2, text: "echo 'foo\\" },
      { line: 3, text: "bar'" },
    ]);

    const wfFindings = report.findings.filter(
      (f: { code: string; path: string }) =>
        f.code === 'DOC_CLI_DRIFT' && f.path === '.github/workflows/posix-continuation.yml',
    );
    expect(wfFindings.length).toBe(1);
    expect(wfFindings[0].line).toBe(9);
    expect(wfFindings[0].params?.subcommand).toBe('ghost');

    // 直接呼叫 extractCommandContexts 傳入 CRLF YAML 時，必須與 LF 輸入得出完全一致的續行合併結果。
    const crlfYaml = [
      'jobs:',
      '  verify:',
      '    steps:',
      '      - run: |',
      '          echo foo\\',
      '          #bar && reviewlatch ghost',
      '          reviewlatch status\\',
      '            --json',
    ].join('\r\n');
    expect(extractCommandContexts(crlfYaml, false)).toEqual([
      { line: 5, text: 'echo foo#bar && reviewlatch ghost' },
      { line: 7, text: 'reviewlatch status  --json' },
    ]);

    // 驗證 10,000 行連續反斜線續行以嚴格線性 O(n) 時間在 150ms 內完成。
    const cont10k = `${'echo hello \\\n'.repeat(10000)}done`;
    const md10k = `\`\`\`sh\n${cont10k}\n\`\`\``;
    extractCommandContexts('```sh\necho warm \\\ndone\n```', true);
    const t0 = performance.now();
    const joined10k = extractCommandContexts(md10k, true);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
    expect(joined10k.length).toBe(1);
    expect(joined10k[0].line).toBe(2);
    expect(joined10k[0].text.length).toBe('echo hello '.length * 10000 + 'done'.length);
    expect(joined10k[0].text.endsWith('echo hello done')).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extracts reference definitions with multiline CommonMark titles in O(n) time while rejecting unclosed titles across blanks', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'docs/multiline-ref-titles.md',
      [
        '<!-- 檔案用途：驗證跨行 CommonMark 參考連結標題提取與未閉合拒收；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Multiline Reference Titles',
        '',
        '[ref1]: missing-inline-title.md "Title',
        'on two lines"',
        '',
        '[ref2]:',
        '  missing-next-line-dest.md (Title',
        '  in parens)',
        '',
        '[ref3]: missing-next-line-title.md',
        "  'Standalone title",
        "  on two lines'",
        '[ref4]: missing-after-standalone.md',
        '',
        '> [ref5]: missing-blockquote-title.md "Quoted',
        '> title"',
        '',
        '[unclosed]: ignored-unclosed.md "Never closed',
        '',
        '[ref1] [ref2] [ref3] [ref4] [ref5] [unclosed]',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const broken = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/multiline-ref-titles.md')
      .map((f: { params?: { target?: string }; line: number }) => ({ target: f.params?.target, line: f.line }));

    expect(broken).toEqual([
      { target: 'missing-inline-title.md', line: 4 },
      { target: 'missing-next-line-dest.md', line: 7 },
      { target: 'missing-next-line-title.md', line: 11 },
      { target: 'missing-after-standalone.md', line: 14 },
      { target: 'missing-blockquote-title.md', line: 16 },
    ]);

    // 驗證數千行連續未閉合 title 參考定義仍維持線性時間，不發生 O(n^2) 重掃。
    const pathological = `${Array.from({ length: 4000 }, (_, i) => `[r${i}]: m${i}.md "unclosed`).join('\n')}\n`;
    extractMarkdownLinks('[a]: b.md "ok"');
    const t0 = performance.now();
    const links = extractMarkdownLinks(pathological);
    const elapsedMs = performance.now() - t0;
    expect(links).toEqual([]);
    expect(elapsedMs).toBeLessThan(150);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handles escaped space before #, YAML decoded backslash-newline continuations, and executable $(...) inside double quotes', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-shell-edge', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status"].includes(result.command)) throw new Error("cmd");',
        '  return { result, VALUE_FLAGS };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      '# 檔案用途：合成 Action；所在層：根目錄；主要關聯：package.json。\ninputs:\n  repository:\n    required: true\n',
    );

    writeFixture(
      dir,
      'docs/shell-edge-cases.md',
      [
        '<!-- 檔案用途：驗證跳脫空白、雙引號內可執行命令替換與字面字串隔離；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Shell Edge Cases',
        '',
        'Inline span with quoted command substitution: `out="$(bun run missing-span-dq)"`',
        '',
        '```sh',
        'echo a\\ #b; bun run missing-after-escaped-space',
        'echo a\\\\ #b; bun run ignored-after-real-comment',
        'echo ok # note && bun run ignored-comment',
        'out="$(bun run missing-fence-dq)"',
        'echo "prefix $(bun run missing-inner-dq) suffix"',
        'echo "bun run literal-dq-ignored"',
        'echo "\\$(bun run escaped-dq-ignored)"',
        '```',
      ].join('\n'),
    );

    writeFixture(
      dir,
      '.github/workflows/shell-edge-cases.yml',
      [
        '# 檔案用途：驗證 YAML 單行雙引號解碼續行與 run 區塊雙引號命令替換；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: Shell Edge Cases',
        'on: push',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: "echo foo\\\\\\n#bar && bun run missing-yaml-single-cont"',
        '      - run: "echo \'foo\\\\\\n#bar\' && bun run missing-yaml-sq"',
        '      - run: "echo ok # comment \\\\\\necho next && bun run missing-yaml-comment"',
        '      - run: |',
        '          out="$(bun run missing-yaml-block-dq)"',
        '          echo "bun run literal-yaml-ignored"',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const scriptFindings = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')
      .map((f: { path: string; line: number; params?: { script?: string } }) => ({
        path: f.path,
        line: f.line,
        script: f.params?.script,
      }));

    expect(scriptFindings).toEqual([
      { path: '.github/workflows/shell-edge-cases.yml', line: 8, script: 'missing-yaml-single-cont' },
      { path: '.github/workflows/shell-edge-cases.yml', line: 9, script: 'missing-yaml-sq' },
      { path: '.github/workflows/shell-edge-cases.yml', line: 10, script: 'missing-yaml-comment' },
      { path: '.github/workflows/shell-edge-cases.yml', line: 12, script: 'missing-yaml-block-dq' },
      { path: 'docs/shell-edge-cases.md', line: 4, script: 'missing-span-dq' },
      { path: 'docs/shell-edge-cases.md', line: 7, script: 'missing-after-escaped-space' },
      { path: 'docs/shell-edge-cases.md', line: 10, script: 'missing-fence-dq' },
      { path: 'docs/shell-edge-cases.md', line: 11, script: 'missing-inner-dq' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed on missing or JSON-null empirical summary, multiline shell quotes, escaped leading backticks, and Action flow/quoted with mappings', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-round3', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--config"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["check"].includes(result.command)) throw new Error("cmd");',
        '  return { result, VALUE_FLAGS };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      '# 檔案用途：合成 Action；所在層：根目錄；主要關聯：package.json。\ninputs:\n  repository:\n    required: true\n',
    );
    writeFixture(
      dir,
      'docs/empirical-150-audit.md',
      '<!-- 檔案用途：合成實證報告；所在層：研究文件；主要關聯：README.md。 -->\n# Empirical\n',
    );
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：合成英文專案入口；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
        '# Synthetic Repo',
        '',
        '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-374%2F374%20pass%20(0%25%20FP)-10b981?style=flat-square)',
        '',
        '[繁體中文](README.zh-TW.md) · [Security](docs/security.md) · [Benchmark](docs/adversarial-benchmark.md) · [Jump](#hardened-against-374-adversarial--control-cases)',
        '',
        '> - **57.7%** (1,720 / 2,980) had gaps; see [report](docs/empirical-150-audit.md).',
        '',
        '## Hardened Against 374 Adversarial & Control Cases',
        '',
        'Up to **374/374 passing adversarial and benign control cases**.',
      ].join('\n'),
    );

    // 1. 缺漏 docs/data/empirical-150-summary.json 時必須對 README 實證區塊回報 ORPHAN_DOC_METRIC（覆蓋全部六語文案）。
    for (const locale of SUPPORTED_LOCALES) {
      const missingEmpReport = runGardenCheck(dir, locale);
      expect(missingEmpReport.ok).toBe(false);
      expect(
        missingEmpReport.findings.some(
          (f: { code: string; path: string; line: number; message: string }) =>
            f.code === 'ORPHAN_DOC_METRIC' && f.path === 'README.md' && f.line === 8 && f.message.length > 0,
        ),
      ).toBe(true);
    }

    // 2. docs/data/empirical-150-summary.json 內容為合法 JSON `null` 時不可靜默放行。
    writeFixture(dir, 'docs/data/empirical-150-summary.json', 'null\n');
    const nullEmpReport = runGardenCheck(dir);
    expect(nullEmpReport.ok).toBe(false);
    expect(
      nullEmpReport.findings.some(
        (f: { code: string; path: string }) =>
          f.code === 'ORPHAN_DOC_METRIC' && f.path === 'docs/data/empirical-150-summary.json',
      ),
    ).toBe(true);

    // 補回合法 empirical summary 後驗證其餘四項解析修補。
    writeFixture(
      dir,
      'docs/data/empirical-150-summary.json',
      JSON.stringify({
        studyScope: { totalMergedPrs: 2980 },
        aggregate: {
          flaggedExcludingChecks: 1720,
          cleanExcludingChecks: 1260,
          flaggedMerged: 2500,
          cleanMerged: 480,
          unresolvedThreadsPrs: 300,
          approvedWithUnresolvedThreads: 120,
        },
      }),
    );

    writeFixture(
      dir,
      'docs/multiline-quotes-and-backticks.md',
      [
        '<!-- 檔案用途：驗證跨行引號奇偶性、跳脫前導反引號與大小寫無關 Action with 解析；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Edge Cases',
        '',
        'Escaped first backtick before code span: \\``bun run missing-escaped-tick` and \\```[ignored](nope.md)``',
        '',
        '```sh',
        'echo "line1',
        'bun run literal-inside-multiline-dq',
        'line3" && bun run missing-after-multiline-dq',
        'reviewlatch check \\',
        "  --config 'cfg-line1",
        "cfg-line2' \\",
        '  --bad-multiline-flag',
        '```',
      ].join('\n'),
    );

    writeFixture(
      dir,
      '.github/workflows/action-edge-cases.yml',
      [
        '# 檔案用途：驗證大小寫無關 uses、單行／跨行 flow with 與引號包覆鍵名；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: Action Edge Cases',
        'on: push',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: SunPoChin/ReviewLatch@v1',
        '        with: { repository: owner/repo, "bad-flow-dq": 1, \'bad-flow-sq\': { nested_ok: 2 }, bare-bad: true }',
        '      - uses: SUNPOCHIN/REVIEWLATCH@main',
        '        with:',
        '          "quoted-block-bad": yes',
        "          'single-quoted-bad': yes",
        '      - uses: sunpochin/reviewlatch@v1',
        '        with: {"bad-json-dq":"1",\'bad-json-sq\':2}',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const brokenLinks = report.findings.filter((f: { code: string }) => f.code === 'BROKEN_RELATIVE_LINK');
    expect(brokenLinks).toEqual([]);

    const scriptDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')
      .map((f: { path: string; line: number; params?: { script?: string } }) => ({
        path: f.path,
        line: f.line,
        script: f.params?.script,
      }));
    expect(scriptDrifts).toEqual([
      { path: 'docs/multiline-quotes-and-backticks.md', line: 4, script: 'missing-escaped-tick' },
      { path: 'docs/multiline-quotes-and-backticks.md', line: 9, script: 'missing-after-multiline-dq' },
    ]);

    const cliDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT')
      .map((f: { path: string; line: number; params?: { subcommand?: string; flag?: string } }) => ({
        path: f.path,
        line: f.line,
        subcommand: f.params?.subcommand,
        flag: f.params?.flag,
      }));
    expect(cliDrifts).toEqual([
      { path: 'docs/multiline-quotes-and-backticks.md', line: 10, subcommand: 'check', flag: '--bad-multiline-flag' },
    ]);

    const actionDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT')
      .map((f: { path: string; line: number; params?: { input?: string } }) => ({
        path: f.path,
        line: f.line,
        input: f.params?.input,
      }));
    expect(actionDrifts).toEqual([
      { path: '.github/workflows/action-edge-cases.yml', line: 9, input: 'bad-flow-dq' },
      { path: '.github/workflows/action-edge-cases.yml', line: 9, input: 'bad-flow-sq' },
      { path: '.github/workflows/action-edge-cases.yml', line: 9, input: 'bare-bad' },
      { path: '.github/workflows/action-edge-cases.yml', line: 12, input: 'quoted-block-bad' },
      { path: '.github/workflows/action-edge-cases.yml', line: 13, input: 'single-quoted-bad' },
      { path: '.github/workflows/action-edge-cases.yml', line: 15, input: 'bad-json-dq' },
      { path: '.github/workflows/action-edge-cases.yml', line: 15, input: 'bad-json-sq' },
    ]);

    // 驗證 10,000 行跨行 YAML flow `with: { ... }` 維持嚴格 O(n) 線性時間（< 150ms）。
    const flowLines = Array.from({ length: 10000 }, () => '          repository: owner/repo,');
    writeFixture(
      dir,
      '.github/workflows/large-flow-with.yml',
      [
        '# 檔案用途：驗證萬行跨行 flow with 線性時間解析；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: Large Flow With',
        'on: push',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: sunpochin/reviewlatch@v1',
        '        with: {',
        ...flowLines,
        '        }',
      ].join('\n'),
    );
    const t0 = performance.now();
    const perfReport = runGardenCheck(dir);
    const elapsedMs = performance.now() - t0;
    expect(perfReport.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(150);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('masks quoted CLI text, routes fenced block languages, folds YAML run: >, checks raw .. segments, and validates missing VALUE_FLAGS values', () => {
  const dir = createCleanSyntheticRepo();
  const outside = mkdtempSync(join(tmpdir(), 'rl-garden-outside-'));
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-r1', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--config", "--locale"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status", "check"].includes(result.command)) throw new Error("cmd");',
        '  const jsonFlag = argv.includes("--json");',
        '  return { result, jsonFlag };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      '# 檔案用途：合成 Action；所在層：根目錄；主要關聯：package.json。\ninputs:\n  repository:\n    required: true\n',
    );
    writeFixture(outside, 'secret.txt', 'synthetic');
    symlinkSync(outside, join(dir, 'linked-outside-dir'));

    writeFixture(
      dir,
      'docs/round1-guards.md',
      [
        '<!-- 檔案用途：驗證 Round 1 審查修正項目；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Round 1 Guards',
        '',
        '```sh',
        'echo "Run reviewlatch fails closed"',
        'env MSG="Run reviewlatch status ok" reviewlatch ghost-cmd --bad-flag',
        'reviewlatch status 42 --repo --bad-after-missing',
        'reviewlatch --help --locale',
        'reviewlatch status 42 --config',
        '```',
        '',
        '```yaml',
        'steps:',
        '  - name: Ensure reviewlatch blocks stale PRs',
        '    env:',
        '      NOTE: bun run helper',
        "    run: 'reviewlatch ghost-yaml-cmd'",
        "  - run: 'bun run missing-yaml-script'",
        '```',
        '',
        '```ts',
        '// reviewlatch ignores prose comments in TypeScript fences',
        'const msg = "bun run nonexistent-ts-script";',
        '```',
        '',
        '```markdown',
        'Run `reviewlatch ghost-md-cmd` when auditing.',
        '```',
        '',
        '- - -',
        '[spaced-ref]: missing-after-break.md',
        '[spaced-ref]',
        '[via-symlink](../linked-outside-dir/../README.md)',
        '[via-wrong-case](../DOCS/../README.md)',
        '[via-missing](../nonexistent/../README.md)',
      ].join('\n'),
    );

    writeFixture(
      dir,
      '.github/workflows/folded-run.yml',
      [
        '# 檔案用途：驗證 YAML folded block scalar 指令折疊與更深縮排行邊界；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: Folded Run',
        'on: push',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: >-',
        '          reviewlatch status 42',
        '          --repo acme/api',
        '          --bad-folded-flag',
        '      - run: >',
        '          bun run',
        '          missing-folded-script',
        '      - run: >',
        '          echo header',
        '            indented-line',
        '          reviewlatch ghost-after-indented',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const cliDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT')
      .map((f: { path: string; line: number; params?: { subcommand?: string; flag?: string } }) => ({
        path: f.path,
        line: f.line,
        subcommand: f.params?.subcommand,
        flag: f.params?.flag,
      }));
    expect(cliDrifts).toEqual([
      { path: '.github/workflows/folded-run.yml', line: 9, subcommand: 'status', flag: '--bad-folded-flag' },
      { path: '.github/workflows/folded-run.yml', line: 18, subcommand: 'ghost-after-indented', flag: undefined },
      { path: 'docs/round1-guards.md', line: 6, subcommand: 'ghost-cmd', flag: undefined },
      { path: 'docs/round1-guards.md', line: 7, subcommand: 'status', flag: '--repo' },
      { path: 'docs/round1-guards.md', line: 7, subcommand: 'status', flag: '--bad-after-missing' },
      { path: 'docs/round1-guards.md', line: 8, subcommand: '--help', flag: '--locale' },
      { path: 'docs/round1-guards.md', line: 9, subcommand: 'status', flag: '--config' },
      { path: 'docs/round1-guards.md', line: 17, subcommand: 'ghost-yaml-cmd', flag: undefined },
      { path: 'docs/round1-guards.md', line: 27, subcommand: 'ghost-md-cmd', flag: undefined },
    ]);

    const scriptDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')
      .map((f: { path: string; line: number; params?: { script?: string } }) => ({
        path: f.path,
        line: f.line,
        script: f.params?.script,
      }));
    expect(scriptDrifts).toEqual([
      { path: '.github/workflows/folded-run.yml', line: 13, script: 'missing-folded-script' },
      { path: 'docs/round1-guards.md', line: 18, script: 'missing-yaml-script' },
    ]);

    const linkDrifts = report.findings
      .filter((f: { code: string; path: string }) => (f.code === 'BROKEN_RELATIVE_LINK' || f.code === 'LINK_PATH_TRAVERSAL') && f.path === 'docs/round1-guards.md')
      .map((f: { code: string; line: number; params?: { target?: string } }) => ({
        code: f.code,
        line: f.line,
        target: f.params?.target,
      }));
    expect(linkDrifts).toEqual([
      { code: 'BROKEN_RELATIVE_LINK', line: 31, target: 'missing-after-break.md' },
      { code: 'LINK_PATH_TRAVERSAL', line: 33, target: '../linked-outside-dir/../README.md' },
      { code: 'BROKEN_RELATIVE_LINK', line: 34, target: '../DOCS/../README.md' },
      { code: 'BROKEN_RELATIVE_LINK', line: 35, target: '../nonexistent/../README.md' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('round 1 regressions: escaped multi-backticks, stepwise links, quote-aware HTML tags, thematic breaks, and nested-list fences', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reviewlatch-garden-r1-md-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'reviewlatch-garden-r1-out-'));
  try {
    writeFixture(dir, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'echo ok' } }));
    writeFixture(
      dir,
      'docs/ok.md',
      '<!-- 檔案用途：有效目標文件；所在層：測試文件；主要關聯：docs/cases.md。 -->\n# OK\n',
    );
    writeFixture(dir, '.git/HEAD', 'ref: refs/heads/main\n');
    writeFixture(dir, 'dist/index.mjs', '// 模擬建置產物\n');
    symlinkSync(outsideDir, join(dir, 'linked-outside'));

    writeFixture(
      dir,
      'docs/cases.md',
      [
        '<!-- 檔案用途：驗證第 1 輪審查回歸案例；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Cases',
        '',
        'Escaped leading tick masked: \\``[masked](missing-fp.md)`',
        'Escaped leading triple masked: \\```[masked2](missing-fp2.md)``',
        'Escaped leading tick exposes real link: \\``foo` [real](missing-fn.md)',
        'Literal escaped inside code span: `foo \\`` [still-real](missing-after-span.md)',
        '',
        'Symlink then dotdot: [s](../linked-outside/../docs/ok.md)',
        'Ghost then dotdot: [g](../ghost-dir/../docs/ok.md)',
        'Wrong case then dotdot: [c](../DOCS/../docs/ok.md)',
        'Backslash link: [bs](ok.md)',
        'Backslash relative: [bs2](..\\docs\\ok.md)',
        'Backslash encoded traversal: [bt](..%5C..%5C..%5Cetc%5Cpasswd)',
        'Backslash doubled traversal: [bt2](..\\\\..\\\\..\\\\etc\\\\passwd)',
        'Backslash raw dot-escape fails closed: [bt3](..\\..\\..\\etc\\passwd)',
        'Ignored git dir: [git](../.git/HEAD)',
        'Ignored dist dir: [dist](../dist/index.mjs)',
        'File trailing slash: [ts](ok.md/)',
        'File intermediate segment: [fi](ok.md/../ok.md)',
        'Valid dir links: [d](.) and [d2](./) and [d3](../docs/)',
        '',
        '<img alt="flow A -> B" src="missing-arrow.svg" />',
        '<a title="a -> b" href="../../etc/passwd">x</a>',
        '<a title="a < b" href="missing-lt.md">x</a>',
        '<img src=',
        '  "missing-multiline.svg" />',
        '<a href="missing-bt-link.md" title="it`s">Link</a> and [after-bt](missing-after-bt.md)',
        '[<img alt="range (0, 1]" src="ok.md">](missing-after-bracket.md)',
        '<span title="<a href=\'ignored-nested.md\'>">ok</span>',
        '',
        '- - -',
        '[ref-after-hr]: missing-after-hr.md',
        '',
        '10. Outer:',
        '    10. Inner:',
        '        ```sh',
        '        # [ignored-in-fence](missing-in-fence.md)',
        '        bun run missing-nested-script',
        '        ```',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);
    const linkTargets = report.findings
      .filter((f: { code: string }) => f.code === 'BROKEN_RELATIVE_LINK' || f.code === 'LINK_PATH_TRAVERSAL')
      .map((f: { code: string; params?: { target?: string } }) => `${f.code}:${f.params?.target}`);

    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-fn.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-after-span.md');
    expect(linkTargets).not.toContain('BROKEN_RELATIVE_LINK:missing-fp.md');
    expect(linkTargets).not.toContain('BROKEN_RELATIVE_LINK:missing-fp2.md');
    expect(linkTargets).toContain('LINK_PATH_TRAVERSAL:../linked-outside/../docs/ok.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:../ghost-dir/../docs/ok.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:../DOCS/../docs/ok.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:..\\docs\\ok.md');
    expect(linkTargets).toContain('LINK_PATH_TRAVERSAL:..%5C..%5C..%5Cetc%5Cpasswd');
    expect(linkTargets).toContain('LINK_PATH_TRAVERSAL:..\\\\..\\\\..\\\\etc\\\\passwd');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:..\\..\\..\\etc\\passwd');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:../.git/HEAD');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:../dist/index.mjs');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:ok.md/');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:ok.md/../ok.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-arrow.svg');
    expect(linkTargets).toContain('LINK_PATH_TRAVERSAL:../../etc/passwd');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-lt.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-multiline.svg');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-bt-link.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-after-bt.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-after-bracket.md');
    expect(linkTargets).not.toContain('BROKEN_RELATIVE_LINK:ignored-nested.md');
    expect(linkTargets).toContain('BROKEN_RELATIVE_LINK:missing-after-hr.md');
    expect(linkTargets).not.toContain('BROKEN_RELATIVE_LINK:missing-in-fence.md');
    expect(linkTargets).not.toContain('BROKEN_RELATIVE_LINK:.');
    expect(linkTargets).not.toContain('BROKEN_RELATIVE_LINK:./');
    expect(linkTargets).not.toContain('BROKEN_RELATIVE_LINK:../docs/');

    const scriptFindings = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')
      .map((f: { params?: { script?: string } }) => f.params?.script);
    expect(scriptFindings).toEqual(['missing-nested-script']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('round 1 regressions: benchmark comma/single-digit ratios, test counter, missing empirical JSON, and 6-locale benchmarkNote', () => {
  const dirComma = mkdtempSync(join(tmpdir(), 'reviewlatch-garden-r1-comma-'));
  const dirSingle = mkdtempSync(join(tmpdir(), 'reviewlatch-garden-r1-single-'));
  const dirSkip = mkdtempSync(join(tmpdir(), 'reviewlatch-garden-r1-skip-'));
  try {
    // 千分位 1,024/1,024 與遺失 empirical JSON fail-closed 驗證
    writeFixture(dirComma, 'docs/adversarial-benchmark.md', [
      '<!-- 檔案用途：千分位基準測試；所在層：測試文件；主要關聯：tests/unit/adversarial-benchmark.test.ts。 -->',
      '## Wave 1',
      '- Result: **1,024/1,024**',
      '- Verified `1,024` synthetic cases in `tests/unit/adversarial-benchmark.test.ts`.',
    ].join('\n'));
    writeFixture(dirComma, 'tests/unit/adversarial-benchmark.test.ts', [
      '// 檔案用途：合成基準測試；所在層：單元測試；主要關聯：docs/adversarial-benchmark.md。',
      'const QUOTE_RE = /"/;',
      'const tpl = `prefix ${test("tpl-real", () => {})} \'suffix\'`;',
      'void QUOTE_RE; void tpl;',
    ].join('\n'));
    writeFixture(dirComma, 'README.md', [
      '<!-- 檔案用途：英文 README；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
      '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-1,024%2F1,024%20pass-10b981)',
      '## Hardened Against 1,024 Adversarial & Control Cases',
      'Up to **1,024/1,024 passing adversarial cases** (stale **1,000/1,000 passing adversarial cases**).',
      '> Empirical note referencing [audit](docs/empirical-150-audit.md).',
    ].join('\n'));
    writeFixture(dirComma, 'docs/empirical-150-audit.md', '<!-- 檔案用途：實證報告；所在層：測試文件；主要關聯：README.md。 -->\n# Audit\n');

    const commaReport = runGardenCheck(dirComma);
    const commaCodes = commaReport.findings.map((f: { code: string; messageKey: string }) => `${f.code}:${f.messageKey}`);
    expect(commaCodes).not.toContain('BENCHMARK_COUNT_DRIFT:missingAuthoritativeRatio');
    expect(commaCodes).not.toContain('ORPHAN_DOC_METRIC:emptyBenchTestSuite');
    expect(commaCodes).toContain('BENCHMARK_COUNT_DRIFT:proseRatioDrift');
    expect(commaCodes).toContain('ORPHAN_DOC_METRIC:empiricalMissingSummaryFile');

    // 個位數總題數 5/5、遺失測試檔 fail-closed，以及六語系 passed benchmarkNote 檢查
    writeFixture(dirSingle, 'docs/adversarial-benchmark.md', [
      '<!-- 檔案用途：個位數基準測試；所在層：測試文件；主要關聯：tests/unit/adversarial-benchmark.test.ts。 -->',
      '## Wave 1',
      '- Result: **5/5**',
      '- Reworded verification note without exact phrase.',
    ].join('\n'));
    writeFixture(dirSingle, 'README.md', [
      '<!-- 檔案用途：英文 README；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
      '![Adversarial](https://img.shields.io/badge/adversarial%20benchmark-5%2F5%20pass-10b981)',
      '## Hardened Against 5 Adversarial & Control Cases',
      'Currently **5/5 passing adversarial cases**.',
    ].join('\n'));
    const singleMissing = runGardenCheck(dirSingle);
    expect(singleMissing.findings.map((f: { messageKey: string }) => f.messageKey)).toEqual(['missingBenchTestFile']);

    writeFixture(dirSingle, 'tests/unit/adversarial-benchmark.test.ts', [
      '// 檔案用途：個位數測試檔；所在層：單元測試；主要關聯：docs/adversarial-benchmark.md。',
      'test("single", () => {});',
    ].join('\n'));
    const singleClean = runGardenCheck(dirSingle);
    expect(singleClean.ok).toBe(true);
    for (const loc of ['zh', 'id', 'ja', 'ko', 'es'] as const) {
      const rendered = formatHumanReport(singleClean, loc);
      expect(rendered).not.toContain('adversarial benchmark=');
      expect(rendered).toContain('5/5');
    }
    expect(formatHumanReport(singleClean, 'en')).toContain(', adversarial benchmark=5/5).');

    // 全數 .skip/.todo 不算可執行測試，且 1.3 MB 大量測試呼叫需維持線性 O(n) 耗時
    writeFixture(dirSkip, 'docs/adversarial-benchmark.md', [
      '<!-- 檔案用途：略過測試偵測；所在層：測試文件；主要關聯：tests/unit/adversarial-benchmark.test.ts。 -->',
      '## Wave 1',
      '- Result: **2/2**',
    ].join('\n'));
    writeFixture(dirSkip, 'tests/unit/adversarial-benchmark.test.ts', [
      '// 檔案用途：僅有 skip/todo；所在層：單元測試；主要關聯：docs/adversarial-benchmark.md。',
      'test.skip("a", () => {});',
      'it.todo("b");',
    ].join('\n'));
    const skipReport = runGardenCheck(dirSkip);
    expect(skipReport.findings.map((f: { messageKey: string }) => f.messageKey)).toContain('emptyBenchTestSuite');

    writeFixture(dirSkip, 'tests/unit/adversarial-benchmark.test.ts', `// 檔案用途：效能壓測；所在層：單元測試；主要關聯：docs/adversarial-benchmark.md。\n${'it(()=>{});\n'.repeat(100_000)}`);
    const t0 = performance.now();
    const perfReport = runGardenCheck(dirSkip);
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(perfReport.ok).toBe(true);
  } finally {
    rmSync(dirComma, { recursive: true, force: true });
    rmSync(dirSingle, { recursive: true, force: true });
    rmSync(dirSkip, { recursive: true, force: true });
  }
});

test('round 1 regressions: CLI quoting/redirection/missing values/root docs, bun space flags, and YAML action edge cases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reviewlatch-garden-r1-cli-'));
  try {
    writeFixture(dir, 'package.json', JSON.stringify({ name: 'fixture', scripts: { test: 'echo ok', build: 'echo b' } }));
    writeFixture(dir, 'src/cli.ts', [
      '// 檔案用途：合成 CLI 契約；所在層：CLI；主要關聯：scripts/garden-check.mjs。',
      'const VALUE_FLAGS = new Set(["--repo", "--locale"]);',
      'export function parseArgs(argv: string[]) {',
      '  const result = { command: argv[0] ?? "" };',
      '  if (!["status", "audit-history"].includes(result.command)) throw new Error("cmd");',
      '  return { result, VALUE_FLAGS };',
      '}',
    ].join('\n'));
    writeFixture(dir, 'action.yml', [
      '# 檔案用途：驗證註解含 {}、4 空白縮排與引號鍵名；所在層：根目錄；主要關聯：package.json。',
      'inputs: # avoid {}',
      '    "repository":',
      '        required: true',
    ].join('\n'));
    writeFixture(dir, 'CONTRIBUTING.md', [
      '<!-- 檔案用途：驗證根目錄文件納入指令檢查；所在層：根目錄；主要關聯：src/cli.ts。 -->',
      '```sh',
      'node src/cli.ts audit_history --repo o/r',
      'bun dist/cli.mjs STATUS',
      'npx reviewlatch@1.0.0 --bad_flag',
      'echo "Note: reviewlatch is ready"',
      'reviewlatch --help >/dev/null 2>&1',
      'reviewlatch --help --locale fr',
      'reviewlatch --help --locale',
      'reviewlatch status 1 --repo --bad-flag',
      'bun run --cwd . test',
      'bun run --filter app build',
      'bun run --shell system test',
      'bun run -F app missing-bun-script',
      '```',
    ].join('\n'));
    writeFixture(dir, '.github/workflows/bare-step.yml', [
      '# 檔案用途：驗證裸 - step 與引號 with 鍵名；所在層：測試工作流；主要關聯：action.yml。',
      'name: Bare Step',
      'on: push',
      'jobs:',
      '  j:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      -',
      '        uses: sunpochin/reviewlatch@v1',
      '        with:',
      '          repository: owner/repo',
      '          "bogus_input": true',
      "          'another_bad': 1",
    ].join('\n'));

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const scripts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_SCRIPT_DRIFT')
      .map((f: { params?: { script?: string } }) => f.params?.script);
    expect(scripts).toEqual(['missing-bun-script']);

    const cliDrift = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT')
      .map((f: { params?: { subcommand?: string; flag?: string } }) => f.params?.flag ?? f.params?.subcommand);
    expect(cliDrift).toEqual([
      'audit_history',
      'STATUS',
      '--bad_flag',
      '--locale fr',
      '--locale',
      '--repo',
      '--bad-flag',
    ]);

    const actionDrift = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT')
      .map((f: { params?: { input?: string } }) => f.params?.input);
    expect(actionDrift).toEqual(['bogus_input', 'another_bad']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fixes Round 2 findings: folded endLine/blank absorption, backtick cmdsub, JSON/spaced/next-line Action flow with, and file/ traversal', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-r2', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status", "check"].includes(result.command)) throw new Error("cmd");',
        '  const jsonFlag = argv.includes("--json");',
        '  return { result, jsonFlag };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      '# 檔案用途：合成 Action；所在層：根目錄；主要關聯：package.json。\ninputs:\n  repository:\n    required: true\n',
    );

    writeFixture(
      dir,
      'docs/round2-guards.md',
      [
        '<!-- 檔案用途：驗證 Round 2 審查修正項目；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Round 2 Guards',
        '',
        '```sh',
        'echo `reviewlatch status 42` -n',
        'printf \'%s\\n\' `reviewlatch status 42` --outer-flag',
        'OUT=`reviewlatch status 42 --repo`',
        'OUT="`reviewlatch status 42 --bad-bt-dq`"',
        '```',
        '',
        '[trail-slash](security.md/)',
        '[trail-dot](security.md/.)',
        '[file-parent](../README.md/../docs/security.md)',
      ].join('\n'),
    );
    writeFixture(dir, 'docs/security.md', '<!-- 檔案用途：合成安全文件；所在層：文件；主要關聯：README.md。 -->\n# Security\n');

    writeFixture(
      dir,
      '.github/workflows/round2-yaml.yml',
      [
        '# 檔案用途：驗證 folded YAML endLine、空行吸收與 JSON/次行 flow with 掃描；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: Round 2 YAML',
        'on: push',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: >',
        '          reviewlatch status',
        '          42 \\',
        '            --bad-folded-more-indent',
        '      - run: >',
        '          reviewlatch status 42 \\',
        '',
        '          --bad-folded-after-blank',
        '      - uses: sunpochin/reviewlatch@v1',
        '        with: {"repository":"owner/repo","bogus-json":"1","bogus-arr":[1], "bogus-spaced" : 1}',
        '      - uses: sunpochin/reviewlatch@v1',
        '        with:',
        '          { bogus-next-line: 1 }',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    const cliDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT')
      .map((f: { path: string; line: number; params?: { subcommand?: string; flag?: string } }) => ({
        path: f.path,
        line: f.line,
        subcommand: f.params?.subcommand,
        flag: f.params?.flag,
      }));
    expect(cliDrifts).toEqual([
      { path: '.github/workflows/round2-yaml.yml', line: 9, subcommand: 'status', flag: '--bad-folded-more-indent' },
      { path: '.github/workflows/round2-yaml.yml', line: 13, subcommand: 'status', flag: '--bad-folded-after-blank' },
      { path: 'docs/round2-guards.md', line: 7, subcommand: 'status', flag: '--repo' },
      { path: 'docs/round2-guards.md', line: 8, subcommand: 'status', flag: '--bad-bt-dq' },
    ]);

    const actionDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT')
      .map((f: { path: string; line: number; params?: { input?: string } }) => ({
        path: f.path,
        line: f.line,
        input: f.params?.input,
      }));
    expect(actionDrifts).toEqual([
      { path: '.github/workflows/round2-yaml.yml', line: 17, input: 'bogus-json' },
      { path: '.github/workflows/round2-yaml.yml', line: 17, input: 'bogus-arr' },
      { path: '.github/workflows/round2-yaml.yml', line: 17, input: 'bogus-spaced' },
      { path: '.github/workflows/round2-yaml.yml', line: 20, input: 'bogus-next-line' },
    ]);

    const linkDrifts = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/round2-guards.md')
      .map((f: { line: number; params?: { target?: string } }) => ({ line: f.line, target: f.params?.target }));
    expect(linkDrifts).toEqual([
      { line: 11, target: 'security.md/' },
      { line: 12, target: 'security.md/.' },
      { line: 13, target: '../README.md/../docs/security.md' },
    ]);

    // 驗證 5,000 行未閉合 flow mapping `with: {` 維持線性 O(M) 耗時。
    const hugeFlow = [
      '# 檔案用途：合成效能測試；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
      'jobs:',
      '  j:',
      '    steps:',
      '      - uses: sunpochin/reviewlatch@v1',
      '        with: {',
      ...Array.from({ length: 5000 }, (_, i) => `          k${i}: ${i},`),
    ].join('\n');
    writeFixture(dir, '.github/workflows/huge-flow.yml', hugeFlow);
    const t0 = performance.now();
    const perfReport = runGardenCheck(dir);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(perfReport.findings.filter((f: { path: string }) => f.path === '.github/workflows/huge-flow.yml').length).toBe(5000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fixes remaining Round 2 findings: flow quote #, redirections, dynamic --locale, HTML backslash, nested ref-defs, CLI regex, YAML indent, HTML tail comment, TS regex, tab list indent, flow inputs', () => {
  const dir = createCleanSyntheticRepo();
  try {
    writeFixture(
      dir,
      'package.json',
      JSON.stringify({ name: 'synthetic-r2b', private: true, scripts: { test: 'bun test' } }),
    );
    writeFixture(
      dir,
      'src/cli.ts',
      [
        '/* 檔案用途：合成 CLI 入口；所在層：CLI；主要關聯：package.json。 */',
        'const VALUE_FLAGS = new Set(["--repo", "--locale"]);',
        'export function parse(argv: string[]) {',
        '  const result = { command: argv[0] ?? "" };',
        '  if (!["status", "check"].includes(result.command)) throw new Error("cmd");',
        '  const jsonFlag = argv.includes("--json");',
        '  return { result, jsonFlag };',
        '}',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'action.yml',
      [
        '# 檔案用途：合成 Action（含 flow input）；所在層：根目錄；主要關聯：package.json。',
        'inputs:',
        '  repository:',
        '    required: true',
        '  mode: { description: "flow input" }',
      ].join('\n'),
    );

    // 驗證權威基準 + if/while/obj.if 後方正則字面值不吞沒測試呼叫。
    writeFixture(
      dir,
      'docs/adversarial-benchmark.md',
      [
        '<!-- 檔案用途：合成基準文件；所在層：文件；主要關聯：tests/unit/adversarial-benchmark.test.ts。 -->',
        '## Round 1',
        'Result: **1,000/1,000**',
        'Verified `1,000` cases in `tests/unit/adversarial-benchmark.test.ts`.',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'tests/unit/adversarial-benchmark.test.ts',
      [
        '/* 檔案用途：合成基準測試；所在層：測試；主要關聯：docs/adversarial-benchmark.md。 */',
        'declare function test(name: string, fn: () => void): void;',
        'const x = true;',
        'const obj = { if: (v: boolean) => (v ? 4 : 2) };',
        'if (x) /"/.exec("a"); test("after-if-regex", () => {});',
        'while (!x) /"/.exec("a"); test("after-while-regex", () => {});',
        'const q = obj.if(x) / 2; test("after-dot-if", () => {}); const r = 1 / 2;',
        'void q; void r;',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'README.md',
      [
        '<!-- 檔案用途：合成英文 README；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
        '![badge](https://img.shields.io/badge/adversarial%20benchmark-1000%2F1000-brightgreen)',
        '# Hardened Against 1,000+ Adversarial Cases',
        'Round 10 saw 300/300 cases; Round 5 reached 1,000/1,000 passing adversarial cases.',
        'Round 5 reached 900/900 passing adversarial cases.',
      ].join('\n'),
    );
    writeFixture(
      dir,
      'README.zh-TW.md',
      [
        '<!-- 檔案用途：合成繁中 README；所在層：根目錄；主要關聯：docs/adversarial-benchmark.md。 -->',
        '![badge](https://img.shields.io/badge/adversarial%20benchmark-1000%2F1000-brightgreen)',
        '# 經過 1,000+ 題紅藍對抗',
        '第 10 輪 300/300 題；第 5 輪目前達 1,000/1,000。',
        '第 5 輪目前達 900/900。',
      ].join('\n'),
    );

    writeFixture(dir, 'docs/ok.md', '<!-- 檔案用途：合成目標文件；所在層：文件；主要關聯：README.md。 -->\n# OK\n');
    writeFixture(
      dir,
      'docs/round2b.md',
      [
        '<!-- 檔案用途：驗證 Round 2 其餘修正；所在層：測試文件；主要關聯：scripts/garden-check.mjs。 -->',
        '# Round 2b',
        '',
        '<a href="../docs\\/ok.md">bad-html-bs</a>',
        '<a href="https\\://example.com">bad-html-scheme</a>',
        '<a href="ok.md\\#frag">bad-html-frag-bs</a>',
        '',
        '10. [ref10]: missing-10.md',
        '    [ref10-next]:',
        '      missing-10-next.md',
        '- outer',
        '  - [ref-nested]:',
        '      missing-nested.md',
        '10. [ref-under]:',
        '  should-not-pair.md',
        '',
        '```sh',
        'reviewlatch status 42 2>&1 --bad-after-redir',
        'reviewlatch status 42 --repo 2>&1 acme/api',
        'reviewlatch status 42 &>out.log --bad-amp-redir',
        'reviewlatch status 42 &>>out.log --bad-amp-append',
        'reviewlatch status 42 --repo acme/api --locale $LOCALE',
        'reviewlatch status 42 --repo acme/api --locale $(echo en)',
        'reviewlatch status 42 --repo acme/api --locale <LOCALE>',
        'reviewlatch status 42 --repo acme/api --locale "${{ inputs.locale }}"',
        'reviewlatch status 42 --repo acme/api --locale ${{ inputs.locale }}',
        'reviewlatch --help --locale $LOCALE',
        'reviewlatch --help --locale fr',
        'reviewlatch status 42 --locale fr',
        'bun run --inspect test tests/unit',
        'bun run --inspect-wait bogus-wait',
        'bun run --inspect-brk bogus-brk',
        'bun run src/cli.ts status --bad-bun-run',
        'npx -y reviewlatch@latest status --bad-npx',
        'bunx --bun reviewlatch@1.0.0 status --bad-bunx',
        '```',
        '',
        '<!-- closed --> <!-- unclosed',
        '```sh',
        'reviewlatch status 42 --ignored-inside-second-comment',
        '```',
        '-->',
        '',
        '~~~~markdown',
        '```yaml',
        'steps:',
        '  - uses: sunpochin/reviewlatch@v1',
        '    with:',
        '      mode: fast',
        '      bogus-nested-yaml: 1',
        '```',
        '~~~~',
      ].join('\n'),
    );

    writeFixture(
      dir,
      '.github/workflows/round2b.yml',
      [
        '# 檔案用途：驗證 flow quote #、明確縮排指示與 flow input；所在層：測試工作流；主要關聯：scripts/garden-check.mjs。',
        'name: Round 2b',
        'on: push',
        'jobs:',
        '  verify:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: sunpochin/reviewlatch@v1',
        '        with: { repository: "line1',
        '# closing line"',
        '          , bogus-after-hash: 1, mode: ok }',
        '      - uses: sunpochin/reviewlatch@v1',
        '        run: >2',
        '            echo first',
        '          reviewlatch status 42 \\',
        '            --bad-explicit-ind',
        '        with:',
        '          bogus-after-ind-run: 1',
      ].join('\n'),
    );

    const report = runGardenCheck(dir);
    expect(report.ok).toBe(false);

    // 確認 if/while/obj.if 後的正則字面值沒有觸發 emptyBenchTestSuite。
    expect(report.findings.some((f: { messageKey?: string }) => f.messageKey === 'emptyBenchTestSuite')).toBe(false);

    // 確認千分位與雙位數輪次修正後，900/900 現行描述仍觸發漂移而 Round 10 / 第 10 輪歷史描述不誤報。
    const proseDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'BENCHMARK_COUNT_DRIFT')
      .map((f: { path: string; line: number }) => ({ path: f.path, line: f.line }));
    expect(proseDrifts).toEqual([
      { path: 'README.md', line: 5 },
      { path: 'README.zh-TW.md', line: 5 },
    ]);

    const linkDrifts = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'BROKEN_RELATIVE_LINK' && f.path === 'docs/round2b.md')
      .map((f: { line: number; params?: { target?: string } }) => ({ line: f.line, target: f.params?.target }));
    expect(linkDrifts).toEqual([
      { line: 4, target: '../docs\\/ok.md' },
      { line: 5, target: 'https\\://example.com' },
      { line: 6, target: 'ok.md\\#frag' },
      { line: 8, target: 'missing-10.md' },
      { line: 9, target: 'missing-10-next.md' },
      { line: 12, target: 'missing-nested.md' },
    ]);

    const scriptDrifts = report.findings
      .filter((f: { code: string; path: string }) => f.code === 'DOC_SCRIPT_DRIFT' && f.path === 'docs/round2b.md')
      .map((f: { params?: { script?: string } }) => f.params?.script);
    expect(scriptDrifts).toEqual(['bogus-wait', 'bogus-brk']);

    const cliDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_CLI_DRIFT')
      .map((f: { path: string; line: number; params?: { flag?: string } }) => ({
        path: f.path,
        line: f.line,
        flag: f.params?.flag,
      }));
    expect(cliDrifts).toEqual([
      { path: '.github/workflows/round2b.yml', line: 15, flag: '--bad-explicit-ind' },
      { path: 'docs/round2b.md', line: 18, flag: '--bad-after-redir' },
      { path: 'docs/round2b.md', line: 20, flag: '--bad-amp-redir' },
      { path: 'docs/round2b.md', line: 21, flag: '--bad-amp-append' },
      { path: 'docs/round2b.md', line: 28, flag: '--locale fr' },
      { path: 'docs/round2b.md', line: 29, flag: '--locale fr' },
      { path: 'docs/round2b.md', line: 33, flag: '--bad-bun-run' },
      { path: 'docs/round2b.md', line: 34, flag: '--bad-npx' },
      { path: 'docs/round2b.md', line: 35, flag: '--bad-bunx' },
    ]);

    const actionDrifts = report.findings
      .filter((f: { code: string }) => f.code === 'DOC_ACTION_INPUT_DRIFT')
      .map((f: { path: string; line: number; params?: { input?: string } }) => ({
        path: f.path,
        line: f.line,
        input: f.params?.input,
      }));
    expect(actionDrifts).toEqual([
      { path: '.github/workflows/round2b.yml', line: 11, input: 'bogus-after-hash' },
      { path: '.github/workflows/round2b.yml', line: 18, input: 'bogus-after-ind-run' },
      { path: 'docs/round2b.md', line: 50, input: 'bogus-nested-yaml' },
    ]);

    // 確認清單縮排門檻 > 4 時，清單內的 `  \t`（僅 4 欄）不會延續 activeIndentedCode（CommonMark §2.2）。
    const maskedTab = maskMarkdownInternal('- item\n\n      code line\n  \tvisible-after-tab\n');
    expect(maskedTab).toContain('visible-after-tab');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
