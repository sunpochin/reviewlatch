/*
檔案用途：產生確定性、純唯讀的 JSON 修復建議；所在層：不做 I/O 的核心。
主要關聯：model.ts、gate.ts、cli.ts、index.ts、tests/unit/remediation.test.ts。
*/
import type { Decision, ReasonCode } from './gate.ts';
import { isPlainObject, repository, sha, UNKNOWN_COMMIT_SHA, type Snapshot } from './model.ts';

export type EvidenceStatus = 'complete' | 'incomplete' | 'stale' | 'unavailable';
export type ErrorRemediationCode = 'github' | 'changed' | 'repoMismatch' | 'invalid' | 'error';
export type RemediationCode = ReasonCode | 'ready' | ErrorRemediationCode;

export type Remediation = {
  code: RemediationCode;
  retryable: boolean;
  evidenceStatus: EvidenceStatus;
  safeNextAction: string;
  suggestedCommand: string;
  failingChecks: string[];
  unresolvedThreadIds: string[];
};

const REASON_PRIORITY: readonly ReasonCode[] = [
  'closed',
  'draft',
  'base',
  'threadsIncomplete',
  'changesRequested',
  'threads',
  'reviewMissing',
  'checkMissing',
  'checkFailed',
  'mergeable',
  'mergeState',
  'dependents',
  'release',
];

function safeRepo(value: string): string {
  try {
    return repository(value);
  } catch {
    return '<OWNER/REPO>';
  }
}

function safeHead(value: string): string {
  try {
    const parsed = sha(value, 'head');
    // 全零占位 SHA 代表遺失的 commit_id，不可寫入 --match-head-commit 建議指令。
    return parsed === UNKNOWN_COMMIT_SHA ? '<FULL_40_CHAR_SHA>' : parsed;
  } catch {
    return '<FULL_40_CHAR_SHA>';
  }
}

function safePrNumber(value: number): string {
  return Number.isSafeInteger(value) && value >= 1 ? String(value) : '<PR>';
}

function pickPrimaryReason(reasons: Decision['reasons']): ReasonCode | null {
  const present = new Set(reasons.map((r) => r.code));
  for (const code of REASON_PRIORITY) {
    if (present.has(code)) return code;
  }
  return null;
}

export function buildDecisionRemediation(
  snapshot: Snapshot,
  decision: Decision,
  options: { purpose?: 'merge' | 'review' | 'threads' } = {},
): Remediation {
  const repo = safeRepo(snapshot.repository);
  const pr = safePrNumber(snapshot.number);
  const head = safeHead(snapshot.head);
  // 僅允許未指定 purpose 時預設為 merge；非法或非自有的 purpose 值一律降級為 review，避免誤產合併指令。
  const ownOpts = isPlainObject(options) ? options : null;
  const rawPurpose = ownOpts && Object.hasOwn(ownOpts, 'purpose') ? ownOpts.purpose : undefined;
  const purpose = rawPurpose === undefined
    ? 'merge'
    : rawPurpose === 'merge' || rawPurpose === 'review' || rawPurpose === 'threads'
      ? rawPurpose
      : 'review';
  const cmdName = purpose === 'review' ? 'gate' : purpose === 'threads' ? 'threads' : 'status';
  // 不將未驗證的分支名稱或本機路徑寫入建議指令，避免命令注入或外洩私密路徑。
  const recheckCmd = `reviewlatch ${cmdName} ${pr} --repo ${repo} --config <CONFIG> --json`;
  const threadsCmd = `reviewlatch threads ${pr} --repo ${repo} --config <CONFIG> --json`;
  const reasons = isPlainObject(decision) && Object.hasOwn(decision, 'reasons') && Array.isArray(decision.reasons)
    ? decision.reasons
    : [];
  const failingChecks = [...new Set(
    reasons
      .filter((r) => (r.code === 'checkMissing' || r.code === 'checkFailed') && r.detail)
      .map((r) => r.detail!),
  )].sort();
  const unresolvedThreadIds = [...new Set(
    snapshot.threads.filter((t) => !t.resolved).map((t) => t.id),
  )].sort();

  // 必須同時為自有布林 true 且無任何阻擋原因才可視為 ready，防止 "false" 等 truthy 值或矛盾輸入誤發合併指令。
  const isReady = isPlainObject(decision) && Object.hasOwn(decision, 'ready') && decision.ready === true && reasons.length === 0;
  if (isReady) {
    if (purpose === 'threads') {
      // threads 僅確認沒有未解討論，不可宣稱審查新鮮度已通過。
      return {
        code: 'ready',
        retryable: false,
        evidenceStatus: 'complete',
        safeNextAction: 'No unresolved review threads remain. Run status to verify review freshness, CI, mergeability, and full merge readiness before merging.',
        suggestedCommand: `reviewlatch status ${pr} --repo ${repo} --config <CONFIG> --json`,
        failingChecks: [],
        unresolvedThreadIds: [],
      };
    }
    if (purpose === 'review') {
      // gate 僅驗證審查與討論，不等同完整合併條件，不可直接建議合併指令。
      return {
        code: 'ready',
        retryable: false,
        evidenceStatus: 'complete',
        safeNextAction: 'Review freshness and thread checks passed. Run status to verify CI, mergeability, and full merge readiness before merging.',
        suggestedCommand: `reviewlatch status ${pr} --repo ${repo} --config <CONFIG> --json`,
        failingChecks: [],
        unresolvedThreadIds: [],
      };
    }
    return {
      code: 'ready',
      retryable: false,
      evidenceStatus: 'complete',
      safeNextAction: 'All configured merge gates passed for the current head commit. Obtain explicit user authorization before merging via native gh.',
      suggestedCommand: `gh pr merge ${pr} --repo ${repo} --match-head-commit ${head}`,
      failingChecks: [],
      unresolvedThreadIds: [],
    };
  }

  const primary = pickPrimaryReason(reasons);
  if (!primary) {
    return {
      code: 'error',
      retryable: false,
      evidenceStatus: 'unavailable',
      safeNextAction: 'Decision is blocked without a specific reason code. Inspect the PR snapshot and policy before retrying.',
      suggestedCommand: recheckCmd,
      failingChecks,
      unresolvedThreadIds,
    };
  }

  switch (primary) {
    case 'closed':
      return { code: primary, retryable: false, evidenceStatus: 'complete', safeNextAction: 'The PR is not open. Stop delivery checks or reopen the pull request before re-evaluating.', suggestedCommand: `gh pr view ${pr} --repo ${repo}`, failingChecks, unresolvedThreadIds };
    case 'draft':
      return { code: primary, retryable: false, evidenceStatus: 'complete', safeNextAction: 'The PR is still a draft. Finish changes and mark it ready for review, then rerun ReviewLatch.', suggestedCommand: `gh pr ready ${pr} --repo ${repo}`, failingChecks, unresolvedThreadIds };
    case 'base':
      return { code: primary, retryable: false, evidenceStatus: 'complete', safeNextAction: 'The PR base branch is not in policy baseBranches. Retarget to an allowed base branch or update the trusted policy, then rerun ReviewLatch.', suggestedCommand: recheckCmd, failingChecks, unresolvedThreadIds };
    case 'threadsIncomplete':
      return { code: primary, retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'Review thread evidence is incomplete. Rerun ReviewLatch to collect a complete snapshot before proceeding.', suggestedCommand: recheckCmd, failingChecks, unresolvedThreadIds };
    case 'changesRequested':
      return { code: primary, retryable: false, evidenceStatus: 'complete', safeNextAction: 'Address requested changes, push fixes, obtain a fresh formal review covering the new head, and rerun ReviewLatch.', suggestedCommand: threadsCmd, failingChecks, unresolvedThreadIds };
    case 'threads':
      return { code: primary, retryable: false, evidenceStatus: 'complete', safeNextAction: 'Inspect and resolve each unresolved review thread after verifying the fix, then rerun ReviewLatch.', suggestedCommand: threadsCmd, failingChecks, unresolvedThreadIds };
    case 'reviewMissing':
      return { code: primary, retryable: false, evidenceStatus: 'stale', safeNextAction: 'Obtain enough formal GitHub approvals from trusted non-author reviewers covering the exact current head after the last base retarget, then rerun ReviewLatch.', suggestedCommand: recheckCmd, failingChecks, unresolvedThreadIds };
    case 'checkMissing':
      return { code: primary, retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'Wait for missing required checks from the configured GitHub App or verify policy requiredChecks, then rerun ReviewLatch.', suggestedCommand: recheckCmd, failingChecks, unresolvedThreadIds };
    case 'checkFailed':
      return { code: primary, retryable: true, evidenceStatus: 'complete', safeNextAction: 'Inspect pending or failing required checks, wait for completion or fix failures, then rerun ReviewLatch.', suggestedCommand: `gh pr checks ${pr} --repo ${repo}`, failingChecks, unresolvedThreadIds };
    case 'mergeable':
      return { code: primary, retryable: true, evidenceStatus: 'complete', safeNextAction: 'Wait for GitHub to confirm conflict-free mergeability or resolve merge conflicts, then rerun ReviewLatch.', suggestedCommand: recheckCmd, failingChecks, unresolvedThreadIds };
    case 'mergeState':
      return { code: primary, retryable: true, evidenceStatus: 'complete', safeNextAction: 'Wait for GitHub merge readiness to become CLEAN, then rerun ReviewLatch.', suggestedCommand: recheckCmd, failingChecks, unresolvedThreadIds };
    case 'dependents':
      return { code: primary, retryable: false, evidenceStatus: 'complete', safeNextAction: 'Open dependent PRs target this branch. Retarget or coordinate the stack before merging, then rerun ReviewLatch.', suggestedCommand: recheckCmd, failingChecks, unresolvedThreadIds };
    case 'release':
      // --release 僅適用於 status/check，gate 與 threads 會以 exit 2 拒絕該旗標。
      return { code: primary, retryable: false, evidenceStatus: 'complete', safeNextAction: 'This base branch requires explicit release authorization. Only after obtaining authorization, rerun with --release.', suggestedCommand: `reviewlatch status ${pr} --repo ${repo} --config <CONFIG> --release --json`, failingChecks, unresolvedThreadIds };
    default: {
      const exhaustive: never = primary;
      return exhaustive;
    }
  }
}

export function buildErrorRemediation(code: ErrorRemediationCode, detail?: string): Remediation {
  const base = { failingChecks: [] as string[], unresolvedThreadIds: [] as string[] };
  switch (code) {
    case 'github':
      return { code, retryable: true, evidenceStatus: 'unavailable', safeNextAction: 'Check gh authentication, network connectivity, and repository read permissions, then rerun ReviewLatch.', suggestedCommand: 'gh auth status', ...base };
    case 'changed':
      return { code, retryable: true, evidenceStatus: 'stale', safeNextAction: 'The PR head, base, or retarget history changed during verification. Inspect the updated PR and rerun ReviewLatch.', suggestedCommand: 'reviewlatch status <PR> --repo <OWNER/REPO> --config <CONFIG> --json', ...base };
    case 'repoMismatch': {
      const canonical = detail ? safeRepo(detail) : '<OWNER/REPO>';
      return {
        code,
        retryable: false,
        evidenceStatus: 'unavailable',
        safeNextAction: canonical === '<OWNER/REPO>'
          ? 'Update --repo to match the canonical repository nameWithOwner returned by GitHub, then rerun ReviewLatch.'
          : `Update --repo to the canonical repository ${canonical} returned by GitHub, then rerun ReviewLatch.`,
        suggestedCommand: `reviewlatch status <PR> --repo ${canonical} --config <CONFIG> --json`,
        ...base,
      };
    }
    case 'invalid':
      return { code, retryable: false, evidenceStatus: 'unavailable', safeNextAction: 'Fix the invalid CLI flags, policy file, or snapshot input using the documented contract.', suggestedCommand: 'reviewlatch --help', ...base };
    case 'error':
      return { code, retryable: false, evidenceStatus: 'unavailable', safeNextAction: 'Inspect the error output and verify local runtime, file paths, and inputs before retrying.', suggestedCommand: 'reviewlatch --help', ...base };
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}
