/*
檔案用途：驗證 auditHistoryToSarif 純函式輸出、SARIF 2.1.0 結構、控制字元消毒與 CLI --format sarif 邊界；所在層：單元測試。
主要關聯：history.ts、cli.ts、index.ts、package.json。
*/
import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
import { main } from '../../src/cli.ts';
import {
  auditHistory,
  auditHistoryToSarif,
  REVIEWLATCH_VERSION,
  SARIF_SCHEMA_URI,
} from '../../src/index.ts';
import type { Snapshot } from '../../src/model.ts';
import { HEAD, policy, snapshot } from '../fixtures.ts';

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

test('REVIEWLATCH_VERSION matches package.json version', () => {
  const pkg: unknown = JSON.parse(readFileSync('package.json', 'utf8'));
  // 直接縮小 JSON.parse 回傳的 unknown 型別，避免型別斷言。
  const version = typeof pkg === 'object' && pkg !== null && 'version' in pkg && typeof pkg.version === 'string' ? pkg.version : undefined;
  expect(REVIEWLATCH_VERSION).toBe(version);
});

test('auditHistoryToSarif handles empty and clean merged history', () => {
  const emptySarif = auditHistoryToSarif(auditHistory([], null));
  expect(emptySarif.version).toBe('2.1.0');
  expect(emptySarif.$schema).toBe(SARIF_SCHEMA_URI);
  expect(emptySarif.runs).toHaveLength(1);
  expect(emptySarif.runs[0]?.tool.driver.name).toBe('reviewlatch');
  expect(emptySarif.runs[0]?.tool.driver.version).toBe(REVIEWLATCH_VERSION);
  expect(emptySarif.runs[0]?.tool.driver.rules.map((r) => r.id)).toEqual([
    'RL001',
    'RL002',
    'RL003',
    'RL004',
    'RL005',
    'RL006',
    'RL007',
    'RL008',
  ]);
  expect(emptySarif.runs[0]?.invocations).toEqual([{ executionSuccessful: true }]);
  expect(emptySarif.runs[0]?.results).toEqual([]);

  const cleanSarif = auditHistoryToSarif(auditHistory([mergedSnapshot({ number: 10 })], policy()));
  expect(cleanSarif.runs[0]?.results).toEqual([]);
});

test('auditHistoryToSarif maps every finding class, unpinnedChecks telemetry, and strips control/bidi chars', () => {
  const altHead = 'b'.repeat(40);
  const report = auditHistory([
    mergedSnapshot({
      number: 201,
      head: altHead,
      reviews: [{ login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' }],
    }),
    mergedSnapshot({
      number: 202,
      baseBranch: 'release/\u202ev1\x1b[31m',
      reviews: [{ login: 'reviewer-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: '2026-01-02T01:00:00.000Z' }],
      threads: [{ id: 'PRRT_1', resolved: false, path: 'src/a.ts' }],
      checks: [
        { name: 'test', state: 'FAILURE', appId: 15368 },
        { name: 'legacy-ci', state: 'SUCCESS', appId: null },
      ],
    }),
    mergedSnapshot({
      number: 203,
      checks: [{ name: 'test', state: 'SUCCESS', appId: null }],
    }),
  ], policy());

  const sarif = auditHistoryToSarif(report);
  const results = sarif.runs[0]!.results;
  const byRule = (ruleId: string) => results.filter((r) => r.ruleId === ruleId);

  expect(byRule('RL001')).toHaveLength(1);
  expect(byRule('RL002')).toHaveLength(1);
  expect(byRule('RL003')).toHaveLength(1);
  expect(byRule('RL004')).toHaveLength(1);
  expect(byRule('RL005')).toHaveLength(1);
  expect(byRule('RL007')).toHaveLength(1);
  expect(byRule('RL008')).toHaveLength(2);
  for (const noteResult of byRule('RL008')) {
    expect(noteResult.level).toBe('note');
  }

  const serialized = JSON.stringify(sarif);
  expect(serialized).not.toContain('\u202e');
  expect(serialized).not.toContain('\x1b');
  expect(serialized).not.toContain('/Users/');
  expect(serialized).not.toContain('file://');
  expect(byRule('RL005')[0]?.message.text).toContain('release/ v1 [31m');
  expect(byRule('RL005')[0]?.locations[0]?.physicalLocation.artifactLocation.uri).toBe('example/project/pull/202');
});

test('auditHistoryToSarif escapes literal braces in message.text while preserving sanitized properties', () => {
  const report = auditHistory([
    mergedSnapshot({
      number: 204,
      baseBranch: 'release/{0}',
      checks: [
        { name: 'build ({0})', state: 'FAILURE', appId: 15368 },
        { name: 'legacy-ci', state: 'SUCCESS', appId: null },
      ],
    }),
  ], {
    ...policy(),
    requiredChecks: [{ name: 'build ({0})', appId: 15368 }],
  });

  const sarif = auditHistoryToSarif(report);
  const results = sarif.runs[0]!.results;
  const baseResult = results.find((r) => r.ruleId === 'RL005');
  const checkResult = results.find((r) => r.ruleId === 'RL007');
  const unpinnedResult = results.find((r) => r.ruleId === 'RL008');

  expect(baseResult?.message.text).toBe(
    `PR #204 (${HEAD.slice(0, 10)} -> release/{{0}}): Merged into a branch outside policy baseBranches. (release/{{0}})`,
  );
  expect(baseResult?.properties.baseBranch).toBe('release/{0}');
  expect(baseResult?.properties.detail).toBe('release/{0}');

  expect(checkResult?.message.text).toBe(
    `PR #204 (${HEAD.slice(0, 10)} -> release/{{0}}): Required or baseline CI check did not finish in SUCCESS state. (build ({{0}}))`,
  );
  expect(checkResult?.properties.baseBranch).toBe('release/{0}');
  expect(checkResult?.properties.detail).toBe('build ({0})');

  expect(unpinnedResult?.message.text).toBe(
    `PR #204 (${HEAD.slice(0, 10)} -> release/{{0}}): PR relied on classic commit statuses or checks without a pinned GitHub App ID.`,
  );
  expect(unpinnedResult?.properties.baseBranch).toBe('release/{0}');

  // 確認直接呼叫 auditHistoryToSarif 時，head 在 slice(0, 10) 邊界截斷前的大括號仍會完整成對跳脫。
  const directSarif = auditHistoryToSarif({
    ...report,
    pullRequests: [
      {
        ...report.pullRequests[0]!,
        head: 'abcdefghi{0}tail',
        baseBranch: 'topic/{{a}}',
        findings: [{ code: 'checkMissing', detail: 'lint ({1})' }],
        unpinnedChecks: false,
      },
    ],
  });
  const directResult = directSarif.runs[0]!.results[0];
  expect(directResult?.message.text).toBe(
    'PR #204 (abcdefghi{{ -> topic/{{{{a}}}}): Required CI check or pinned app evidence was missing at merge. (lint ({{1}}))',
  );
  expect(directResult?.properties.head).toBe('abcdefghi{0}tail');
  expect(directResult?.properties.baseBranch).toBe('topic/{{a}}');
  expect(directResult?.properties.detail).toBe('lint ({1})');
});

test('CLI audit-history --format sarif preserves exit codes 0/1/2 and rejects invalid combinations', () => {
  const sarifOut: string[] = [];
  expect(
    main(
      ['audit-history', '--snapshots', 'examples/history.json', '--config', 'examples/reviewlatch.json', '--format', 'sarif'],
      () => { throw new Error('network'); },
      (line) => sarifOut.push(line),
    ),
  ).toBe(1);
  const parsed = JSON.parse(sarifOut[0]!);
  expect(parsed.version).toBe('2.1.0');
  expect(parsed.runs[0].results.length).toBeGreaterThan(0);

  const cleanOut: string[] = [];
  expect(
    main(
      ['audit-history', '--snapshots', 'examples/history.json', '--format', 'sarif'],
      () => { throw new Error('network'); },
      (line) => cleanOut.push(line),
    ),
  ).toBe(1);
  expect(JSON.parse(cleanOut[0]!).version).toBe('2.1.0');

  // unpinnedChecks 單獨出現時不可將 clean PR 誤判為 exit 1。
  const unpinnedCleanReport = auditHistory([
    mergedSnapshot({ number: 300, checks: [{ name: 'test', state: 'SUCCESS', appId: null }] }),
  ]);
  expect(unpinnedCleanReport.summary.riskyMerged).toBe(0);
  expect(unpinnedCleanReport.summary.unpinnedCheckPrs).toBe(1);
  const unpinnedSarif = auditHistoryToSarif(unpinnedCleanReport);
  expect(unpinnedSarif.runs[0]?.results).toHaveLength(1);
  expect(unpinnedSarif.runs[0]?.results[0]?.ruleId).toBe('RL008');

  const badInvocations = [
    ['audit-history', '--snapshots', 'examples/history.json', '--format', 'sarif', '--json'],
    ['audit-history', '--snapshots', 'examples/history.json', '--format', 'xml'],
    ['check', '--config', 'examples/reviewlatch.json', '--snapshot', 'examples/ready.json', '--format', 'sarif'],
    ['status', '7', '--repo', 'example/project', '--config', 'examples/reviewlatch.json', '--format', 'sarif'],
  ];
  for (const argv of badInvocations) {
    expect(main(argv, () => { throw new Error('network'); }, () => {})).toBe(2);
  }
});
