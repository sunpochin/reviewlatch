/*
檔案用途：驗證 HEAD 綁定執行證據閘門的純核心、本機 git 與 CI 整合測試；所在層：核心與 CLI 測試。
主要關聯：src/evidence.ts、src/policy.ts、src/cli.ts、src/index.ts。
*/
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  buildEvidenceRemediation,
  evaluateCiEvidence,
  evaluateLocalEvidence,
  InputError,
  parseExecutionEvidence,
  parsePolicy,
  resolveRequiredCommands,
  type ExecutionEvidence,
  type Policy,
} from '../../src/index.ts';
import { main, readLocalGit } from '../../src/cli.ts';
import { UNKNOWN_COMMIT_SHA } from '../../src/model.ts';
import { fakeGitHub, HEAD, policy, snapshot } from '../fixtures.ts';

const OTHER_HEAD = 'b'.repeat(40);

function policyWithExecution(): Policy {
  return parsePolicy({
    ...policy(),
    requiredChecks: [{ name: 'test', appId: 15368, command: 'bun run test' }],
    execution: {
      commands: [
        { name: 'test', command: 'bun run test' },
        { name: 'build', command: 'bun run build' },
      ],
    },
  });
}

function validEvidence(overrides: Partial<ExecutionEvidence> = {}): ExecutionEvidence {
  return parseExecutionEvidence({
    schemaVersion: 1,
    head: HEAD,
    workingTreeClean: true,
    runs: [
      { name: 'test', command: 'bun run test', exitCode: 0, at: '2026-01-02T00:00:00Z' },
      { name: 'build', command: 'bun run build', exitCode: 0, at: '2026-01-02T00:00:05Z' },
    ],
    ...overrides,
  });
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Synthetic Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.invalid',
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

describe('policy execution configuration & evidence parsing', () => {
  test('parses optional execution.commands and requiredChecks[].command while preserving backwards compatibility', () => {
    const legacy = parsePolicy(policy());
    expect(legacy.execution).toBeUndefined();
    expect(legacy.requiredChecks).toEqual([{ name: 'test', appId: 15368 }]);

    const withExec = policyWithExecution();
    expect(withExec.execution?.commands).toEqual([
      { name: 'test', command: 'bun run test' },
      { name: 'build', command: 'bun run build' },
    ]);
    expect(withExec.requiredChecks).toEqual([{ name: 'test', appId: 15368, command: 'bun run test' }]);

    const checkOnlyCmd = parsePolicy({
      ...policy(),
      requiredChecks: [{ name: 'test', appId: 15368, command: 'bun run test' }],
    });
    expect(resolveRequiredCommands(checkOnlyCmd)).toEqual([{ name: 'test', command: 'bun run test' }]);
  });

  test('rejects invalid execution policy fields, duplicate names, control characters, and missing execution config', () => {
    expect(() => resolveRequiredCommands(parsePolicy(policy()))).toThrow(InputError);
    expect(() => parsePolicy({ ...policy(), execution: { commands: [] } })).toThrow('execution.commands');
    expect(() => parsePolicy({
      ...policy(),
      execution: {
        commands: [
          { name: 'test', command: 'bun run test' },
          { name: 'test', command: 'bun run test' },
        ],
      },
    })).toThrow('execution.commands');
    expect(() => parsePolicy({
      ...policy(),
      execution: { commands: [{ name: 'test', command: 'bun run test\necho pwn' }] },
    })).toThrow('execution.command.command');
    expect(() => parsePolicy({
      ...policy(),
      execution: { commands: [{ name: 'test\u200b', command: 'bun run test' }] },
    })).toThrow('execution.command.name');
    expect(() => parsePolicy({
      ...policy(),
      execution: { commands: [{ name: 'test', command: 'bun run test', extra: true }] },
    })).toThrow('execution.command.keys');
    expect(() => parsePolicy({
      ...policy(),
      requiredChecks: [{ name: 'test', appId: 15368, command: 'bun run test\r' }],
    })).toThrow('requiredCheck.command');

    const ambiguous = parsePolicy({
      ...policy(),
      requiredChecks: [
        { name: 'test', appId: 1, command: 'bun run test' },
        { name: 'test', appId: 2, command: 'npm test' },
      ],
    });
    expect(() => resolveRequiredCommands(ambiguous)).toThrow('execution');
  });

  test('parseExecutionEvidence rejects invalid schema, bad SHAs, negative exit codes, bad timestamps, and extra keys', () => {
    expect(() => parseExecutionEvidence({ ...validEvidence(), schemaVersion: 2 })).toThrow('evidence.schemaVersion');
    expect(() => parseExecutionEvidence({ ...validEvidence(), head: 'not-a-sha' })).toThrow('evidence.head');
    expect(() => parseExecutionEvidence({ ...validEvidence(), workingTreeClean: 'true' })).toThrow('evidence.workingTreeClean');
    expect(() => parseExecutionEvidence({ ...validEvidence(), extra: 1 })).toThrow('evidence.keys');
    expect(() => parseExecutionEvidence({
      ...validEvidence(),
      runs: [{ name: 'test', command: 'bun run test', exitCode: -1, at: '2026-01-02T00:00:00Z' }],
    })).toThrow('evidence.run.exitCode');
    expect(() => parseExecutionEvidence({
      ...validEvidence(),
      runs: [{ name: 'test', command: 'bun run test', exitCode: 0, at: '2026-02-30T00:00:00Z' }],
    })).toThrow('evidence.run.at');
    expect(() => parseExecutionEvidence({
      ...validEvidence(),
      runs: [{ name: 'test', command: 'bun run test\n', exitCode: 0, at: '2026-01-02T00:00:00Z' }],
    })).toThrow('evidence.run.command');
  });
});

describe('pure local HEAD-bound execution evidence evaluation', () => {
  test('passes only when current HEAD matches, working tree is clean, and all required commands pass verbatim', () => {
    const pol = policyWithExecution();
    const dec = evaluateLocalEvidence(validEvidence(), { head: HEAD, workingTreeClean: true, dirtyCount: 0 }, pol);
    expect(dec).toEqual({
      ready: true,
      reasons: [],
      verifiedCommands: ['build', 'test'],
      verifiedChecks: [],
    });
    const rem = buildEvidenceRemediation(dec, pol, { mode: 'local' });
    expect(rem).toEqual({
      code: 'ready',
      retryable: false,
      evidenceStatus: 'complete',
      safeNextAction: expect.stringContaining('current clean HEAD'),
      suggestedCommand: 'git status --short',
      failingChecks: [],
      unresolvedThreadIds: [],
    });
  });

  test('fails closed on dirty working tree, dirty recorded evidence, HEAD mismatch, and missing evidence', () => {
    const pol = policyWithExecution();

    const dirtyLive = evaluateLocalEvidence(validEvidence(), { head: HEAD, workingTreeClean: false, dirtyCount: 2 }, pol);
    expect(dirtyLive.ready).toBe(false);
    expect(dirtyLive.verifiedCommands).toEqual([]);
    expect(dirtyLive.reasons[0]).toEqual({ code: 'dirtyTree', detail: '2 uncommitted path(s)' });
    const dirtyRem = buildEvidenceRemediation(dirtyLive, pol, { mode: 'local' });
    expect(dirtyRem.code).toBe('dirtyTree');
    expect(dirtyRem.evidenceStatus).toBe('stale');
    expect(dirtyRem.suggestedCommand).toBe('bun run test && bun run build');
    expect(dirtyRem.failingChecks).toEqual(['build', 'test']);

    const dirtyRecorded = evaluateLocalEvidence(validEvidence({ workingTreeClean: false }), { head: HEAD, workingTreeClean: true }, pol);
    expect(dirtyRecorded.ready).toBe(false);
    expect(dirtyRecorded.verifiedCommands).toEqual([]);
    expect(dirtyRecorded.reasons[0]?.code).toBe('dirtyTree');

    const staleHead = evaluateLocalEvidence(validEvidence({ head: OTHER_HEAD }), { head: HEAD, workingTreeClean: true }, pol);
    expect(staleHead.ready).toBe(false);
    expect(staleHead.verifiedCommands).toEqual([]);
    expect(staleHead.reasons[0]?.code).toBe('headMismatch');
    const headRem = buildEvidenceRemediation(staleHead, pol, { mode: 'local' });
    expect(headRem.code).toBe('headMismatch');
    expect(headRem.evidenceStatus).toBe('stale');
    expect(headRem.suggestedCommand).toBe('bun run test && bun run build');

    const zeroEvHead = evaluateLocalEvidence(validEvidence({ head: UNKNOWN_COMMIT_SHA }), { head: HEAD, workingTreeClean: true }, pol);
    expect(zeroEvHead.ready).toBe(false);
    expect(zeroEvHead.reasons[0]?.code).toBe('headMismatch');

    expect(() => evaluateLocalEvidence(validEvidence(), { head: UNKNOWN_COMMIT_SHA, workingTreeClean: true }, pol)).toThrow('local.head');

    const missing = evaluateLocalEvidence(null, { head: HEAD, workingTreeClean: true }, pol);
    expect(missing.ready).toBe(false);
    expect(missing.reasons).toEqual([{ code: 'evidenceMissing' }]);
    const missingRem = buildEvidenceRemediation(missing, pol, { mode: 'local' });
    expect(missingRem.code).toBe('evidenceMissing');
    expect(missingRem.evidenceStatus).toBe('incomplete');
    expect(missingRem.suggestedCommand).toBe('bun run test && bun run build');
  });

  test('fails closed on missing, mismatched, or failed commands and names only the exact trusted command(s) to re-run', () => {
    const pol = policyWithExecution();

    const missingBuild = evaluateLocalEvidence(
      validEvidence({
        runs: [{ name: 'test', command: 'bun run test', exitCode: 0, at: '2026-01-02T00:00:00Z' }],
      }),
      { head: HEAD, workingTreeClean: true },
      pol,
    );
    expect(missingBuild.ready).toBe(false);
    expect(missingBuild.verifiedCommands).toEqual(['test']);
    const missRem = buildEvidenceRemediation(missingBuild, pol, { mode: 'local' });
    expect(missRem.code).toBe('commandMissing');
    expect(missRem.failingChecks).toEqual(['build']);
    expect(missRem.suggestedCommand).toBe('bun run build');

    const spoofedCmd = evaluateLocalEvidence(
      validEvidence({
        runs: [
          { name: 'test', command: 'echo fake; rm -rf /', exitCode: 0, at: '2026-01-02T00:00:00Z' },
          { name: 'build', command: 'bun run build', exitCode: 0, at: '2026-01-02T00:00:05Z' },
        ],
      }),
      { head: HEAD, workingTreeClean: true },
      pol,
    );
    expect(spoofedCmd.ready).toBe(false);
    expect(spoofedCmd.reasons).toEqual([{ code: 'commandMismatch', detail: 'test' }]);
    const spoofRem = buildEvidenceRemediation(spoofedCmd, pol, { mode: 'local' });
    expect(spoofRem.code).toBe('commandMismatch');
    expect(spoofRem.suggestedCommand).toBe('bun run test');
    expect(spoofRem.suggestedCommand).not.toContain('rm -rf');

    // 同名結果同時出現成功與失敗時不可猜測，必須 fail closed。
    const conflictingRuns = evaluateLocalEvidence(
      validEvidence({
        runs: [
          { name: 'test', command: 'bun run test', exitCode: 0, at: '2026-01-02T00:00:00Z' },
          { name: 'test', command: 'bun run test', exitCode: 1, at: '2026-01-02T00:00:02Z' },
          { name: 'build', command: 'bun run build', exitCode: 0, at: '2026-01-02T00:00:05Z' },
        ],
      }),
      { head: HEAD, workingTreeClean: true },
      pol,
    );
    expect(conflictingRuns.ready).toBe(false);
    expect(conflictingRuns.reasons).toEqual([{ code: 'commandFailed', detail: 'test' }]);
    const failRem = buildEvidenceRemediation(conflictingRuns, pol, { mode: 'local' });
    expect(failRem.code).toBe('commandFailed');
    expect(failRem.evidenceStatus).toBe('complete');
    expect(failRem.suggestedCommand).toBe('bun run test');
  });

  test('parenthesizes compound || or ; commands without unnecessarily wrapping pipes and fails closed on untyped callers', () => {
    const pol = parsePolicy({
      ...policy(),
      execution: {
        commands: [
          { name: 'lint', command: 'bun run lint || false' },
          { name: 'test', command: 'bun run test | cat' },
        ],
      },
    });
    const missing = evaluateLocalEvidence(null, { head: HEAD, workingTreeClean: true }, pol);
    const rem = buildEvidenceRemediation(missing, pol, { mode: 'local' });
    expect(rem.suggestedCommand).toBe('(bun run lint || false) && bun run test | cat');

    // 未經 TypeScript 檢查的 JS 呼叫端傳入 truthy 字串 'false' 仍必須 fail closed。
    const untypedDirty = evaluateLocalEvidence(
      { ...validEvidence(), workingTreeClean: 'false' as unknown as boolean },
      { head: HEAD, workingTreeClean: true },
      policyWithExecution(),
    );
    expect(untypedDirty.ready).toBe(false);
    expect(untypedDirty.reasons[0]?.code).toBe('dirtyTree');
    expect(untypedDirty.verifiedCommands).toEqual([]);
  });
});

describe('pure CI Check Runs execution evidence evaluation', () => {
  test('verifies required GitHub Check Runs on PR HEAD and never suggests gh pr merge', () => {
    const pol = policyWithExecution();
    const s = snapshot();
    const readyDec = evaluateCiEvidence(s, pol);
    expect(readyDec).toEqual({
      ready: true,
      reasons: [],
      verifiedCommands: [],
      verifiedChecks: ['test'],
    });
    const readyRem = buildEvidenceRemediation(readyDec, pol, { mode: 'ci', repository: s.repository, number: s.number });
    expect(readyRem.code).toBe('ready');
    expect(readyRem.suggestedCommand).toBe('reviewlatch status 7 --repo example/project --config <CONFIG> --json');
    expect(readyRem.suggestedCommand).not.toContain('gh pr merge');

    const failedSnap = { ...s, checks: [{ name: 'test', state: 'FAILURE', appId: 15368 }] };
    const failedDec = evaluateCiEvidence(failedSnap, pol);
    expect(failedDec.ready).toBe(false);
    expect(failedDec.reasons).toEqual([{ code: 'checkFailed', detail: 'test' }]);
    const failedRem = buildEvidenceRemediation(failedDec, pol, { mode: 'ci', repository: s.repository, number: s.number });
    expect(failedRem.code).toBe('checkFailed');
    expect(failedRem.retryable).toBe(true);
    expect(failedRem.suggestedCommand).toBe('bun run test');
    expect(failedRem.failingChecks).toEqual(['test']);

    // 未在政策映射本機指令時，CI 失敗應退回 gh pr checks。
    const unmappedPol = parsePolicy(policy());
    const unmappedFailRem = buildEvidenceRemediation(
      evaluateCiEvidence(failedSnap, unmappedPol),
      unmappedPol,
      { mode: 'ci', repository: s.repository, number: s.number },
    );
    expect(unmappedFailRem.suggestedCommand).toBe('gh pr checks 7 --repo example/project');

    const missingSnap = { ...s, checks: [{ name: 'test', state: 'SUCCESS', appId: 99999 }] };
    const missingDec = evaluateCiEvidence(missingSnap, unmappedPol);
    expect(missingDec.ready).toBe(false);
    expect(missingDec.reasons).toEqual([{ code: 'checkMissing', detail: 'test' }]);
    const missingRem = buildEvidenceRemediation(missingDec, unmappedPol, { mode: 'ci', repository: s.repository, number: s.number });
    expect(missingRem.code).toBe('checkMissing');
    expect(missingRem.retryable).toBe(true);
    expect(missingRem.suggestedCommand).toBe('reviewlatch evidence 7 --repo example/project --config <CONFIG> --json');

    const unknownHeadDec = evaluateCiEvidence({ ...s, head: UNKNOWN_COMMIT_SHA }, pol);
    expect(unknownHeadDec.ready).toBe(false);
    expect(unknownHeadDec.reasons[0]?.code).toBe('headMismatch');
  });
});

describe('CLI evidence command (real local git repo + CI modes)', () => {
  test('enforces clean tree, exact HEAD SHA, missing file, failed run, and drift end-to-end in a real git repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-ev-'));
    try {
      const repoDir = join(dir, 'repo');
      const configPath = join(dir, 'policy.json');
      const evidencePath = join(dir, 'evidence.json');
      writeFileSync(configPath, JSON.stringify({
        ...policy(),
        execution: {
          commands: [
            { name: 'test', command: 'bun run test' },
            { name: 'build', command: 'bun run build' },
          ],
        },
      }));

      // 建立合成 git repo 並產生初始提交。
      git(dir, ['init', repoDir]);
      writeFileSync(join(repoDir, 'app.txt'), 'v1\n');
      git(repoDir, ['add', 'app.txt']);
      git(repoDir, ['commit', '-m', 'init']);
      const head1 = git(repoDir, ['rev-parse', 'HEAD']);
      expect(readLocalGit(repoDir).head).toBe(head1);

      // 1. 證據檔案缺失 -> exit 1 + evidenceMissing + 確切重跑指令。
      const missOut: string[] = [];
      expect(main(['evidence', '--config', configPath, '--evidence', evidencePath, '--cwd', repoDir, '--json'], () => { throw new Error('network'); }, (l) => missOut.push(l))).toBe(1);
      const missJson = JSON.parse(missOut[0]!);
      expect(missJson.mode).toBe('local');
      expect(missJson.head).toBe(head1);
      expect(missJson.workingTreeClean).toBe(true);
      expect(missJson.remediation.code).toBe('evidenceMissing');
      expect(missJson.remediation.suggestedCommand).toBe('bun run test && bun run build');

      // 2. 寫入符合 head1 的通過證據 -> exit 0。
      writeFileSync(evidencePath, JSON.stringify({
        schemaVersion: 1,
        head: head1,
        workingTreeClean: true,
        runs: [
          { name: 'test', command: 'bun run test', exitCode: 0, at: '2026-01-02T00:00:00Z' },
          { name: 'build', command: 'bun run build', exitCode: 0, at: '2026-01-02T00:00:01Z' },
        ],
      }));
      const passOut: string[] = [];
      expect(main(['evidence', '--config', configPath, '--evidence', evidencePath, '--cwd', repoDir, '--json'], () => { throw new Error('network'); }, (l) => passOut.push(l))).toBe(0);
      expect(JSON.parse(passOut[0]!).decision.ready).toBe(true);

      // 3. 驗證後修改檔案未提交 -> exit 1 + dirtyTree。
      writeFileSync(join(repoDir, 'app.txt'), 'v2\n');
      const dirtyOut: string[] = [];
      expect(main(['evidence', '--config', configPath, '--evidence', evidencePath, '--cwd', repoDir, '--json'], () => { throw new Error('network'); }, (l) => dirtyOut.push(l))).toBe(1);
      const dirtyJson = JSON.parse(dirtyOut[0]!);
      expect(dirtyJson.workingTreeClean).toBe(false);
      expect(dirtyJson.remediation.code).toBe('dirtyTree');
      expect(dirtyJson.remediation.suggestedCommand).toBe('bun run test && bun run build');

      // 4. 提交修改產生新 HEAD -> 舊 head1 證據必須 fail closed (exit 1 + headMismatch)。
      git(repoDir, ['add', 'app.txt']);
      git(repoDir, ['commit', '-m', 'v2']);
      const head2 = git(repoDir, ['rev-parse', 'HEAD']);
      expect(head2).not.toBe(head1);
      const staleTextOut: string[] = [];
      expect(main(['evidence', '--config', configPath, '--evidence', evidencePath, '--cwd', repoDir], () => { throw new Error('network'); }, (l) => staleTextOut.push(l))).toBe(1);
      expect(staleTextOut.join('\n')).toContain('Blocked.');
      expect(staleTextOut.join('\n')).toContain('Next: bun run test && bun run build');

      // 5. 寫入失敗執行結果 -> exit 1 + commandFailed + 只重跑失敗指令。
      writeFileSync(evidencePath, JSON.stringify({
        schemaVersion: 1,
        head: head2,
        workingTreeClean: true,
        runs: [
          { name: 'test', command: 'bun run test', exitCode: 0, at: '2026-01-02T00:01:00Z' },
          { name: 'build', command: 'bun run build', exitCode: 2, at: '2026-01-02T00:01:01Z' },
        ],
      }));
      const failOut: string[] = [];
      expect(main(['evidence', '--config', configPath, '--evidence', evidencePath, '--cwd', repoDir, '--json'], () => { throw new Error('network'); }, (l) => failOut.push(l))).toBe(1);
      const failJson = JSON.parse(failOut[0]!);
      expect(failJson.remediation.code).toBe('commandFailed');
      expect(failJson.remediation.suggestedCommand).toBe('bun run build');

      // 6. 非 git 目錄應以 exit 2 + git 錯誤阻擋。
      const nonGitOut: string[] = [];
      expect(main(['evidence', '--config', configPath, '--evidence', evidencePath, '--cwd', dir, '--json'], () => { throw new Error('network'); }, (l) => nonGitOut.push(l))).toBe(2);
      const nonGitJson = JSON.parse(nonGitOut[0]!);
      expect(nonGitJson.error).toBe('git');
      expect(nonGitJson.remediation.code).toBe('git');

      // 7. 符號連結證據檔應以 exit 2 拒絕。
      const linkPath = join(dir, 'evidence-link.json');
      symlinkSync(evidencePath, linkPath);
      expect(main(['evidence', '--config', configPath, '--evidence', linkPath, '--cwd', repoDir], () => { throw new Error('network'); }, () => {})).toBe(2);

      // 8. 讀取期間 HEAD 或工作樹漂移應以 exit 2 + changed 阻擋。
      let calls = 0;
      const driftOut: string[] = [];
      expect(main(
        ['evidence', '--config', configPath, '--evidence', evidencePath, '--json'],
        () => { throw new Error('network'); },
        (l) => driftOut.push(l),
        () => (++calls === 1
          ? { head: head2, workingTreeClean: true, dirtyCount: 0, porcelain: '' }
          : { head: head2, workingTreeClean: false, dirtyCount: 1, porcelain: ' M app.txt\n' }),
      )).toBe(2);
      expect(JSON.parse(driftOut[0]!).error).toBe('changed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports CI offline snapshot and live PR modes and rejects invalid flag combinations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-ev-ci-'));
    try {
      const configPath = join(dir, 'policy.json');
      writeFileSync(configPath, JSON.stringify({
        ...policy(),
        requiredChecks: [{ name: 'test', appId: 15368, command: 'bun run test' }],
      }));

      // Offline snapshot ready -> exit 0
      const offlineReady: string[] = [];
      expect(main(['evidence', '--config', configPath, '--snapshot', 'examples/ready.json', '--json'], () => { throw new Error('network'); }, (l) => offlineReady.push(l))).toBe(0);
      const readyJson = JSON.parse(offlineReady[0]!);
      expect(readyJson.mode).toBe('ci');
      expect(readyJson.decision.ready).toBe(true);
      expect(readyJson.decision.verifiedChecks).toEqual(['test']);

      // Live PR with failed CI check -> exit 1 naming exact command
      const failGh = fakeGitHub({ ...snapshot(), checks: [{ name: 'test', state: 'FAILURE', appId: 15368 }] });
      const liveFail: string[] = [];
      expect(main(['evidence', '7', '--repo', 'example/project', '--config', configPath, '--json'], failGh.run, (l) => liveFail.push(l))).toBe(1);
      const failJson = JSON.parse(liveFail[0]!);
      expect(failJson.remediation.code).toBe('checkFailed');
      expect(failJson.remediation.suggestedCommand).toBe('bun run test');

      // 無效旗標組合皆以 exit 2 拒絕。
      const badInvocations = [
        ['evidence', '--config', configPath],
        ['evidence', '--config', configPath, '--evidence', 'ev.json', '--snapshot', 'examples/ready.json'],
        ['evidence', '7', '--repo', 'example/project', '--config', configPath, '--evidence', 'ev.json'],
        ['evidence', '--config', configPath, '--snapshot', 'examples/ready.json', '--cwd', dir],
        ['evidence', '--config', configPath, '--snapshot', 'examples/ready.json', '--release'],
        ['status', '7', '--repo', 'example/project', '--config', configPath, '--evidence', 'ev.json'],
        ['check', '--config', configPath, '--snapshot', 'examples/ready.json', '--cwd', dir],
      ];
      for (const argv of badInvocations) {
        expect(main(argv, () => { throw new Error('network'); }, () => {})).toBe(2);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
