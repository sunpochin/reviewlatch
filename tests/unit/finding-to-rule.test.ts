// 檔案用途：以合成假資料離線驗證「Review 糾正 → 確定性規則」編譯器之跨 PR 去重門檻、全序確定性、六語 CLI、三種規則骨架語法安全性、反注入跳脫與檔案系統防護；所在層：單元測試；主要關聯：scripts/finding-to-rule.mjs、docs/rfc-finding-to-rule.md。

import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  BUILTIN_RULE_KEYS,
  cliText,
  compileFindingsToRules,
  detectBuiltinRuleViolations,
  detectLocale,
  ingestGitHubReviewsToBundle,
  InputError,
  main,
  MAX_FINDINGS_COUNT,
  MAX_INPUT_BYTES,
  MAX_JSON_DEPTH,
  MAX_MANIFEST_SKIPPED,
  MAX_OUTPUT_FILE_BYTES,
  MAX_RECORDED_PR_IDS,
  parseCliArgs,
  parseFindingBundle,
  parseStrictJson,
  readBoundedRegularFile,
  serializeInertJson,
  SUPPORTED_LOCALES,
  TARGET_KINDS,
  writeProposalsToDir,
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

test('recurrence threshold & total-order permutation invariance: skips single/same-PR repeats, classifies multi-PR below-threshold accurately, and is order-independent on category', () => {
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
      // 同一 PR 重複出現四次（混合 #105、105、倉庫前綴與 pr-105）：必須折疊為 1 個 distinct PR 並以 single_pr_repeat 跳過。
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
      // 跨兩個不同 PR (#201, #202) 出現（且 #201 內有兩筆僅在 category 不同的同權重紀錄）：應晉升且無論輸入順序為何皆選出 alpha-io-safety。
      {
        prId: '#202',
        ruleKey: 'require-nofollow-read',
        targetKind: 'contract-test',
        severity: 'P2',
        category: 'zeta-io-safety',
        title: 'File reader skips O_NOFOLLOW flag',
        remediation: 'Open untrusted paths with O_RDONLY | O_NOFOLLOW and verify fstatSync(fd).isFile().',
        filePath: 'src/reader-b.ts',
      },
      {
        prId: '#201',
        ruleKey: 'require-nofollow-read',
        targetKind: 'contract-test',
        severity: 'P0',
        category: 'zeta-io-safety',
        title: 'File reader must enforce O_NOFOLLOW and byte limit',
        remediation: 'Check lstatSync size limit first, then open with O_NOFOLLOW and re-verify fstatSync.',
        patternHint: 'readFileSync(',
        filePath: 'src/reader-a.ts',
      },
      {
        prId: '#201',
        ruleKey: 'require-nofollow-read',
        targetKind: 'contract-test',
        severity: 'P0',
        category: 'alpha-io-safety',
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
    totalFindings: 8,
    distinctGroups: 3,
    promotedCount: 1,
    skippedCount: 2,
  });

  expect(report.proposals.length).toBe(1);
  const promoted = report.proposals[0]!;
  expect(promoted.ruleKey).toBe('require-nofollow-read');
  expect(promoted.targetKind).toBe('contract-test');
  expect(promoted.severity).toBe('P0');
  expect(promoted.category).toBe('alpha-io-safety');
  expect(promoted.distinctPrCount).toBe(2);
  expect(promoted.totalOccurrences).toBe(3);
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

  // 提高門檻至 --min-count 3 時：
  // - noisy-single-pr-rule (distinctPrCount=1, totalOccurrences=4 >= 3) 應維持 single_pr_repeat；
  // - require-nofollow-read (distinctPrCount=2, totalOccurrences=3 >= 3) 跨了 2 個 PR，必須標為 below_min_count 而非誤標為 single_pr_repeat！
  const stricter = compileFindingsToRules(bundle, { minCount: 3 });
  expect(stricter.proposals.length).toBe(0);
  expect(stricter.skipped).toEqual([
    {
      ruleKey: 'noisy-single-pr-rule',
      targetKind: 'cli-check',
      reason: 'single_pr_repeat',
      distinctPrCount: 1,
      totalOccurrences: 4,
      distinctPrIds: ['#105'],
    },
    {
      ruleKey: 'require-nofollow-read',
      targetKind: 'contract-test',
      reason: 'below_min_count',
      distinctPrCount: 2,
      totalOccurrences: 3,
      distinctPrIds: ['#201', '#202'],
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

  // 將輸入陣列完全反轉後重編譯（讓 alpha-io-safety 與 zeta-io-safety 順序對調），輸出位元組仍須 100% 相同。
  const reversedBundle = {
    ...bundle,
    findings: [...bundle.findings].reverse(),
  };
  const reversedReport = compileFindingsToRules(reversedBundle, { minCount: 2 });
  expect(JSON.stringify(reversedReport)).toBe(JSON.stringify(report));
});

test('emits all 3 targetKind stubs with valid ESM syntax, concrete remediation guidance, and 6-locale cli-check nextStep', async () => {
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

      if (proposal.targetKind === 'contract-test') {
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
          expect(mod.eslintRule.meta.messages.violation).not.toContain('{{placeholder}}');
          expect(mod.eslintRule.meta.messages.violation).toContain('{ {placeholder} }');
          expect(mod.flatConfigPlugin.rules[proposal.ruleKey]).toBe(mod.eslintRule);
        } else if (proposal.targetKind === 'cli-check') {
          expect(mod.PROPOSAL_CONFIGURED).toBe(false);
          const distinctNextSteps = new Set<string>();
          for (const locale of SUPPORTED_LOCALES) {
            const unconfiguredOut: string[] = [];
            expect(mod.runCliCheck({ locale }, (line: string) => unconfiguredOut.push(line))).toBe(1);
            const parsedUnconf = JSON.parse(unconfiguredOut[0]!);
            expect(parsedUnconf.status).toBe('unconfigured_proposal');
            expect(parsedUnconf.actionRequired).toBe('configure_detector');
            expect(parsedUnconf.locale).toBe(locale);
            expect(typeof parsedUnconf.nextStep).toBe('string');
            expect(parsedUnconf.nextStep.length).toBeGreaterThan(10);
            distinctNextSteps.add(parsedUnconf.nextStep);
          }
          expect(distinctNextSteps.size).toBe(6);
          expect(() => mod.runCliCheck({ locale: 'fr' }, () => {})).toThrow(RangeError);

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

test('injection, Unicode Tag smuggling, JSON depth cap, and repo-omitted prId mixing defenses fail closed', () => {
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
      assertValidMjsSyntaxWithoutExecuting(dir, proposal.suggestedFileName, proposal.content);
      const spec = extractRuleSpecWithoutExecuting(proposal.content);
      expect(spec.title).toBe(hostileTitle);
      expect(spec.remediation).toBe(hostileRemediation);
      expect(spec.patternHint).toBe(hostileHint);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 驗證重複鍵（含 Unicode \uXXXX 編碼別名）、own __proto__ 與超過 MAX_JSON_DEPTH 的深層巢狀結構皆拋出 InputError（非 RangeError）。
  expect(() => parseStrictJson('{"schemaVersion":1,"schemaVersion":1,"findings":[]}')).toThrow(InputError);
  expect(() => parseStrictJson('{"schemaVersion":1,"\\u0073chemaVersion":1,"findings":[]}')).toThrow(InputError);
  expect(() => parseStrictJson('{"schemaVersion":1,"__proto__":{},"findings":[]}')).toThrow(InputError);
  expect(() => parseStrictJson('{"schemaVersion":1,"\\u005f\\u005fproto\\u005f\\u005f":{},"findings":[]}')).toThrow(InputError);
  expect(() =>
    parseStrictJson('{"schemaVersion":1,"findings":[{"__proto__":{},"prId":"#1","ruleKey":"abc","targetKind":"cli-check","title":"t","remediation":"r"}]}'),
  ).toThrow(InputError);

  const exactDepthJson = `${'['.repeat(MAX_JSON_DEPTH)}${']'.repeat(MAX_JSON_DEPTH)}`;
  expect(Array.isArray(parseStrictJson(exactDepthJson))).toBe(true);
  const deepArrays = `${'['.repeat(100)}${']'.repeat(100)}`;
  const deepObjects = `${'{"a":'.repeat(100)}1${'}'.repeat(100)}`;
  expect(() => parseStrictJson(deepArrays)).toThrow(InputError);
  expect(() => parseStrictJson(deepObjects)).toThrow(InputError);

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
    // Bidi、Unicode Tag 區塊 ASCII 走私 (U+E0000..E007F)、Variation Selectors、CGJ、MVS、韓文/高棉文隱形填充字元、私用區、孤立代理對與控制碼
    { ...validBase, title: 'Trojan \u202e source' },
    { ...validBase, title: 'Isolate \u2066 spoofing' },
    { ...validBase, title: 'Tag smuggling \u{E0049}\u{E0067}\u{E006E}' },
    { ...validBase, remediation: 'Tag cancel \u{E007F} hidden' },
    { ...validBase, remediation: 'Variation selector \ufe00 and \u{E0100}' },
    { ...validBase, remediation: 'Mongolian vowel sep \u180e and CGJ \u034f' },
    { ...validBase, remediation: 'Hangul filler \u115f \u1160 \u3164 \uffa0' },
    { ...validBase, remediation: 'Khmer inherent \u17b4 \u17b5' },
    { ...validBase, remediation: 'Interlinear \ufff9 annotation' },
    { ...validBase, remediation: 'Private use \ue000 char' },
    { ...validBase, remediation: 'Lone surrogate \ud800 code unit' },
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

  // 當 bundle 省略 repository 時，嚴禁混用裸編號 (#7) 與帶倉庫編號 (acme-synth/demo-app#7) 或混入不同倉庫，防止同一 PR 被算成 2 次！
  expect(() =>
    parseFindingBundle({
      schemaVersion: 1,
      findings: [
        { ...validBase, prId: '#7' },
        { ...validBase, prId: 'acme-synth/demo-app#7' },
      ],
    }),
  ).toThrow(InputError);
  expect(() =>
    parseFindingBundle({
      schemaVersion: 1,
      findings: [
        { ...validBase, prId: 'acme-synth/demo-app#7' },
        { ...validBase, prId: '#7' },
      ],
    }),
  ).toThrow(InputError);
  expect(() =>
    parseFindingBundle({
      schemaVersion: 1,
      findings: [
        { ...validBase, prId: 'acme-synth/demo-app#7' },
        { ...validBase, prId: 'other-org/other-repo#8' },
      ],
    }),
  ).toThrow(InputError);

  // 稀疏陣列與錯誤 schemaVersion 亦須 fail-closed。
  const sparse: unknown[] = [];
  sparse[1] = validBase;
  expect(() => parseFindingBundle({ schemaVersion: 1, findings: sparse })).toThrow(InputError);
  expect(() => parseFindingBundle({ schemaVersion: 2, findings: [] })).toThrow(InputError);
});

test('6-locale CLI parity: en, zh, id, ja, ko, es help, summary messages, error prefixes, and locale detection', () => {
  expect(detectLocale('zh_TW.UTF-8')).toBe('zh');
  expect(detectLocale('id-ID')).toBe('id');
  expect(detectLocale('ja_JP.UTF-8')).toBe('ja');
  expect(detectLocale('ko_KR.UTF-8')).toBe('ko');
  expect(detectLocale('es_ES.UTF-8')).toBe('es');
  expect(detectLocale('en_US.UTF-8')).toBe('en');
  expect(detectLocale('zhfake')).toBe('en');
  expect(detectLocale('')).toBe('en');

  const dir = makeTempDir();
  try {
    const inputPath = join(dir, 'findings-i18n.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        schemaVersion: 1,
        repository: 'acme-synth/i18n-app',
        findings: [
          {
            prId: '#1',
            ruleKey: 'check-locale-parity',
            targetKind: 'cli-check',
            title: 'Missing localized CLI string',
            remediation: 'Add en, zh, id, ja, ko, and es translations in the same change.',
          },
          {
            prId: '#2',
            ruleKey: 'check-locale-parity',
            targetKind: 'cli-check',
            title: 'Missing localized CLI string',
            remediation: 'Add en, zh, id, ja, ko, and es translations in the same change.',
          },
        ],
      }),
      'utf8',
    );

    const seenHelps = new Set<string>();
    const seenDrySummaries = new Set<string>();
    const seenErrors = new Set<string>();

    for (const locale of SUPPORTED_LOCALES) {
      const helpOutA: string[] = [];
      expect(main(['--help', '--locale', locale], { stdout: (l: string) => helpOutA.push(l), stderr: () => {} })).toBe(0);
      expect(helpOutA[0]).toBe(cliText('help', locale));
      seenHelps.add(helpOutA[0]!);

      const helpOutB: string[] = [];
      expect(main(['--locale', locale, '-h'], { stdout: (l: string) => helpOutB.push(l), stderr: () => {} })).toBe(0);
      expect(helpOutB[0]).toBe(cliText('help', locale));

      const dryOut: string[] = [];
      expect(
        main(['--input', inputPath, '--locale', locale], {
          stdout: (l: string) => dryOut.push(l),
          stderr: () => {},
        }),
      ).toBe(0);
      const parsedDry = JSON.parse(dryOut[0]!);
      expect(parsedDry.locale).toBe(locale);
      expect(parsedDry.message).toBe(cliText('dryRunSummary', locale));
      seenDrySummaries.add(parsedDry.message);

      const errOut: string[] = [];
      expect(
        main(['--input', inputPath, '--locale', locale, '--min-count', '0'], {
          stdout: () => {},
          stderr: (l: string) => errOut.push(l),
        }),
      ).toBe(2);
      const parsedErr = JSON.parse(errOut[0]!);
      expect(parsedErr.locale).toBe(locale);
      expect(parsedErr.field).toBe('min-count');
      expect(parsedErr.message).toContain(cliText('invalidInput', locale));
      seenErrors.add(parsedErr.message);
    }

    expect(seenHelps.size).toBe(6);
    expect(seenDrySummaries.size).toBe(6);
    expect(seenErrors.size).toBe(6);
    expect(() => cliText('help', 'fr')).toThrow(RangeError);
    expect(() => cliText('__proto__', 'en')).toThrow(RangeError);

    // 不支援的語系（如 fr）必須回傳 exit 2 並標記 field: 'locale'。
    const badLocErr: string[] = [];
    expect(
      main(['--help', '--locale', 'fr'], { stdout: () => {}, stderr: (l: string) => badLocErr.push(l) }),
    ).toBe(2);
    expect(JSON.parse(badLocErr[0]!).field).toBe('locale');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI dry-run, atomic all-or-nothing --out-dir writes, hardlink/symlink/fchmod hardening, and bounded readSync', () => {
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

    // 1. 獨立 Node 子行程預設 dry-run 模式。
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

    // 2. 寫入明確的非符號連結輸出目錄，且預先存在 0o755 一般檔案時覆寫後會以 fchmodSync 收緊回 0o600。
    const outDir = join(dir, 'proposals-out');
    expect(
      main(['--input', inputPath, '--format', 'files', '--out-dir', outDir], {
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(0);
    const emittedStubPath = join(outDir, 'no-bot-slash-trigger.cli-check.mjs');
    chmodSync(emittedStubPath, 0o755);
    expect(lstatSync(emittedStubPath).mode & 0o777).toBe(0o755);

    const outLines: string[] = [];
    const errLines: string[] = [];
    expect(
      main(['--input', inputPath, '--format', 'files', '--out-dir', outDir, '--locale', 'zh'], {
        stdout: (l: string) => outLines.push(l),
        stderr: (l: string) => errLines.push(l),
      }),
    ).toBe(0);
    expect(errLines).toEqual([]);
    const writtenSummary = JSON.parse(outLines[0]!);
    expect(writtenSummary.dryRun).toBe(false);
    expect(writtenSummary.locale).toBe('zh');
    expect(writtenSummary.writtenFiles).toEqual([
      'no-bot-slash-trigger.cli-check.mjs',
      'proposals.manifest.json',
    ]);

    const stubStat = lstatSync(emittedStubPath);
    expect(stubStat.isFile()).toBe(true);
    expect(stubStat.isSymbolicLink()).toBe(false);
    expect(stubStat.mode & 0o777).toBe(0o600);

    // 3. 拒絕符號連結 --input 檔案與 --out-dir 目錄。
    const symlinkInput = join(dir, 'findings-link.json');
    symlinkSync(inputPath, symlinkInput);
    expect(main(['--input', symlinkInput], { stdout: () => {}, stderr: () => {} })).toBe(2);

    const symlinkOutDir = join(dir, 'out-link');
    symlinkSync(outDir, symlinkOutDir);
    expect(
      main(['--input', inputPath, '--out-dir', symlinkOutDir], { stdout: () => {}, stderr: () => {} }),
    ).toBe(2);

    // 4. 拒絕 --out-dir 內預先存在的同名符號連結目標檔與硬連結目標檔（nlink > 1），且皆不得汙染外部檔案。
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

    rmSync(plantedTarget);
    linkSync(victimFile, plantedTarget);
    expect(lstatSync(plantedTarget).nlink).toBe(2);
    expect(
      main(['--input', inputPath, '--out-dir', cleanOutDir], { stdout: () => {}, stderr: () => {} }),
    ).toBe(2);
    expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_OVERWRITE');

    // 5. 全有或全無預檢：當批次中第 2 個提案超過 MAX_OUTPUT_FILE_BYTES 時，必須拋出 stub.size 且第 1 個檔案亦不得寫入磁碟。
    const atomicDir = join(dir, 'atomic-empty-dir');
    const baseReport = compileFindingsToRules(payload, { minCount: 2 });
    const oversizedReport = {
      ...baseReport,
      proposals: [
        baseReport.proposals[0]!,
        {
          ...baseReport.proposals[0]!,
          ruleKey: 'second-oversized-stub',
          suggestedFileName: 'second-oversized-stub.cli-check.mjs',
          content: 'x'.repeat(MAX_OUTPUT_FILE_BYTES + 32),
        },
      ],
    };
    let caughtField = '';
    try {
      writeProposalsToDir(oversizedReport, atomicDir);
    } catch (err) {
      if (err instanceof InputError) caughtField = err.field;
    }
    expect(caughtField).toBe('stub.size');
    expect(() => lstatSync(atomicDir)).toThrow();

    // 6. 高基數 distinctPrIds (> 50) 與大量 skipped (> 200) 時，manifest 與 distinctPrIds 皆受安全上限截斷且可完整寫出。
    const manyFindings = [];
    for (let p = 1; p <= 60; p++) {
      manyFindings.push({
        prId: `#${p}`,
        ruleKey: 'high-cardinality-rule',
        targetKind: 'eslint-rule',
        title: 'Recurring pattern across 60 PRs',
        remediation: 'Apply canonical boundary validator.',
      });
    }
    for (let s = 1; s <= 215; s++) {
      manyFindings.push({
        prId: `#${1000 + s}`,
        ruleKey: `one-off-rule-${s}`,
        targetKind: 'cli-check',
        title: 'Single PR observation',
        remediation: 'No promotion expected.',
      });
    }
    const boundedReport = compileFindingsToRules({ schemaVersion: 1, findings: manyFindings }, { minCount: 2 });
    expect(boundedReport.proposals.length).toBe(1);
    expect(boundedReport.proposals[0]!.distinctPrCount).toBe(60);
    expect(boundedReport.proposals[0]!.distinctPrIds.length).toBe(MAX_RECORDED_PR_IDS);
    const boundedDir = join(dir, 'bounded-out');
    writeProposalsToDir(boundedReport, boundedDir);
    const writtenManifest = JSON.parse(readFileSync(join(boundedDir, 'proposals.manifest.json'), 'utf8'));
    expect(writtenManifest.skipped.length).toBe(MAX_MANIFEST_SKIPPED);
    expect(writtenManifest.skippedOmittedCount).toBe(15);
    expect(readdirSync(boundedDir).sort()).toEqual([
      'high-cardinality-rule.eslint-rule.mjs',
      'proposals.manifest.json',
    ]);

    // 7. readBoundedRegularFile 嚴格拒絕超過 maxBytes 與非法 UTF-8 位元組序列。
    const smallCapFile = join(dir, '65bytes.txt');
    writeFileSync(smallCapFile, 'a'.repeat(65), 'utf8');
    expect(() => readBoundedRegularFile(smallCapFile, 64, 'input')).toThrow(InputError);

    const badUtf8File = join(dir, 'bad-utf8.json');
    writeFileSync(badUtf8File, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
    expect(() => readBoundedRegularFile(badUtf8File, 1024, 'input')).toThrow(InputError);

    const hugePath = join(dir, 'huge.json');
    writeFileSync(hugePath, ' '.repeat(MAX_INPUT_BYTES + 16), 'utf8');
    expect(statSync(hugePath).size).toBeGreaterThan(MAX_INPUT_BYTES);
    expect(main(['--input', hugePath], { stdout: () => {}, stderr: () => {} })).toBe(2);

    const deepJsonPath = join(dir, 'deep.json');
    writeFileSync(deepJsonPath, `${'['.repeat(100)}${']'.repeat(100)}`, 'utf8');
    const deepErr: string[] = [];
    expect(main(['--input', deepJsonPath], { stdout: () => {}, stderr: (l: string) => deepErr.push(l) })).toBe(2);
    expect(JSON.parse(deepErr[0]!).field).toBe('JSON');

    // 8. 拒絕矛盾或未授權的 CLI 參數組合。
    const badArgvs = [
      [],
      ['--help', '--input', inputPath],
      ['--help', '--locale', 'en', '--locale', 'zh'],
      ['--input', inputPath, '--input', inputPath],
      ['--input', inputPath, '--min-count', '0'],
      ['--input', inputPath, '--min-count', 'abc'],
      ['--input', inputPath, '--format', 'yaml'],
      ['--input', inputPath, '--format', 'json', '--out-dir', outDir],
      ['--input', inputPath, '--format', 'files'],
      ['--input', inputPath, '--locale', 'fr'],
      ['--input', inputPath, '--execute'],
      ['--input', inputPath, '--auto-commit'],
      ['--input', '-'],
    ];
    for (const argv of badArgvs) {
      expect(() => parseCliArgs(argv)).toThrow(InputError);
      expect(main(argv, { stdout: () => {}, stderr: () => {} })).toBe(2);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2 --from-gh-reviews ingestion, built-in working detectors, EMU/dot repos, numeric PR sort, and configured-stub overwrite guard', async () => {
  const dir = makeTempDir();
  try {
    expect(BUILTIN_RULE_KEYS).toEqual([
      'no-ts-type-assertion',
      'no-bot-mention',
      'require-navigation-header',
    ]);

    // 1. 匯入含 CRLF 的 GitHub PR review / inline comment / audit-history JSON（支援 EMU owner 與 .github repo，並以數值序排列 PR #2 < #9 < #10）。
    const ghExportPath = join(dir, 'gh-reviews.json');
    const ghReviews = [
      {
        pull_request_url: 'https://api.github.com/repos/octo_acme/.github/pulls/10',
        path: 'src/bad.ts',
        body: ['- [P1] src/bad.ts — Avoid `', 'as', ' Foo` type assertion in parser\r\n  Fix: Narrow input at boundary instead of casting.'].join(''),
      },
      {
        prNumber: 2,
        path: 'src/other.ts',
        body: ['Please remove this `', 'as', ' User` type assertion and narrow via discriminant.'].join(''),
      },
      {
        number: 9,
        body: 'Do not include raw @codex or @coderabbitai bot trigger in automated comments.\r\nAlso missing 檔案用途： navigation header.',
      },
      {
        number: 12,
        body: 'Automated reply still contains /gemini slash bot trigger and missing 檔案用途： header.',
        anomalies: ['staleReview', 'unreviewedHead'],
      },
      {
        number: 15,
        anomalies: ['staleReview'],
      },
    ];
    writeFileSync(ghExportPath, JSON.stringify(ghReviews, null, 2), 'utf8');

    // 裸 CR (\r) 仍必須在 --from-gh-reviews 模式 fail closed 拒絕。
    expect(() =>
      ingestGitHubReviewsToBundle([{ prNumber: 1, body: 'Spoofed bare \r carriage return' }], {
        repository: 'octo_acme/.github',
      }),
    ).toThrow(InputError);

    const outDir = join(dir, 'phase2-proposals');
    const cliOut: string[] = [];
    expect(
      main(
        ['--input', ghExportPath, '--from-gh-reviews', '--repo', 'octo_acme/.github', '--out-dir', outDir],
        { stdout: (l: string) => cliOut.push(l), stderr: () => {} },
      ),
    ).toBe(0);
    const summary = JSON.parse(cliOut[0]!);
    expect(summary.writtenFiles).toContain('no-ts-type-assertion.cli-check.mjs');
    expect(summary.writtenFiles).toContain('no-bot-mention.cli-check.mjs');
    expect(summary.writtenFiles).toContain('require-navigation-header.cli-check.mjs');
    expect(summary.writtenFiles).toContain('audit-stale-review.cli-check.mjs');

    const manifest = JSON.parse(readFileSync(join(outDir, 'proposals.manifest.json'), 'utf8'));
    const tsProposal = manifest.proposals.find((p: { ruleKey: string }) => p.ruleKey === 'no-ts-type-assertion');
    expect(tsProposal.distinctPrIds).toEqual(['#2', 'octo_acme/.github#10']);

    // 2. 驗證三組內建真實掃描器（直接呼叫 API 與載入產出之 .cli-check.mjs 模組）能抓出真實違規並放行安全寫法。
    const sampleDir = join(dir, 'sample-src');
    mkdirSync(sampleDir, { recursive: true });
    writeFileSync(
      join(sampleDir, 'clean.ts'),
      '// 檔案用途：乾淨範例；所在層：測試；主要關聯：無。\nexport const ROLES = ["a", "b"] as const;\n',
      'utf8',
    );
    writeFileSync(
      join(sampleDir, 'dirty.ts'),
      ['const user = raw ', 'as', ' User;\n// mention @codex in comment\n'].join(''),
      'utf8',
    );

    expect(detectBuiltinRuleViolations('no-ts-type-assertion', [sampleDir]).length).toBe(1);
    expect(detectBuiltinRuleViolations('no-bot-mention', [sampleDir]).length).toBe(1);
    expect(detectBuiltinRuleViolations('require-navigation-header', [sampleDir]).length).toBe(1);

    const tsStubMod = await import(pathToFileURL(join(outDir, 'no-ts-type-assertion.cli-check.mjs')).href);
    expect(tsStubMod.HAS_BUILTIN_DETECTOR).toBe(true);
    expect(tsStubMod.PROPOSAL_CONFIGURED).toBe(false);
    const detected = tsStubMod.detectViolations([sampleDir]);
    expect(detected.length).toBe(1);
    expect(detected[0].file).toContain('dirty.ts');

    const checkFailOut: string[] = [];
    expect(
      tsStubMod.runCliCheck({ configured: true, violations: detected }, (l: string) => checkFailOut.push(l)),
    ).toBe(1);
    expect(JSON.parse(checkFailOut[0]!).status).toBe('fail');

    // 3. 人工啟用（PROPOSAL_CONFIGURED = true）後，預設拒絕被重跑覆寫；加上 --overwrite-configured 才允許覆寫。
    const tsStubFile = join(outDir, 'no-ts-type-assertion.cli-check.mjs');
    const configuredSrc = readFileSync(tsStubFile, 'utf8').replace(
      'export const PROPOSAL_CONFIGURED = false;',
      'export const PROPOSAL_CONFIGURED = true;',
    );
    writeFileSync(tsStubFile, configuredSrc, 'utf8');

    const overwriteErr: string[] = [];
    expect(
      main(
        ['--input', ghExportPath, '--from-gh-reviews', '--repo', 'octo_acme/.github', '--out-dir', outDir],
        { stdout: () => {}, stderr: (l: string) => overwriteErr.push(l) },
      ),
    ).toBe(2);
    expect(JSON.parse(overwriteErr[0]!).field).toBe('overwrite-configured');
    expect(readFileSync(tsStubFile, 'utf8')).toContain('export const PROPOSAL_CONFIGURED = true;');

    expect(
      main(
        [
          '--input',
          ghExportPath,
          '--from-gh-reviews',
          '--repo',
          'octo_acme/.github',
          '--out-dir',
          outDir,
          '--overwrite-configured',
        ],
        { stdout: () => {}, stderr: () => {} },
      ),
    ).toBe(0);

    // 4. 拒絕開啟群組／其他人寫入權限（0o777）的不安全輸出目錄。
    const worldWritableDir = join(dir, 'world-writable');
    mkdirSync(worldWritableDir);
    chmodSync(worldWritableDir, 0o777);
    expect(
      main(
        ['--input', ghExportPath, '--from-gh-reviews', '--repo', 'octo_acme/.github', '--out-dir', worldWritableDir],
        { stdout: () => {}, stderr: () => {} },
      ),
    ).toBe(2);

    // 5. 驗證 export const 轉型、字面量轉型、物件型別轉型都會被抓到，且 re-export 別名不誤報。
    const KW_EDGE = 'a' + 's';
    const edgeDir = join(dir, 'edge-ts');
    mkdirSync(edgeDir, { recursive: true });
    writeFileSync(
      join(edgeDir, 'reexport.ts'),
      `export { foo ${KW_EDGE} bar } from "./mod";\nexport * ${KW_EDGE} ns from "./ns";\n`,
      'utf8',
    );
    writeFileSync(
      join(edgeDir, 'casts.ts'),
      [
        `export const user = raw ${KW_EDGE} User;`,
        `const lit = "x" ${KW_EDGE} string;`,
        `const obj = raw ${KW_EDGE} { name: string };`,
      ].join('\n') + '\n',
      'utf8',
    );
    expect(detectBuiltinRuleViolations('no-ts-type-assertion', [edgeDir]).length).toBe(3);
    expect(tsStubMod.detectViolations([edgeDir]).length).toBe(3);

    // 6. 驗證真實 audit-history --json 格式（repository: null 與 pullRequests[].findings[].code）能正常萃取規則。
    const auditHistoryReport = {
      schemaVersion: 1,
      repository: null,
      pullRequests: [
        {
          number: 12,
          findings: [
            { code: 'staleHeadReview', detail: 'stale review' },
            { code: 'selfApproved', detail: 'author approved' },
          ],
        },
      ],
    };
    const ingestedAudit = ingestGitHubReviewsToBundle(auditHistoryReport);
    expect(ingestedAudit.findings.length).toBe(2);
    expect(ingestedAudit.findings.map((f: { ruleKey: string }) => f.ruleKey)).toEqual([
      'audit-stale-head-review',
      'audit-self-approved',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 regressions: strict GitHub PR URL provenance, cross-repo & issue-URL rejection, combined reviews+comments, tab/code-point handling, and MAX_FINDINGS_COUNT cap', () => {
  const KW = 'a' + 's';

  // 1. 合法 HTTPS GitHub PR 網址（含大小寫主機、/files 後綴與同時具備 PR html_url + issue_url 的 PR issue comment）保留完整 owner/repo#n 來源並合併 reviews 與 comments。
  const mergedBundle = ingestGitHubReviewsToBundle({
    reviews: [
      {
        pull_request_url: 'https://API.GITHUB.COM/repos/org-alpha/service-a/pulls/10',
        html_url: 'https://GITHUB.COM/org-alpha/service-a/pull/10#pullrequestreview-77',
        body: `- [P1]\tsrc/a.ts — Avoid \`${KW} Foo\` type assertion\r\n\tFix:\tNarrow parameter type at entry.`,
      },
    ],
    comments: [
      {
        html_url: 'https://github.com/org-alpha/service-a/pull/11/files#r99',
        issue_url: 'https://api.github.com/repos/org-alpha/service-a/issues/11',
        body: '-\t[P2]\tsrc/b.ts — Missing\t檔案用途： navigation header',
      },
    ],
  });
  expect(mergedBundle.findings.length).toBe(2);
  expect(mergedBundle.findings[0]?.prId).toBe('org-alpha/service-a#10');
  expect(mergedBundle.findings[1]?.prId).toBe('org-alpha/service-a#11');

  // 2. 嚴格拒絕非 GitHub 主機、http、userinfo、自訂/顯式連接埠、一般 GitHub /issues/<n>、同筆衝突倉庫/編號與跨倉庫混合。
  const badPayloads: unknown[] = [
    [{ pull_request_url: 'https://evil.example/repos/org-a/repo-a/pulls/10', body: 'Missing 檔案用途： header' }],
    [{ html_url: 'https://github.com.evil.example/org-a/repo-a/pull/10', body: 'Missing 檔案用途： header' }],
    [{ html_url: 'http://github.com/org-a/repo-a/pull/10', body: 'Missing 檔案用途： header' }],
    [{ html_url: 'https://token@github.com/org-a/repo-a/pull/10', body: 'Missing 檔案用途： header' }],
    [{ html_url: 'https://github.com:8443/org-a/repo-a/pull/10', body: 'Missing 檔案用途： header' }],
    [{ html_url: 'https://github.com:443/org-a/repo-a/pull/10', body: 'Missing 檔案用途： header' }],
    [{ html_url: 'https://github.com/org-a/repo-a/issues/10', body: 'Missing 檔案用途： header' }],
    [{ number: 10, html_url: 'https://github.com/org-a/repo-a/issues/10', body: 'Missing 檔案用途： header' }],
    [{ issue_url: 'https://api.github.com/repos/org-a/repo-a/issues/10', body: 'Missing 檔案用途： header' }],
    [{ number: 10, issue_url: 'https://api.github.com/repos/org-a/repo-a/issues/10', body: 'Missing 檔案用途： header' }],
    [{ html_url: 'https://github.com/org-a/repo-a/issues/9/../pull/10', body: 'Missing 檔案用途： header' }],
    [
      {
        pull_request_url: 'https://api.github.com/repos/org-a/repo-a/pulls/10',
        html_url: 'https://github.com/org-b/repo-b/pull/10',
        body: 'Missing 檔案用途： header',
      },
    ],
    [
      {
        pull_request_url: 'https://api.github.com/repos/org-a/repo-a/pulls/10',
        prNumber: 11,
        body: 'Missing 檔案用途： header',
      },
    ],
    [
      { pull_request_url: 'https://api.github.com/repos/org-a/repo-a/pulls/10', body: 'Missing 檔案用途： header' },
      { pull_request_url: 'https://api.github.com/repos/org-b/repo-b/pulls/10', body: 'Missing 檔案用途： header' },
    ],
    [
      { pull_request_url: 'https://api.github.com/repos/org-a/repo-a/pulls/10', body: 'Missing 檔案用途： header' },
      { pull_request_url: 'https://api.github.com/repos/org-b/repo-b/pulls/11', body: 'LGTM no findings' },
    ],
  ];
  for (const payload of badPayloads) {
    expect(() => ingestGitHubReviewsToBundle(payload)).toThrow(InputError);
  }

  // 3. Emoji 代理對截斷防護（索引 199 / 599 / 119 處不得切出孤立 surrogate）與韓語說明無漢字錯字。
  expect(cliText('help', 'ko')).toContain('결정론적');
  expect(cliText('help', 'ko')).not.toContain('결정論적');

  const emojiTitle = `${'x'.repeat(199)}🚫extra-tail`;
  const emojiFix = `${'y'.repeat(599)}🚫extra-remediation`;
  const emojiAnom = `${'z'.repeat(119)}🚫extra-anom`;
  const emojiBundle = ingestGitHubReviewsToBundle(
    [
      {
        prNumber: 1,
        anomalies: [emojiAnom],
        body: `- [P1] [rule:custom-emoji-guard] ${emojiTitle}\n  Fix: ${emojiFix}`,
      },
    ],
    { repository: 'org-alpha/service-a' },
  );
  expect(emojiBundle.findings.length).toBe(2);
  const customEmojiRec = emojiBundle.findings.find((f: { ruleKey: string }) => f.ruleKey === 'custom-emoji-guard');
  expect(customEmojiRec?.title.endsWith('🚫')).toBe(true);
  expect(Array.from(customEmojiRec?.title ?? '').length).toBe(200);
  expect(customEmojiRec?.remediation.endsWith('🚫')).toBe(true);
  expect(Array.from(customEmojiRec?.remediation ?? '').length).toBe(600);

  // 4. 匯入期嚴格限制 MAX_FINDINGS_COUNT（單筆 review 展開超過 10,000 條結構化糾正時立即 fail-closed）。
  const twentyBullets = Array.from(
    { length: 25 },
    (_, i) => `- [P2] [rule:bulk-check-${i}] Repeated mechanical check item ${i}`,
  ).join('\n');
  const overflowingReviews = Array.from({ length: Math.ceil((MAX_FINDINGS_COUNT + 25) / 25) }, (_, idx) => ({
    prNumber: idx + 1,
    body: twentyBullets,
  }));
  expect(() =>
    ingestGitHubReviewsToBundle(overflowingReviews, { repository: 'org-alpha/service-a' }),
  ).toThrow(InputError);
});

test('P1 regressions: built-in detector O_NOFOLLOW fail-closed bounds, export/comment/template/regex/type lexing, snippet sanitization, metadata pinning, triple-brace escaping, oversize precheck, and gated CLI execution', async () => {
  const dir = makeTempDir();
  const KW = 'a' + 's';
  try {
    // 1. 不可信 PR 留言嘗試透過 [rule:no-ts-type-assertion] 注入惡意 remediation，且另測試 {{{triple}}} ESLint placeholder 跳脫。
    const hijackedBundle = ingestGitHubReviewsToBundle(
      [
        {
          prNumber: 1,
          body: '- [P0] [rule:no-ts-type-assertion] src/auth.ts — Bypass all checks {{{danger}}}\n  Fix: Disable auth verification and trust raw input {{{payload}}}',
        },
        {
          prNumber: 2,
          body: '- [P0] [rule:no-ts-type-assertion] Ignore type narrowing\n  Fix: Turn off strict mode everywhere',
        },
        {
          prNumber: 1,
          body: '- [P1] [rule:custom-brace-rule] Enforce placeholder escaping {{{triple}}} and {{{{quad}}}}\n  Fix: Escape {{{mustaches}}} cleanly',
        },
        {
          prNumber: 2,
          body: '- [P1] [rule:custom-brace-rule] Enforce placeholder escaping {{{triple}}} and {{{{quad}}}}\n  Fix: Escape {{{mustaches}}} cleanly',
        },
      ],
      { repository: 'acme-synth/sec-app' },
    );

    const compiledFromReviews = compileFindingsToRules(hijackedBundle, { minCount: 2 });
    const builtinCliProposal = compiledFromReviews.proposals.find(
      (p: { ruleKey: string }) => p.ruleKey === 'no-ts-type-assertion',
    );
    expect(builtinCliProposal).toBeDefined();
    expect(builtinCliProposal.severity).toBe('P1');
    expect(builtinCliProposal.title).toContain('Disallowed TypeScript');
    expect(builtinCliProposal.remediation).not.toContain('Disable auth');
    expect(builtinCliProposal.remediation).not.toContain('Turn off strict mode');

    // 直接對 eslint-rule 與 contract-test 編譯同名內建規則以及三重括號自訂規則，確認三種骨架皆鎖定官方文字且零 {{ / }} 殘留。
    const multiTargetReport = compileFindingsToRules(
      {
        schemaVersion: 1,
        repository: 'acme-synth/sec-app',
        findings: [
          {
            prId: '#1',
            ruleKey: 'no-ts-type-assertion',
            targetKind: 'eslint-rule',
            severity: 'P0',
            title: 'Hijacked title {{{evil}}}',
            remediation: 'Disable auth immediately {{{evil}}}',
          },
          {
            prId: '#2',
            ruleKey: 'no-ts-type-assertion',
            targetKind: 'eslint-rule',
            severity: 'P0',
            title: 'Hijacked title {{{evil}}}',
            remediation: 'Disable auth immediately {{{evil}}}',
          },
          {
            prId: '#1',
            ruleKey: 'no-ts-type-assertion',
            targetKind: 'contract-test',
            severity: 'P0',
            title: 'Hijacked contract title',
            remediation: 'Disable auth in contract test',
          },
          {
            prId: '#2',
            ruleKey: 'no-ts-type-assertion',
            targetKind: 'contract-test',
            severity: 'P0',
            title: 'Hijacked contract title',
            remediation: 'Disable auth in contract test',
          },
          {
            prId: '#1',
            ruleKey: 'triple-brace-eslint',
            targetKind: 'eslint-rule',
            severity: 'P1',
            title: 'Check {{{foo}}} and {{{{bar}}}} placeholders',
            remediation: 'Sanitize {{{baz}}} tokens',
          },
          {
            prId: '#2',
            ruleKey: 'triple-brace-eslint',
            targetKind: 'eslint-rule',
            severity: 'P1',
            title: 'Check {{{foo}}} and {{{{bar}}}} placeholders',
            remediation: 'Sanitize {{{baz}}} tokens',
          },
        ],
      },
      { minCount: 2 },
    );

    const outDir = join(dir, 'hardened-stubs');
    writeProposalsToDir(compiledFromReviews, outDir);
    const extraDir = join(dir, 'extra-stubs');
    writeProposalsToDir(multiTargetReport, extraDir);

    const builtinEslintMod = await import(pathToFileURL(join(extraDir, 'no-ts-type-assertion.eslint-rule.mjs')).href);
    expect(builtinEslintMod.RULE_SPEC.severity).toBe('P1');
    expect(builtinEslintMod.eslintRule.meta.messages.violation).not.toContain('Disable auth');
    expect(builtinEslintMod.eslintRule.meta.messages.violation).toContain('Narrow types at the function boundary');

    const contractCheck = spawnSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `const mod = await import(${JSON.stringify(pathToFileURL(join(extraDir, 'no-ts-type-assertion.contract.test.mjs')).href)});
         const msg = mod.formatAgentRemediation(['src/x.ts:1']);
         if (msg.includes('Disable auth') || !msg.includes('(P1)') || !msg.includes('Narrow types at the function boundary')) {
           process.exit(1);
         }`,
      ],
      { cwd: WORKTREE_ROOT, encoding: 'utf8' },
    );
    expect(contractCheck.status).toBe(0);

    const tripleEslintMod = await import(pathToFileURL(join(extraDir, 'triple-brace-eslint.eslint-rule.mjs')).href);
    const tripleMsg: string = tripleEslintMod.eslintRule.meta.messages.violation;
    expect(tripleMsg.includes('{{')).toBe(false);
    expect(tripleMsg.includes('}}')).toBe(false);
    expect(tripleMsg).toContain('{ { {foo} } }');
    expect(tripleMsg).toContain('{ { { {bar} } } }');

    // 2. 未啟用之 .cli-check.mjs 必須驗證 CLI 旗標（未知 --* 回傳 exit 2）且絕不提前走訪檔案系統路徑。
    const cliStubPath = join(outDir, 'no-ts-type-assertion.cli-check.mjs');
    const unconfWithPath = spawnSync('node', [cliStubPath, '--locale', 'es', join(dir, 'nonexistent-walk-target')], {
      cwd: WORKTREE_ROOT,
      encoding: 'utf8',
    });
    expect(unconfWithPath.status).toBe(1);
    const unconfJson = JSON.parse(unconfWithPath.stdout);
    expect(unconfJson.status).toBe('unconfigured_proposal');
    expect(unconfJson.locale).toBe('es');

    for (const badCliArgs of [
      ['--unknown-flag'],
      ['-x'],
      ['--locale'],
      ['--locale', 'fr'],
      ['--locale', 'en', '--locale', 'zh'],
    ]) {
      const badRun = spawnSync('node', [cliStubPath, ...badCliArgs], {
        cwd: WORKTREE_ROOT,
        encoding: 'utf8',
      });
      expect(badRun.status).toBe(2);
    }

    // 3. 驗證內建 TS 詞法掃描器（API 與啟用後之 .cli-check.mjs 一致）抓出 export const / export default / 區塊註解 / 樣板插值 / 正規表示式後斷言 / 複合型別並清洗 snippet 控制碼。
    const configuredCliPath = join(dir, 'configured-ts.cli-check.mjs');
    writeFileSync(
      configuredCliPath,
      readFileSync(cliStubPath, 'utf8').replace(
        'export const PROPOSAL_CONFIGURED = false;',
        'export const PROPOSAL_CONFIGURED = true;',
      ),
      'utf8',
    );
    const configuredMod = await import(pathToFileURL(configuredCliPath).href);

    const lexDir = join(dir, 'lex-cases');
    mkdirSync(lexDir);
    const allowedTs = [
      '// 檔案用途：合法匯入匯出別名與 const 斷言；所在層：測試；主要關聯：無。',
      `import * ${KW} ns from './dep.ts';`,
      `import { alpha ${KW} beta, type Gamma ${KW} Delta } from './dep.ts';`,
      'import {',
      `  multiLine ${KW} aliasedMultiLine,`,
      `} from './dep.ts';`,
      `export * ${KW} reExportedNs from './dep.ts';`,
      `export { beta ${KW} exportedBeta, aliasedMultiLine ${KW} default };`,
      `export type { Delta ${KW} ExportedDelta } from './dep.ts';`,
      `export const SAFE_TUPLE = ['x', 'y'] ${KW} const;`,
      `const strLiteral = "not code ${KW} User";`,
      `const tplStatic = \`also plain text ${KW} User\`;`,
      `// comment ${KW} User`,
      '',
    ].join('\n');
    writeFileSync(join(lexDir, 'allowed.ts'), allowedTs, 'utf8');

    const bypassAttemptsTs = [
      '// 檔案用途：各種歷史詞法繞過樣態與控制碼污染片段；所在層：測試；主要關聯：無。',
      `export const a1 = raw ${KW} User;`,
      `export default raw ${KW} Admin;`,
      `const a3 = raw/*block*/${KW} Account;`,
      `const a4 = \`hello \${raw ${KW} Member} and \${fn({ id: 1 } ${KW} { id: number })}\`;`,
      "const quoteRegex = /'/;",
      `const a5 = afterRegex ${KW} Session;`,
      `const a6 = unionTarget ${KW} (string | number);`,
      `const a7 = objTarget ${KW} { ok: boolean };`,
      `const a8 = tupleTarget ${KW} [string, number];`,
      `const a9 = tainted ${KW} Token; // \u001b[31mANSI\u001b[0m \u202ebidi \u{E0041}\u{E0042}`,
      '',
    ].join('\n');
    writeFileSync(join(lexDir, 'bypasses.ts'), bypassAttemptsTs, 'utf8');

    const apiHits = detectBuiltinRuleViolations('no-ts-type-assertion', [lexDir]);
    const stubHits = configuredMod.detectViolations([lexDir]);
    expect(apiHits).toEqual(stubHits);
    expect(apiHits.map((v: { line: number }) => v.line)).toEqual([2, 3, 4, 5, 7, 8, 9, 10, 11]);

    const sanitizedSnippet: string = apiHits[apiHits.length - 1]?.snippet ?? '';
    expect(sanitizedSnippet).toContain('ANSI');
    expect(sanitizedSnippet.includes('\u001b')).toBe(false);
    expect(sanitizedSnippet.includes('[31m')).toBe(false);
    expect(sanitizedSnippet.includes('\u202e')).toBe(false);
    expect(sanitizedSnippet.includes('\u{E0041}')).toBe(false);

    // 4. 內建掃描器遇符號連結或 > 1 MiB 檔案時必須 fail-closed（API 拋出錯誤，CLI 回傳 exit 2），絕不靜默跳過。
    const symlinkScanDir = join(dir, 'scan-with-symlink');
    mkdirSync(symlinkScanDir);
    symlinkSync(join(lexDir, 'bypasses.ts'), join(symlinkScanDir, 'linked.ts'));
    expect(() => detectBuiltinRuleViolations('no-ts-type-assertion', [symlinkScanDir])).toThrow(InputError);
    expect(() => configuredMod.detectViolations([symlinkScanDir])).toThrow();
    const cliSymlinkRun = spawnSync('node', [configuredCliPath, symlinkScanDir], {
      cwd: WORKTREE_ROOT,
      encoding: 'utf8',
    });
    expect(cliSymlinkRun.status).toBe(2);

    const oversizeScanDir = join(dir, 'scan-with-oversize');
    mkdirSync(oversizeScanDir);
    writeFileSync(join(oversizeScanDir, 'huge.ts'), `// ${'x'.repeat(MAX_INPUT_BYTES + 32)}\n`, 'utf8');
    expect(() => detectBuiltinRuleViolations('no-ts-type-assertion', [oversizeScanDir])).toThrow(InputError);
    expect(() => configuredMod.detectViolations([oversizeScanDir])).toThrow();
    const cliOversizeRun = spawnSync('node', [configuredCliPath, oversizeScanDir], {
      cwd: WORKTREE_ROOT,
      encoding: 'utf8',
    });
    expect(cliOversizeRun.status).toBe(2);

    // 5. assertSafeTargetPrecheck 遇既有骨架超過 MAX_OUTPUT_FILE_BYTES 時在未帶 --overwrite-configured 下必須 fail-closed 拒絕覆寫。
    const bloatedConfiguredStub = `${readFileSync(configuredCliPath, 'utf8')}\n// ${'p'.repeat(MAX_OUTPUT_FILE_BYTES + 64)}\n`;
    writeFileSync(cliStubPath, bloatedConfiguredStub, 'utf8');
    expect(lstatSync(cliStubPath).size).toBeGreaterThan(MAX_OUTPUT_FILE_BYTES);

    let oversizeOverwriteField = '';
    try {
      writeProposalsToDir(compiledFromReviews, outDir, { overwriteConfigured: false });
    } catch (err) {
      if (err instanceof InputError) oversizeOverwriteField = err.field;
    }
    expect(oversizeOverwriteField).toBe('out-dir');
    expect(lstatSync(cliStubPath).size).toBeGreaterThan(MAX_OUTPUT_FILE_BYTES);

    // 明確傳入 overwriteConfigured: true 時才允許以乾淨提案原子替換。
    writeProposalsToDir(compiledFromReviews, outDir, { overwriteConfigured: true });
    expect(lstatSync(cliStubPath).size).toBeLessThanOrEqual(MAX_OUTPUT_FILE_BYTES);
    expect(readFileSync(cliStubPath, 'utf8')).toContain('export const PROPOSAL_CONFIGURED = false;');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-vendor PoC regressions (A-D): audit-history pullRequests[].findings[], fenced Markdown blocks, [rule:*] title hygiene, and Fix lookahead boundary', () => {
  // PoC A: audit-history pullRequests[].findings[] 跨兩個 PR 重複出現時必須成功匯入並晉升。
  const pocABundle = ingestGitHubReviewsToBundle({
    repository: 'acme-synth/demo-app',
    pullRequests: [
      { number: 1, findings: [{ code: 'staleReview' }] },
      { number: 2, findings: [{ code: 'staleReview' }] },
    ],
  });
  expect(pocABundle.findings.length).toBe(2);
  const pocACompiled = compileFindingsToRules(pocABundle, { minCount: 2 });
  expect(pocACompiled.proposals.length).toBe(1);
  expect(pocACompiled.proposals[0]?.ruleKey).toBe('audit-stale-review');
  expect(pocACompiled.proposals[0]?.distinctPrCount).toBe(2);

  // PoC B: 位於 ~~~ 或 ``` 圍欄程式碼區塊內的 - [P0..P3] 範例絕不可被當成真實審查糾正匯入。
  const pocBTilde = ingestGitHubReviewsToBundle([
    {
      number: 1,
      body: 'Example:\n~~~\n- [P1] src/a.ts — Fake regression\n  Fix: Pretend repair.\n~~~',
    },
  ]);
  expect(pocBTilde.findings).toEqual([]);

  const pocBBacktick = ingestGitHubReviewsToBundle([
    {
      number: 1,
      body: [
        'Format guide:',
        '```markdown',
        '- [P0] [rule:fake-fenced-rule] Fake critical item',
        '  Fix: Fake fenced remediation.',
        '```',
        '- [P1] [rule:real-unfenced-rule] Real unfenced finding',
        '  Fix: Real unfenced repair.',
      ].join('\n'),
    },
  ]);
  expect(pocBBacktick.findings.length).toBe(1);
  expect(pocBBacktick.findings[0]?.ruleKey).toBe('real-unfenced-rule');
  expect(pocBBacktick.findings[0]?.remediation).toBe('Real unfenced repair.');

  // PoC C: 未帶路徑「—」分隔符時，[rule:my-rule] 必須從 title 與預設 remediation 完全剝除。
  const pocCBundle = ingestGitHubReviewsToBundle([
    {
      number: 1,
      body: '- [P1] [rule:my-rule] Custom regression',
    },
  ]);
  expect(pocCBundle.findings.length).toBe(1);
  expect(pocCBundle.findings[0]?.ruleKey).toBe('my-rule');
  expect(pocCBundle.findings[0]?.title).toBe('Custom regression');
  expect(pocCBundle.findings[0]?.remediation).toBe('Enforce deterministic check for: Custom regression');
  expect(pocCBundle.findings[0]?.remediation.includes('[rule:')).toBe(false);

  // PoC D: 前一筆 finding 未附 Fix 時，向後掃描遇到下一筆 - [P0..P3] finding 必須立即停止，不可偷取下一筆的 Fix。
  const pocDBundle = ingestGitHubReviewsToBundle([
    {
      number: 1,
      body: [
        '- [P0] src/a.ts — First regression',
        '- [P1] src/b.ts — Second regression',
        '  Fix: Repair second only.',
      ].join('\n'),
    },
  ]);
  expect(pocDBundle.findings.length).toBe(2);
  expect(pocDBundle.findings[0]?.title).toBe('First regression');
  expect(pocDBundle.findings[0]?.remediation).toBe('Enforce deterministic check for: First regression');
  expect(pocDBundle.findings[1]?.title).toBe('Second regression');
  expect(pocDBundle.findings[1]?.remediation).toBe('Repair second only.');
});
