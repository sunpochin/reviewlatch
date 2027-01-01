/*
檔案用途：決定性 HEAD 綁定執行證據驗證核心；所在層：不做 I/O 的核心。
主要關聯：model.ts、policy.ts、remediation.ts、cli.ts、index.ts。
*/
import {
  array,
  assertOwnKeys,
  boolean,
  hasInvisibleChars,
  InputError,
  integer,
  nonBlankString,
  object,
  repository,
  sha,
  time,
  UNKNOWN_COMMIT_SHA,
  type Snapshot,
} from './model.ts';
import type { ExecutionCommand, Policy } from './policy.ts';
import type { Remediation } from './remediation.ts';

export type ExecutionRun = {
  name: string;
  command: string;
  exitCode: number;
  at: string;
};

export type ExecutionEvidence = {
  schemaVersion: 1;
  head: string;
  workingTreeClean: boolean;
  runs: ExecutionRun[];
};

export type LocalGitState = {
  head: string;
  workingTreeClean: boolean;
  dirtyCount?: number;
};

export type EvidenceReasonCode =
  | 'dirtyTree'
  | 'headMismatch'
  | 'evidenceMissing'
  | 'commandMissing'
  | 'commandMismatch'
  | 'commandFailed'
  | 'checkMissing'
  | 'checkFailed';

export type EvidenceReason = {
  code: EvidenceReasonCode;
  detail?: string;
};

export type EvidenceDecision = {
  ready: boolean;
  reasons: EvidenceReason[];
  verifiedCommands: string[];
  verifiedChecks: string[];
};

export type EvidenceRemediationContext =
  | { mode: 'local' }
  | { mode: 'ci'; repository: string; number: number };

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

const EVIDENCE_REASON_PRIORITY: readonly EvidenceReasonCode[] = [
  'dirtyTree',
  'headMismatch',
  'evidenceMissing',
  'commandMissing',
  'commandMismatch',
  'commandFailed',
  'checkMissing',
  'checkFailed',
];

function safeText(value: unknown, field: string): string {
  const s = nonBlankString(value, field);
  if (CONTROL_CHAR_RE.test(s) || hasInvisibleChars(s)) throw new InputError(field);
  return s;
}

export function parseExecutionEvidence(value: unknown): ExecutionEvidence {
  const v = object(value, 'evidence');
  assertOwnKeys(v, ['schemaVersion', 'head', 'workingTreeClean', 'runs'], 'evidence.keys');
  if (v.schemaVersion !== 1) throw new InputError('evidence.schemaVersion');
  const head = sha(v.head, 'evidence.head');
  const workingTreeClean = boolean(v.workingTreeClean, 'evidence.workingTreeClean');
  const runs = array(v.runs, 'evidence.runs').map((item): ExecutionRun => {
    const r = object(item, 'evidence.run');
    assertOwnKeys(r, ['name', 'command', 'exitCode', 'at'], 'evidence.run.keys');
    return {
      name: safeText(r.name, 'evidence.run.name'),
      command: safeText(r.command, 'evidence.run.command'),
      exitCode: integer(r.exitCode, 'evidence.run.exitCode', 0),
      at: time(r.at, 'evidence.run.at'),
    };
  });
  return { schemaVersion: 1, head, workingTreeClean, runs };
}

export function resolveRequiredCommands(policy: Policy): ExecutionCommand[] {
  if (policy.execution && policy.execution.commands.length > 0) {
    return policy.execution.commands;
  }
  const byName = new Map<string, string>();
  for (const check of policy.requiredChecks) {
    if (check.command === undefined) continue;
    const prev = byName.get(check.name);
    // 同名 requiredCheck 若綁定不同指令即屬歧義設定，必須 fail closed。
    if (prev !== undefined && prev !== check.command) throw new InputError('execution');
    byName.set(check.name, check.command);
  }
  if (!byName.size) throw new InputError('execution');
  return [...byName.entries()].map(([name, command]) => ({ name, command }));
}

export function evaluateLocalEvidence(
  evidence: ExecutionEvidence | null,
  local: LocalGitState,
  policy: Policy,
): EvidenceDecision {
  const state = object(local, 'local');
  const currentHead = sha(state.head, 'local.head');
  // 全零占位 SHA 不可視為有效的本機 HEAD 提交。
  if (currentHead === UNKNOWN_COMMIT_SHA) throw new InputError('local.head');
  const workingTreeClean = boolean(state.workingTreeClean, 'local.workingTreeClean');
  const dirtyCount = state.dirtyCount === undefined ? undefined : integer(state.dirtyCount, 'local.dirtyCount', 0);
  const required = resolveRequiredCommands(policy);

  const reasons: EvidenceReason[] = [];
  const add = (code: EvidenceReasonCode, detail?: string) => reasons.push(detail ? { code, detail } : { code });

  if (!workingTreeClean) {
    add('dirtyTree', dirtyCount && dirtyCount > 0 ? `${dirtyCount} uncommitted path(s)` : 'working tree has uncommitted changes');
  }

  if (evidence === null) {
    add('evidenceMissing');
    return { ready: false, reasons, verifiedCommands: [], verifiedChecks: [] };
  }

  const evidenceObj = object(evidence, 'evidence');
  const runs = array(evidenceObj.runs, 'evidence.runs') as ExecutionRun[];
  const evidenceClean = evidenceObj.workingTreeClean === true;
  if (!evidenceClean) {
    add('dirtyTree', 'evidence recorded on dirty working tree');
  }

  const headMatches = typeof evidenceObj.head === 'string'
    && evidenceObj.head !== UNKNOWN_COMMIT_SHA
    && evidenceObj.head === currentHead;
  if (!headMatches) {
    const recorded = typeof evidenceObj.head === 'string' ? evidenceObj.head.slice(0, 10) : 'invalid';
    add('headMismatch', `${recorded} != ${currentHead.slice(0, 10)}`);
  }

  const canVerify = workingTreeClean && evidenceClean && headMatches;
  const verifiedCommands: string[] = [];
  for (const req of required) {
    const found = runs.filter((r) => r && typeof r === 'object' && r.name === req.name);
    if (!found.length) {
      add('commandMissing', req.name);
    } else if (found.some((r) => r.command !== req.command)) {
      // 比對政策中受信任的完整指令字串，避免以同名 noop 指令蒙混過關。
      add('commandMismatch', req.name);
    } else if (found.some((r) => r.exitCode !== 0)) {
      // 同名多筆執行結果只要任一筆非零即 fail closed，不猜測哪一筆才算數。
      add('commandFailed', req.name);
    } else if (canVerify) {
      verifiedCommands.push(req.name);
    }
  }

  return {
    ready: reasons.length === 0,
    reasons,
    verifiedCommands: verifiedCommands.sort(),
    verifiedChecks: [],
  };
}

export function evaluateCiEvidence(snapshot: Snapshot, policy: Policy): EvidenceDecision {
  const reasons: EvidenceReason[] = [];
  const add = (code: EvidenceReasonCode, detail?: string) => reasons.push(detail ? { code, detail } : { code });
  const headValid = typeof snapshot.head === 'string'
    && /^[a-f0-9]{40}$/.test(snapshot.head)
    && snapshot.head !== UNKNOWN_COMMIT_SHA;
  if (!headValid) {
    add('headMismatch', 'unknown PR head SHA');
  }

  const verified = new Set<string>();
  for (const required of policy.requiredChecks) {
    const found = snapshot.checks.filter(
      (c) => c.name === required.name && (required.appId === null || required.appId === c.appId),
    );
    if (!found.length) {
      add('checkMissing', required.name);
    } else if (found.some((c) => c.state !== 'SUCCESS')) {
      add('checkFailed', required.name);
    } else if (headValid) {
      verified.add(required.name);
    }
  }

  return {
    ready: reasons.length === 0,
    reasons,
    verifiedCommands: [],
    verifiedChecks: [...verified].sort(),
  };
}

function safeRepo(value: string): string {
  try {
    return repository(value);
  } catch {
    return '<OWNER/REPO>';
  }
}

function safePrNumber(value: number): string {
  return Number.isSafeInteger(value) && value >= 1 ? String(value) : '<PR>';
}

function joinCommands(commands: readonly string[]): string {
  const unique: string[] = [];
  for (const cmd of commands) {
    if (!unique.includes(cmd)) unique.push(cmd);
  }
  if (!unique.length) return '';
  if (unique.length === 1) return unique[0]!;
  // 僅當多條指令串接且個別指令含 ||、; 或背景 & 時以括號保住優先序。
  return unique.map((cmd) => (/\|\||;|(?:^|[^&])&(?:[^&]|$)/.test(cmd) ? `(${cmd})` : cmd)).join(' && ');
}

function pickPrimaryReason(reasons: readonly EvidenceReason[]): EvidenceReasonCode | null {
  const present = new Set(reasons.map((r) => r.code));
  for (const code of EVIDENCE_REASON_PRIORITY) {
    if (present.has(code)) return code;
  }
  return null;
}

function lookupCiCommands(names: readonly string[], policy: Policy): string[] {
  const execMap = new Map<string, string>();
  if (policy.execution) {
    for (const cmd of policy.execution.commands) execMap.set(cmd.name, cmd.command);
  }
  const commands: string[] = [];
  for (const name of names) {
    const checkCmds = policy.requiredChecks
      .filter((c) => c.name === name && c.command !== undefined)
      .map((c) => c.command!);
    if (checkCmds.length > 0) {
      commands.push(...checkCmds);
    } else {
      const mapped = execMap.get(name);
      if (mapped) commands.push(mapped);
    }
  }
  return commands;
}

export function buildEvidenceRemediation(
  decision: EvidenceDecision,
  policy: Policy,
  context: EvidenceRemediationContext,
): Remediation {
  if (decision.ready) {
    if (context.mode === 'ci') {
      const repo = safeRepo(context.repository);
      const pr = safePrNumber(context.number);
      // CI 執行證據通過不等同完整合併條件，僅引導至 status 驗證審查與討論。
      return {
        code: 'ready',
        retryable: false,
        evidenceStatus: 'complete',
        safeNextAction: 'All required CI execution checks succeeded on the current PR head. Run status to verify reviews, threads, and full merge readiness before merging.',
        suggestedCommand: `reviewlatch status ${pr} --repo ${repo} --config <CONFIG> --json`,
        failingChecks: [],
        unresolvedThreadIds: [],
      };
    }
    return {
      code: 'ready',
      retryable: false,
      evidenceStatus: 'complete',
      safeNextAction: 'All required execution evidence is verified for the current clean HEAD commit.',
      suggestedCommand: 'git status --short',
      failingChecks: [],
      unresolvedThreadIds: [],
    };
  }

  const primary = pickPrimaryReason(decision.reasons);
  const specificFailed = [...new Set(
    decision.reasons
      .filter((r) => (
        r.code === 'commandMissing'
        || r.code === 'commandMismatch'
        || r.code === 'commandFailed'
        || r.code === 'checkMissing'
        || r.code === 'checkFailed'
      ) && r.detail)
      .map((r) => r.detail!),
  )].sort();

  if (context.mode === 'local') {
    const required = resolveRequiredCommands(policy);
    const allNames = required.map((c) => c.name).sort();
    const allCommands = joinCommands(required.map((c) => c.command));
    const targetedCommands = required
      .filter((c) => specificFailed.includes(c.name))
      .map((c) => c.command);
    const rerunTargeted = targetedCommands.length > 0 ? joinCommands(targetedCommands) : allCommands;
    const failingChecks = primary === 'dirtyTree' || primary === 'headMismatch' || primary === 'evidenceMissing'
      ? allNames
      : specificFailed;

    switch (primary) {
      case 'dirtyTree':
        return {
          code: 'dirtyTree',
          retryable: false,
          evidenceStatus: 'stale',
          safeNextAction: 'Commit or discard uncommitted changes so git status --porcelain is empty, then re-run the required verification commands on the clean HEAD and refresh the evidence file.',
          suggestedCommand: allCommands,
          failingChecks,
          unresolvedThreadIds: [],
        };
      case 'headMismatch':
        return {
          code: 'headMismatch',
          retryable: false,
          evidenceStatus: 'stale',
          safeNextAction: 'Execution evidence was recorded for a different commit. Re-run the required verification commands on the current clean HEAD and refresh the evidence file.',
          suggestedCommand: allCommands,
          failingChecks,
          unresolvedThreadIds: [],
        };
      case 'evidenceMissing':
        return {
          code: 'evidenceMissing',
          retryable: false,
          evidenceStatus: 'incomplete',
          safeNextAction: 'No execution evidence file was found. Run the required verification commands on the current clean HEAD and record the evidence file before retrying.',
          suggestedCommand: allCommands,
          failingChecks,
          unresolvedThreadIds: [],
        };
      case 'commandMissing':
        return {
          code: 'commandMissing',
          retryable: false,
          evidenceStatus: 'incomplete',
          safeNextAction: 'One or more required verification commands are missing from the execution evidence. Run the missing command(s) on the current clean HEAD and refresh the evidence file.',
          suggestedCommand: rerunTargeted,
          failingChecks,
          unresolvedThreadIds: [],
        };
      case 'commandMismatch':
        return {
          code: 'commandMismatch',
          retryable: false,
          evidenceStatus: 'incomplete',
          safeNextAction: 'Recorded command(s) do not match the trusted policy definition. Re-run the exact policy command(s) on the current clean HEAD and refresh the evidence file.',
          suggestedCommand: rerunTargeted,
          failingChecks,
          unresolvedThreadIds: [],
        };
      case 'commandFailed':
        return {
          code: 'commandFailed',
          retryable: false,
          evidenceStatus: 'complete',
          safeNextAction: 'One or more required verification commands failed (exitCode !== 0). Fix the failure, commit cleanly, and re-run the failing command(s) on the new HEAD.',
          suggestedCommand: rerunTargeted,
          failingChecks,
          unresolvedThreadIds: [],
        };
      default:
        return {
          code: 'error',
          retryable: false,
          evidenceStatus: 'unavailable',
          safeNextAction: 'Execution evidence is blocked without a specific reason code. Inspect the evidence file and policy before retrying.',
          suggestedCommand: allCommands,
          failingChecks,
          unresolvedThreadIds: [],
        };
    }
  }

  const repo = safeRepo(context.repository);
  const pr = safePrNumber(context.number);
  const recheckCmd = `reviewlatch evidence ${pr} --repo ${repo} --config <CONFIG> --json`;
  const mappedCommands = lookupCiCommands(specificFailed, policy);
  const exactMapped = mappedCommands.length > 0 ? joinCommands(mappedCommands) : null;

  switch (primary) {
    case 'headMismatch':
      return {
        code: 'headMismatch',
        retryable: true,
        evidenceStatus: 'stale',
        safeNextAction: 'PR head commit SHA is missing or unknown. Re-collect a fresh snapshot before verifying CI execution evidence.',
        suggestedCommand: recheckCmd,
        failingChecks: specificFailed,
        unresolvedThreadIds: [],
      };
    case 'checkMissing':
      return {
        code: 'checkMissing',
        retryable: true,
        evidenceStatus: 'incomplete',
        safeNextAction: exactMapped
          ? 'Required CI check runs are missing on the current PR head. Wait for CI to start or run the verification command(s) locally, then rerun ReviewLatch.'
          : 'Required CI check runs from the configured GitHub App are missing on the current PR head. Wait for CI or verify policy requiredChecks, then rerun ReviewLatch.',
        suggestedCommand: exactMapped ?? recheckCmd,
        failingChecks: specificFailed,
        unresolvedThreadIds: [],
      };
    case 'checkFailed':
      return {
        code: 'checkFailed',
        retryable: true,
        evidenceStatus: 'complete',
        safeNextAction: exactMapped
          ? 'Required CI check runs on the current PR head did not succeed. Reproduce locally with the verification command(s), fix failures, push, and rerun ReviewLatch.'
          : 'Required CI check runs on the current PR head did not succeed. Inspect failing or pending checks, fix or wait for completion, and rerun ReviewLatch.',
        suggestedCommand: exactMapped ?? `gh pr checks ${pr} --repo ${repo}`,
        failingChecks: specificFailed,
        unresolvedThreadIds: [],
      };
    default:
      return {
        code: 'error',
        retryable: false,
        evidenceStatus: 'unavailable',
        safeNextAction: 'CI execution evidence is blocked without a specific reason code. Inspect the PR snapshot and policy before retrying.',
        suggestedCommand: recheckCmd,
        failingChecks: specificFailed,
        unresolvedThreadIds: [],
      };
  }
}
