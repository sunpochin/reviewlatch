// 檔案用途：以合成假資料離線驗證「Review 糾正 → 確定性規則」編譯器之跨 PR 去重門檻、三種規則骨架語法安全性、反注入跳脫與符號連結防護；所在層：單元測試；主要關聯：scripts/finding-to-rule.mjs、docs/rfc-finding-to-rule.md。

import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'bun:test';
import {
  compileFindingsToRules,
  InputError,
  main,
  MAX_INPUT_BYTES,
  parseCliArgs,
  parseFindingBundle,
  parseStrictJson,
  serializeInertJson,
  TARGET_KINDS,
} from '../../scripts/finding-to-rule.mjs';

const WORKTREE_ROOT = resolve(import.meta.dir, '../..');
const SCRIPT_PATH = join(WORKTREE_ROOT, 'scripts', 'finding-to-rule.mjs');

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'rl-f2r-'));
}

// 僅使用 node --check 進行純 V8 ESM 語法解析，完全不執行生成的程式碼內容。
function assertValidMjsSyntaxWithoutExecuting(dir: string, fileName: string, content: string): string {
  const filePath = join(dir, fileName);
  writeFileSync(filePath, content, 'utf8');
  const check = spawnSync('node', ['--check', filePath], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
  });
  expect(check.stderr).toBe('');
  expect(check.status).toBe(0);
  return filePath;
}

// 從生成的骨架原始碼擷取 Object.freeze(...) 內的純 JSON 字面量，以 JSON.parse 驗證資料完整性而不執行不可信 payload。
function extractRuleSpecWithoutExecuting(content: string): Record<string, unknown> {
  const prefix = 'export const RULE_SPEC = Object.freeze(';
  const start = content.indexOf(prefix);
  expect(start).toBeGreaterThanOrEqual(0);
  const jsonStart = start + prefix.length;
  const end = content.indexOf(');\n', jsonStart);
  expect(end).toBeGreaterThan(jsonStart);
  const rawJson = content.slice(jsonStart, end);
  // 同時以 new Function 僅做腳本語法編譯檢查（不呼叫回傳函式），雙重確認運算式本身合法且未執行。
  const compiledOnly = new Function(`return (${rawJson});`);
  expect(typeof compiledOnly).toBe('function');
  return JSON.parse(rawJson);
}

test('recurrence threshold: skips single occurrence and noisy same-PR repeats, promotes distinct PRs deterministically', () => {
  const bundle = {
    schemaVersion: 1,
    repository: 'acme-synth/demo-app',
    findings: [
      // 單次出現：應以 below_min_count 跳過。
      {
        prId: '#101',
        ruleKey: 'single-occurrence-check',
        targetKind: 'eslint-rule',
        severity: 'P2',
        category: 'type-safety',
        title: 'Single PR observation should not promote prematurely',
        remediation: 'Narrow the function parameter type at the boundary.',
      },
      // 同一 PR 重複出現三次（混合 #105、105 與大小寫倉庫前綴）：必須折疊為 1 個 distinct PR 並以 single_pr_repeat 跳過。
      {
        prId: '#105',
        ruleKey: 'noisy-single-pr-rule',
        targetKind: 'cli-check',
        severity: 'P1',
        category: 'io-safety',
        title: 'Repeated comment inside one noisy PR',
        remediation: 'Validate lstatSync before opening file.',
      },
      {
        prId: '105',
        ruleKey: 'noisy-single-pr-rule',
        targetKind: 'cli-check',
        severity: 'P1',
        category: 'io-safety',
        title: 'Repeated comment inside one noisy PR',
        remediation: 'Validate lstatSync before opening file.',
      },
      {
        prId: 'ACME-SYNTH/DEMO-APP#105',
        ruleKey: 'noisy-single-pr-rule',
        targetKind: 'cli-check',
        severity: 'P0',
        category: 'io-safety',
        title: 'Repeated comment inside one noisy PR',
        remediation: 'Validate lstatSync before opening file.',
      },
      {
        prId: 'pr-105',
        ruleKey: 'noisy-single-pr-rule',
        targetKind: 'cli-check',
        severity: 'P1',
        category: 'io-safety',
        title: 'Repeated comment inside one noisy PR',
        remediation: 'Validate lstatSync before opening file.',
      },
      // 跨兩個不同 PR (#201, #202) 出現：應晉升為規則提案，且取最高嚴重度 P0。
      {
        prId: '#202',
        ruleKey: 'require-nofollow-read',
        targetKind: 'contract-test',
        severity: 'P2',
        category: 'io-safety',
        title: 'File reader skips O_NOFOLLOW flag',
        remediation: 'Open untrusted paths with O_RDONLY | O_NOFOLLOW and verify fstatSync(fd).isFile().',
        filePath: 'src/reader-b.ts',
      },
      {
        prId: '#201',
        ruleKey: 'require-nofollow-read',
        targetKind: 'contract-test',
        severity: 'P0',
        category: 'io-safety',
        title: 'File reader must enforce O_NOFOLLOW and byte limit',
        remediation: 'Check lstatSync size limit first, then open with O_NOFOLLOW and re-verify fstatSync.',
        patternHint: 'readFileSync(',
        filePath: 'src/reader-a.ts',
      },
    ],
  };

  const report = compileFindingsToRules(bundle, { minCount: 2 });
  expect(report.requiresHumanReview).toBe(true);
  expect(report.summary).toEqual({
    totalFindings: 7,
    distinctGroups: 3,
    promotedCount: 1,
    skippedCount: 2,
  });

  expect(report.proposals.length).toBe(1);
  const promoted = report.proposals[0]!;
  expect(promoted.ruleKey).toBe('require-nofollow-read');
  expect(promoted.targetKind).toBe('contract-test');
  expect(promoted.severity).toBe('P0');
  expect(promoted.distinctPrCount).toBe(2);
  expect(promoted.distinctPrIds).toEqual(['#201', '#202']);
  expect(promoted.observedPaths).toEqual(['src/reader-a.ts', 'src/reader-b.ts']);
  expect(promoted.suggestedFileName).toBe('require-nofollow-read.contract.test.mjs');

  expect(report.skipped).toEqual([
    {
      ruleKey: 'noisy-single-pr-rule',
      targetKind: 'cli-check',
      reason: 'single_pr_repeat',
      distinctPrCount: 1,
      totalOccurrences: 4,
      distinctPrIds: ['#105'],
    },
    {
      ruleKey: 'single-occurrence-check',
      targetKind: 'eslint-rule',
      reason: 'below_min_count',
      distinctPrCount: 1,
      totalOccurrences: 1,
      distinctPrIds: ['#101'],
    },
  ]);

  // 提高門檻至 --min-count 3 時，2 個 distinct PR 亦不應晉升。
  const stricter = compileFindingsToRules(bundle, { minCount: 3 });
  expect(stricter.proposals.length).toBe(0);
  expect(stricter.skipped.length).toBe(3);

  // 將輸入陣列完全反轉後重編譯，輸出的 JSON 位元組必須 100% 相同（順序無關確定性）。
  const reversedBundle = {
    ...bundle,
    findings: [...bundle.findings].reverse(),
  };
  const reversedReport = compileFindingsToRules(reversedBundle, { minCount: 2 });
  expect(JSON.stringify(reversedReport)).toBe(JSON.stringify(report));
});

test('emits all 3 targetKind stubs with valid ESM syntax and concrete agent remediation guidance', async () => {
  const dir = makeTempDir();
  try {
    const findings = TARGET_KINDS.flatMap((targetKind) => [
      {
        prId: 'acme-synth/core#11',
        ruleKey: `guard-${targetKind}`,
        targetKind,
        severity: 'P1',
        category: 'trust-boundary',
        title: `Enforce fail-closed validation for ${targetKind} ({{placeholder}})`,
        remediation: `Replace implicit fallback with explicit InputError rejection when ${targetKind} input is missing.`,
        patternHint: 'fallback ?? defaultVal',
        filePath: 'src/boundary.ts',
      },
      {
        prId: 'acme-synth/core#19',
        ruleKey: `guard-${targetKind}`,
        targetKind,
        severity: 'P1',
        category: 'trust-boundary',
        title: `Enforce fail-closed validation for ${targetKind} ({{placeholder}})`,
        remediation: `Replace implicit fallback with explicit InputError rejection when ${targetKind} input is missing.`,
      },
    ]);

    const report = compileFindingsToRules({ schemaVersion: 1, findings }, { minCount: 2 });
    expect(report.proposals.length).toBe(3);

    for (const proposal of report.proposals) {
      const stubPath = assertValidMjsSyntaxWithoutExecuting(dir, proposal.suggestedFileName, proposal.content);
      const extractedSpec = extractRuleSpecWithoutExecuting(proposal.content);
      expect(extractedSpec.ruleKey).toBe(proposal.ruleKey);
      expect(extractedSpec.remediation).toBe(proposal.remediation);

      // 對已知安全的合成測試骨架驗證其匯出契約與結構化 remediation 訊息。
      if (proposal.targetKind === 'contract-test') {
        // 以真實的 node --test 執行生成的契約測試檔，確認 top-level todo 測試與 evaluateContract 匯出皆可於 Node ESM 獨立運作。
        const nodeTestRun = spawnSync('node', ['--test', stubPath], {
          cwd: WORKTREE_ROOT,
          encoding: 'utf8',
        });
        expect(nodeTestRun.status).toBe(0);

        const evalCheck = spawnSync(
          'node',
          [
            '--input-type=module',
            '-e',
            `const mod = await import(${JSON.stringify(pathToFileURL(stubPath).href)});
             const okRes = mod.evaluateContract([{ location: 'src/ok.ts:10', matched: false }]);
             if (!okRes.ok || okRes.checked !== 1) process.exit(1);
             let caught = '';
             try {
               mod.evaluateContract([{ location: 'src/bad.ts:42', matched: true }]);
             } catch (err) {
               caught = String(err && err.message ? err.message : err);
             }
             if (!caught.includes('Remediation: Replace implicit fallback') || !caught.includes('src/bad.ts:42')) {
               process.exit(2);
             }`,
          ],
          { cwd: WORKTREE_ROOT, encoding: 'utf8' },
        );
        expect(evalCheck.status).toBe(0);
      } else {
        const mod = await import(pathToFileURL(stubPath).href);
        if (proposal.targetKind === 'eslint-rule') {
          expect(mod.eslintRule.meta.type).toBe('problem');
          expect(mod.eslintRule.meta.messages.violation).toContain('Remediation: Replace implicit fallback');
          // 確認 {{placeholder}} 已被安全拆開，不會在 ESLint 觸發缺漏 placeholder 錯誤。
          expect(mod.eslintRule.meta.messages.violation).not.toContain('{{placeholder}}');
          expect(mod.eslintRule.meta.messages.violation).toContain('{ {placeholder} }');
          expect(mod.flatConfigPlugin.rules[proposal.ruleKey]).toBe(mod.eslintRule);
        } else if (proposal.targetKind === 'cli-check') {
          expect(mod.PROPOSAL_CONFIGURED).toBe(false);
          const unconfiguredOut: string[] = [];
          expect(mod.runCliCheck({}, (line: string) => unconfiguredOut.push(line))).toBe(1);
          expect(JSON.parse(unconfiguredOut[0]!).status).toBe('unconfigured_proposal');

          const passOut: string[] = [];
          expect(mod.runCliCheck({ configured: true, violations: [] }, (line: string) => passOut.push(line))).toBe(0);
          expect(JSON.parse(passOut[0]!).ok).toBe(true);

          const failOut: string[] = [];
          expect(
            mod.runCliCheck(
              { configured: true, violations: [{ file: 'src/bad.ts', line: 7 }] },
              (line: string) => failOut.push(line),
            ),
          ).toBe(1);
          const parsedFail = JSON.parse(failOut[0]!);
          expect(parsedFail.status).toBe('fail');
          expect(parsedFail.remediation).toContain('Replace implicit fallback');
          expect(parsedFail.violations.length).toBe(1);

          // 直接以子行程執行未人工設定的 cli-check 提案檔時，必須 fail-closed 回傳 exit 1。
          const directRun = spawnSync('node', [stubPath], {
            cwd: WORKTREE_ROOT,
            encoding: 'utf8',
          });
          expect(directRun.status).toBe(1);
          expect(JSON.parse(directRun.stdout).status).toBe('unconfigured_proposal');
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('injection resistance: safely escapes hostile prose tokens without executing and rejects bidi/control/traversal/__proto__', () => {
  const dir = makeTempDir();
  try {
    const hostileTitle = [
      `Breakout "double" 'single' \`backtick\` \${process.exit(99)}`,
      `*/ globalThis.PWNED = 1; /* </script> <!-- --> \\/* \\*/ ../prose-path`,
    ].join('\n');
    const hostileRemediation = [
      `Line 1: Reject "../" before join and never run \`sh -c "\${cmd}"\`.`,
      `Line 2: Close comment */ safely; avoid {{mustache}} & 'quotes' "\\\\server\\share".`,
    ].join('\n');
    const hostileHint = `/\`.*\${evil}\`/; */ throw new Error('pwned'); /*`;

    const bundle = {
      schemaVersion: 1,
      findings: TARGET_KINDS.flatMap((targetKind) => [
        {
          prId: '#301',
          ruleKey: `hostile-${targetKind}`,
          targetKind,
          severity: 'P0',
          title: hostileTitle,
          remediation: hostileRemediation,
          patternHint: hostileHint,
        },
        {
          prId: '#302',
          ruleKey: `hostile-${targetKind}`,
          targetKind,
          severity: 'P0',
          title: hostileTitle,
          remediation: hostileRemediation,
          patternHint: hostileHint,
        },
      ]),
    };

    const inertRaw = serializeInertJson({ hostileTitle, hostileRemediation, hostileHint });
    expect(inertRaw).not.toContain('`');
    expect(inertRaw).not.toContain('${');
    expect(inertRaw).not.toContain('*/');
    expect(inertRaw).not.toContain('/*');
    expect(inertRaw).not.toContain('</');

    const report = compileFindingsToRules(bundle, { minCount: 2 });
    expect(report.proposals.length).toBe(3);

    for (const proposal of report.proposals) {
      // 重要：此處僅呼叫 node --check 與 JSON.parse 驗證，絕不 import() 或執行不可信對抗樣本。
      assertValidMjsSyntaxWithoutExecuting(dir, proposal.suggestedFileName, proposal.content);
      const spec = extractRuleSpecWithoutExecuting(proposal.content);
      expect(spec.title).toBe(hostileTitle);
      expect(spec.remediation).toBe(hostileRemediation);
      expect(spec.patternHint).toBe(hostileHint);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 驗證重複鍵（含 Unicode \uXXXX 編碼別名）與任意深度的 own __proto__ 一律被 parseStrictJson 拒絕。
  expect(() => parseStrictJson('{"schemaVersion":1,"schemaVersion":1,"findings":[]}')).toThrow(InputError);
  expect(() => parseStrictJson('{"schemaVersion":1,"\\u0073chemaVersion":1,"findings":[]}')).toThrow(InputError);
  expect(() => parseStrictJson('{"schemaVersion":1,"__proto__":{},"findings":[]}')).toThrow(InputError);
  expect(() => parseStrictJson('{"schemaVersion":1,"\\u005f\\u005fproto\\u005f\\u005f":{},"findings":[]}')).toThrow(InputError);
  expect(() =>
    parseStrictJson('{"schemaVersion":1,"findings":[{"__proto__":{},"prId":"#1","ruleKey":"abc","targetKind":"cli-check","title":"t","remediation":"r"}]}'),
  ).toThrow(InputError);

  const validBase = {
    prId: '#1',
    ruleKey: 'valid-rule-key',
    targetKind: 'eslint-rule',
    title: 'Valid finding title',
    remediation: 'Valid remediation guidance.',
  };

  const invalidRecords = [
    // ruleKey 路徑穿越、大寫、底線、前後破折號與保留原型鍵
    { ...validBase, ruleKey: '../escape' },
    { ...validBase, ruleKey: 'sub/rule' },
    { ...validBase, ruleKey: 'sub\\rule' },
    { ...validBase, ruleKey: '..' },
    { ...validBase, ruleKey: 'ab' },
    { ...validBase, ruleKey: 'Upper-Rule' },
    { ...validBase, ruleKey: 'snake_rule' },
    { ...validBase, ruleKey: '-leading' },
    { ...validBase, ruleKey: 'trailing-' },
    { ...validBase, ruleKey: 'double--dash' },
    { ...validBase, ruleKey: 'constructor' },
    { ...validBase, ruleKey: 'prototype' },
    // 不支援或危險的 targetKind
    { ...validBase, targetKind: 'shell-command' },
    { ...validBase, targetKind: 'github-workflow' },
    { ...validBase, targetKind: '' },
    // Bidi 雙向控制碼、零寬隱形字元、行分隔符與裸 CR / C0 控制碼
    { ...validBase, title: 'Trojan \u202e source' },
    { ...validBase, title: 'Isolate \u2066 spoofing' },
    { ...validBase, remediation: 'Zero width \u200b hidden' },
    { ...validBase, remediation: 'BOM \ufeff char' },
    { ...validBase, remediation: 'Line sep \u2028 injection' },
    { ...validBase, remediation: 'Paragraph sep \u2029 injection' },
    { ...validBase, remediation: 'Bare CR \r spoofing' },
    { ...validBase, remediation: 'ANSI \u001b[31m escape' },
    { ...validBase, patternHint: 'Null \u0000 byte' },
    // filePath 路徑穿越或絕對路徑
    { ...validBase, filePath: '../secret.txt' },
    { ...validBase, filePath: 'src/../../etc/passwd' },
    { ...validBase, filePath: '/etc/passwd' },
    { ...validBase, filePath: 'src\\windows.ts' },
    // prId 前導零、零號或無效格式
    { ...validBase, prId: '0' },
    { ...validBase, prId: '#0' },
    { ...validBase, prId: '0105' },
    { ...validBase, prId: '#0105' },
    { ...validBase, prId: 'PR-01' },
    // 未知自有欄位
    { ...validBase, autoCommit: true },
  ];

  for (const bad of invalidRecords) {
    expect(() => parseFindingBundle({ schemaVersion: 1, findings: [bad] })).toThrow(InputError);
  }

  // 當 bundle 指定 repository 時，混入不同倉庫的 prId 必須 fail-closed。
  expect(() =>
    parseFindingBundle({
      schemaVersion: 1,
      repository: 'acme-synth/demo-app',
      findings: [{ ...validBase, prId: 'other-org/other-repo#9' }],
    }),
  ).toThrow(InputError);

  // 稀疏陣列與錯誤 schemaVersion 亦須 fail-closed。
  const sparse: unknown[] = [];
  sparse[1] = validBase;
  expect(() => parseFindingBundle({ schemaVersion: 1, findings: sparse })).toThrow(InputError);
  expect(() => parseFindingBundle({ schemaVersion: 2, findings: [] })).toThrow(InputError);
});

test('CLI dry-run stdout JSON, safe --out-dir file emission, oversized rejection, and symlink rejection', () => {
  const dir = makeTempDir();
  try {
    const inputPath = join(dir, 'findings.json');
    const payload = {
      schemaVersion: 1,
      repository: 'acme-synth/cli-target',
      findings: [
        {
          prId: '#41',
          ruleKey: 'no-bot-slash-trigger',
          targetKind: 'cli-check',
          severity: 'P1',
          category: 'bot-hygiene',
          title: 'Unescaped bot slash command in automated comment body',
          remediation: 'Reject leading slash bot commands before posting automated PR or thread comments.',
        },
        {
          prId: '#44',
          ruleKey: 'no-bot-slash-trigger',
          targetKind: 'cli-check',
          severity: 'P1',
          category: 'bot-hygiene',
          title: 'Unescaped bot slash command in automated comment body',
          remediation: 'Reject leading slash bot commands before posting automated PR or thread comments.',
        },
      ],
    };
    writeFileSync(inputPath, JSON.stringify(payload, null, 2), 'utf8');

    // 1. 以獨立 Node 子行程執行預設 dry-run 模式：輸出純 JSON 至 stdout 且不寫入任何檔案。
    const dryRun = spawnSync('node', [SCRIPT_PATH, '--input', inputPath], {
      cwd: WORKTREE_ROOT,
      encoding: 'utf8',
    });
    expect(dryRun.stderr).toBe('');
    expect(dryRun.status).toBe(0);
    const dryParsed = JSON.parse(dryRun.stdout);
    expect(dryParsed.dryRun).toBe(true);
    expect(dryParsed.summary.promotedCount).toBe(1);
    expect(dryParsed.proposals[0].suggestedFileName).toBe('no-bot-slash-trigger.cli-check.mjs');

    // 2. 寫入明確的非符號連結輸出目錄：產生提案骨架與 manifest，且檔案權限不含執行位元。
    const outDir = join(dir, 'proposals-out');
    const outLines: string[] = [];
    const errLines: string[] = [];
    expect(
      main(['--input', inputPath, '--format', 'files', '--out-dir', outDir], {
        stdout: (l: string) => outLines.push(l),
        stderr: (l: string) => errLines.push(l),
      }),
    ).toBe(0);
    expect(errLines).toEqual([]);
    const writtenSummary = JSON.parse(outLines[0]!);
    expect(writtenSummary.dryRun).toBe(false);
    expect(writtenSummary.writtenFiles).toEqual([
      'no-bot-slash-trigger.cli-check.mjs',
      'proposals.manifest.json',
    ]);

    const emittedStubPath = join(outDir, 'no-bot-slash-trigger.cli-check.mjs');
    const stubStat = lstatSync(emittedStubPath);
    expect(stubStat.isFile()).toBe(true);
    expect(stubStat.isSymbolicLink()).toBe(false);
    expect(stubStat.mode & 0o111).toBe(0);

    // 3. 拒絕符號連結 --input 檔案。
    const symlinkInput = join(dir, 'findings-link.json');
    symlinkSync(inputPath, symlinkInput);
    expect(main(['--input', symlinkInput], { stdout: () => {}, stderr: () => {} })).toBe(2);

    // 4. 拒絕符號連結 --out-dir 目錄。
    const symlinkOutDir = join(dir, 'out-link');
    symlinkSync(outDir, symlinkOutDir);
    expect(
      main(['--input', inputPath, '--out-dir', symlinkOutDir], { stdout: () => {}, stderr: () => {} }),
    ).toBe(2);

    // 5. 拒絕 --out-dir 內預先存在的同名符號連結目標檔，且不得汙染被連結的外部檔案。
    const cleanOutDir = join(dir, 'clean-out');
    const victimFile = join(dir, 'victim.txt');
    writeFileSync(victimFile, 'DO_NOT_OVERWRITE', 'utf8');
    expect(
      main(['--input', inputPath, '--out-dir', cleanOutDir], { stdout: () => {}, stderr: () => {} }),
    ).toBe(0);
    const plantedTarget = join(cleanOutDir, 'no-bot-slash-trigger.cli-check.mjs');
    rmSync(plantedTarget);
    symlinkSync(victimFile, plantedTarget);
    expect(
      main(['--input', inputPath, '--out-dir', cleanOutDir], { stdout: () => {}, stderr: () => {} }),
    ).toBe(2);
    expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

    // 6. 拒絕超過 1 MB 的超大輸入檔。
    const hugePath = join(dir, 'huge.json');
    writeFileSync(hugePath, ' '.repeat(MAX_INPUT_BYTES + 16), 'utf8');
    expect(statSync(hugePath).size).toBeGreaterThan(MAX_INPUT_BYTES);
    expect(main(['--input', hugePath], { stdout: () => {}, stderr: () => {} })).toBe(2);

    // 7. 拒絕矛盾或未授權的 CLI 參數組合。
    const badArgvs = [
      [],
      ['--help', '--input', inputPath],
      ['--input', inputPath, '--input', inputPath],
      ['--input', inputPath, '--min-count', '0'],
      ['--input', inputPath, '--min-count', 'abc'],
      ['--input', inputPath, '--format', 'yaml'],
      ['--input', inputPath, '--format', 'json', '--out-dir', outDir],
      ['--input', inputPath, '--format', 'files'],
      ['--input', inputPath, '--execute'],
      ['--input', inputPath, '--auto-commit'],
      ['--input', '-'],
    ];
    for (const argv of badArgvs) {
      expect(() => parseCliArgs(argv)).toThrow(InputError);
      expect(main(argv, { stdout: () => {}, stderr: () => {} })).toBe(2);
    }

    // --help 單獨呼叫時正常輸出說明並回傳 0。
    const helpOut: string[] = [];
    expect(main(['--help'], { stdout: (l: string) => helpOut.push(l), stderr: () => {} })).toBe(0);
    expect(helpOut[0]).toContain('Usage: node scripts/finding-to-rule.mjs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
