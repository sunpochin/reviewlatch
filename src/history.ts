/*
檔案用途：對已合併 PR 歷史快照執行純函式風險審計；所在層：不做 I/O 的核心。
主要關聯：model.ts、policy.ts、gate.ts、github.ts、cli.ts、index.ts。
*/
import {
  ASCII_LOGIN_RE,
  assertOwnKeys,
  denseArray,
  hasInvisibleChars,
  InputError,
  isReviewLatchCheckName,
  object,
  parseSnapshot,
  UNKNOWN_COMMIT_SHA,
  type Review,
  type Snapshot,
} from './model.ts';
import { parsePolicy, type Policy } from './policy.ts';
import {
  codexReviewedCommit,
  currentReviewers,
  isCleanBotReviewForKind,
  isInlineCountReviewKind,
  latestTrustedReviews,
  reviewTiePriority,
  reviewTimeInstant,
} from './gate.ts';

export const DEFAULT_HISTORY_LIMIT = 20;
export const MAX_HISTORY_LIMIT = 50;
export const REVIEWLATCH_VERSION = '0.3.0';
export const SARIF_SCHEMA_URI = 'https://json.schemastore.org/sarif-2.1.0.json';

export type HistoryFindingCode =
  | 'unreviewedHead'
  | 'staleReview'
  | 'changesRequested'
  | 'unresolvedThreads'
  | 'baseNotAllowed'
  | 'checkMissing'
  | 'checkFailed';

export type HistoryFinding = { code: HistoryFindingCode; detail?: string };

export type AuditedPullRequest = {
  number: number;
  head: string;
  baseBranch: string;
  author: string;
  clean: boolean;
  reviewers: string[];
  unresolvedThreads: number;
  unpinnedChecks: boolean;
  findings: HistoryFinding[];
};

export type HistorySummary = {
  totalMerged: number;
  cleanMerged: number;
  riskyMerged: number;
  unreviewedOrStale: number;
  changesRequested: number;
  unresolvedThreads: number;
  checkGaps: number;
  baseViolations: number;
  unpinnedCheckPrs: number;
};

export type HistoryAuditReport = {
  repository: string | null;
  mode: 'policy' | 'baseline';
  summary: HistorySummary;
  pullRequests: AuditedPullRequest[];
};

function validateMergedSnapshots(snapshotsInput: unknown): Snapshot[] {
  const raw = denseArray(snapshotsInput, 'snapshots');
  const snapshots = raw.map((item) => parseSnapshot(item));
  const seenNumbers = new Set<number>();
  let firstRepoLower: string | null = null;
  for (const s of snapshots) {
    // 歷史審計只應統計實際已合併的 PR；若混入 OPEN 或 CLOSED 會扭曲歷史交付風險比例。
    if (s.state !== 'MERGED') throw new InputError('historyState');
    if (seenNumbers.has(s.number)) throw new InputError('duplicatePr');
    seenNumbers.add(s.number);
    const repoLower = s.repository.toLowerCase();
    if (firstRepoLower === null) firstRepoLower = repoLower;
    else if (repoLower !== firstRepoLower) throw new InputError('repositoryMismatch');
  }
  return snapshots;
}

export function parseHistoryBundle(value: unknown): Snapshot[] {
  const v = object(value, 'historyBundle');
  assertOwnKeys(v, ['schemaVersion', 'snapshots'], 'historyBundle.keys');
  if (v.schemaVersion !== 1) throw new InputError('schemaVersion');
  return validateMergedSnapshots(v.snapshots);
}

function evaluateReviewCoverage(
  snapshot: Snapshot,
  policy: Policy | null,
): { reviewers: string[]; gapCode: 'staleReview' | 'unreviewedHead' | null } {
  const authorNorm = hasInvisibleChars(snapshot.author) ? null : snapshot.author.trim().toLowerCase();
  const baseChangeInstant = snapshot.lastBaseChange ? reviewTimeInstant(snapshot.lastBaseChange) : null;

  if (policy !== null) {
    const reviewers = currentReviewers(snapshot, policy);
    if (reviewers.length >= policy.review.minimum) {
      return { reviewers, gapCode: null };
    }
    const reviewerSet = new Set(reviewers);
    const latest = latestTrustedReviews(snapshot, policy);
    let hasStalePositive = false;
    for (const [login, entry] of latest.entries()) {
      if (reviewerSet.has(login)) continue;
      const r = entry.review;
      if (policy.review.kind === 'approval') {
        if (r.state === 'APPROVED') { hasStalePositive = true; break; }
      } else if (isInlineCountReviewKind(policy.review.kind)) {
        // 歷史上曾通過的 AI 機器人乾淨審查若因後續推新 commit 或 base retarget 而失效，應歸類為 staleReview 而非 unreviewedHead。
        if (isCleanBotReviewForKind(policy.review.kind, r)) {
          hasStalePositive = true;
          break;
        }
      } else if (policy.review.kind === 'structured') {
        // 結構化收據模式下，過去在舊 commit 通過的有效 APPROVED 或收據審查在後續推新 commit 後應歸類為 staleReview。
        if (r.state === 'APPROVED' && !entry.isInvalidSummary) { hasStalePositive = true; break; }
        if (r.state === 'COMMENTED' && !entry.isInvalidSummary && r.commit !== UNKNOWN_COMMIT_SHA && entry.verifiedCommit === r.commit) {
          hasStalePositive = true;
          break;
        }
      } else {
        const stated = codexReviewedCommit(r.body);
        if (['APPROVED', 'COMMENTED'].includes(r.state) && !entry.isInvalidCodex && r.commit !== UNKNOWN_COMMIT_SHA && Boolean(stated && r.commit.startsWith(stated))) {
          hasStalePositive = true;
          break;
        }
      }
    }
    return { reviewers, gapCode: hasStalePositive ? 'staleReview' : 'unreviewedHead' };
  }

  // 在無設定檔（baseline）模式下沒有可信 bot 名單，只採計 GitHub 正式審查狀態（APPROVED／CHANGES_REQUESTED／DISMISSED），
  // 不採計一般 COMMENTED 文字標記，避免公開 repo 任意留言者偽造審查通過。
  const latestFormal = new Map<string, { review: Review; instant: number; priority: number }>();
  for (const r of snapshot.reviews) {
    if (!ASCII_LOGIN_RE.test(r.login)) continue;
    const login = r.login.toLowerCase();
    if (authorNorm === null || login === authorNorm) continue;
    if (r.state !== 'APPROVED' && r.state !== 'CHANGES_REQUESTED' && r.state !== 'DISMISSED') continue;
    const instant = reviewTimeInstant(r.at);
    if (!Number.isFinite(instant)) continue;
    const priority = reviewTiePriority(r.state, false);
    const prev = latestFormal.get(login);
    if (!prev || instant > prev.instant || (instant === prev.instant && priority >= prev.priority)) {
      latestFormal.set(login, { review: r, instant, priority });
    }
  }

  const reviewers: string[] = [];
  let hasStaleApproval = false;
  for (const [login, entry] of latestFormal.entries()) {
    if (entry.review.state !== 'APPROVED') continue;
    const freshCommit = entry.review.commit === snapshot.head;
    const afterBase = baseChangeInstant === null || (Number.isFinite(baseChangeInstant) && entry.instant > baseChangeInstant);
    if (freshCommit && afterBase) reviewers.push(login);
    else hasStaleApproval = true;
  }
  reviewers.sort();
  if (reviewers.length >= 1) return { reviewers, gapCode: null };
  return { reviewers, gapCode: hasStaleApproval ? 'staleReview' : 'unreviewedHead' };
}

function hasOutstandingChangesRequested(snapshot: Snapshot): boolean {
  const latest = new Map<string, { state: string; instant: number; priority: number }>();
  for (const r of snapshot.reviews) {
    if (r.state !== 'APPROVED' && r.state !== 'DISMISSED' && r.state !== 'CHANGES_REQUESTED') continue;
    const instant = reviewTimeInstant(r.at);
    if (!Number.isFinite(instant)) continue;
    const key = ASCII_LOGIN_RE.test(r.login) ? r.login.toLowerCase() : r.login;
    const priority = reviewTiePriority(r.state, false);
    const prev = latest.get(key);
    if (!prev || instant > prev.instant || (instant === prev.instant && priority >= prev.priority)) {
      latest.set(key, { state: r.state, instant, priority });
    }
  }
  return [...latest.values()].some((entry) => entry.state === 'CHANGES_REQUESTED');
}

export function auditHistory(snapshotsInput: readonly Snapshot[], policyInput?: Policy | null): HistoryAuditReport {
  const snapshots = validateMergedSnapshots(snapshotsInput);
  const policy = policyInput === undefined || policyInput === null ? null : parsePolicy(policyInput);

  const pullRequests: AuditedPullRequest[] = [];
  let cleanMerged = 0;
  let riskyMerged = 0;
  let unreviewedOrStale = 0;
  let changesRequestedCount = 0;
  let unresolvedThreadsPrs = 0;
  let checkGaps = 0;
  let baseViolations = 0;
  let unpinnedCheckPrs = 0;

  for (const snapshot of snapshots) {
    const findings: HistoryFinding[] = [];
    const { reviewers, gapCode } = evaluateReviewCoverage(snapshot, policy);
    if (gapCode !== null) findings.push({ code: gapCode });
    if (hasOutstandingChangesRequested(snapshot)) findings.push({ code: 'changesRequested' });

    const unresolvedCount = snapshot.threads.filter((t) => !t.resolved).length;
    if (unresolvedCount > 0) findings.push({ code: 'unresolvedThreads', detail: String(unresolvedCount) });

    if (policy !== null && !policy.baseBranches.includes(snapshot.baseBranch)) {
      findings.push({ code: 'baseNotAllowed', detail: snapshot.baseBranch });
    }

    if (policy !== null) {
      for (const required of policy.requiredChecks) {
        const found = snapshot.checks.filter((c) => c.name === required.name && (required.appId === null || required.appId === c.appId));
        if (!found.length) findings.push({ code: 'checkMissing', detail: required.name });
        else if (found.some((c) => c.state !== 'SUCCESS')) findings.push({ code: 'checkFailed', detail: required.name });
      }
    } else {
      const ciChecks = snapshot.checks.filter((c) => !isReviewLatchCheckName(c.name));
      if (ciChecks.length === 0) {
        findings.push({ code: 'checkMissing' });
      } else {
        const failedNames = [...new Set(ciChecks.filter((c) => c.state !== 'SUCCESS').map((c) => c.name))].sort();
        for (const name of failedNames) findings.push({ code: 'checkFailed', detail: name });
      }
    }

    // unpinnedChecks 僅作來源透明度提示，不在 baseline 或 policy 單獨構成阻擋，避免把既有 classic status repo 全部判紅。
    const unpinnedChecks = snapshot.checks.some((c) => c.appId === null && !isReviewLatchCheckName(c.name));
    const clean = findings.length === 0;
    if (clean) cleanMerged++;
    else riskyMerged++;

    if (findings.some((f) => f.code === 'unreviewedHead' || f.code === 'staleReview')) unreviewedOrStale++;
    if (findings.some((f) => f.code === 'changesRequested')) changesRequestedCount++;
    if (unresolvedCount > 0) unresolvedThreadsPrs++;
    if (findings.some((f) => f.code === 'checkMissing' || f.code === 'checkFailed')) checkGaps++;
    if (findings.some((f) => f.code === 'baseNotAllowed')) baseViolations++;
    if (unpinnedChecks) unpinnedCheckPrs++;

    pullRequests.push({
      number: snapshot.number,
      head: snapshot.head,
      baseBranch: snapshot.baseBranch,
      author: snapshot.author,
      clean,
      reviewers,
      unresolvedThreads: unresolvedCount,
      unpinnedChecks,
      findings,
    });
  }

  return {
    repository: snapshots[0]?.repository ?? null,
    mode: policy ? 'policy' : 'baseline',
    summary: {
      totalMerged: pullRequests.length,
      cleanMerged,
      riskyMerged,
      unreviewedOrStale,
      changesRequested: changesRequestedCount,
      unresolvedThreads: unresolvedThreadsPrs,
      checkGaps,
      baseViolations,
      unpinnedCheckPrs,
    },
    pullRequests,
  };
}

export type SarifLevel = 'error' | 'warning' | 'note';

export type SarifRule = {
  id: string;
  name: string;
  shortDescription: { text: string };
  helpUri: string;
  defaultConfiguration: { level: SarifLevel };
};

export type SarifResult = {
  ruleId: string;
  level: SarifLevel;
  message: { text: string };
  locations: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
    };
    logicalLocations: Array<{
      name: string;
      fullyQualifiedName: string;
      kind: 'pullRequest';
    }>;
  }>;
  properties: Record<string, unknown>;
};

export type SarifLog = {
  $schema: string;
  version: '2.1.0';
  runs: Array<{
    tool: {
      driver: {
        name: 'reviewlatch';
        version: string;
        informationUri: string;
        rules: SarifRule[];
      };
    };
    invocations: Array<{ executionSuccessful: boolean }>;
    results: SarifResult[];
  }>;
};

type SarifRuleSpec = {
  id: string;
  name: string;
  shortDescription: string;
  level: SarifLevel;
};

const SARIF_HELP_URI = 'https://github.com/sunpochin/reviewlatch#readme';

const SARIF_RULE_SPECS: Record<HistoryFindingCode | 'unpinnedChecks', SarifRuleSpec> = {
  unreviewedHead: {
    id: 'RL001',
    name: 'UnreviewedMergedHead',
    shortDescription: 'Merged head commit lacked qualifying review coverage.',
    level: 'error',
  },
  staleReview: {
    id: 'RL002',
    name: 'StaleReviewCoverage',
    shortDescription: 'Commits were pushed or base changed after the last qualifying review.',
    level: 'error',
  },
  changesRequested: {
    id: 'RL003',
    name: 'OutstandingChangesRequested',
    shortDescription: 'Merged PR still had an active changes-requested review.',
    level: 'error',
  },
  unresolvedThreads: {
    id: 'RL004',
    name: 'UnresolvedReviewThreads',
    shortDescription: 'Merged PR still had unresolved review threads.',
    level: 'error',
  },
  baseNotAllowed: {
    id: 'RL005',
    name: 'DisallowedBaseBranch',
    shortDescription: 'Merged into a branch outside policy baseBranches.',
    level: 'error',
  },
  checkMissing: {
    id: 'RL006',
    name: 'MissingRequiredCheck',
    shortDescription: 'Required CI check or pinned app evidence was missing at merge.',
    level: 'error',
  },
  checkFailed: {
    id: 'RL007',
    name: 'NonSuccessCheckState',
    shortDescription: 'Required or baseline CI check did not finish in SUCCESS state.',
    level: 'error',
  },
  unpinnedChecks: {
    id: 'RL008',
    name: 'UnpinnedCheckProvenance',
    shortDescription: 'PR relied on classic commit statuses or checks without a pinned GitHub App ID.',
    level: 'note',
  },
};

function sanitizeSarifText(value: string): string {
  // 剝除終端機控制碼、雙向控制與零寬隱形字元，確保匯出的 SARIF 訊息無法注入偽造排版或控制序列。
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeSarifBraces(value: string): string {
  // 依 SARIF 2.1.0 §3.11.5 成對跳脫字面大括號，避免無 arguments 的 message.text 被誤判為佔位符；properties 仍保留未跳脫的已消毒原值。
  return value.replace(/[{}]/g, (ch) => ch + ch);
}

export function auditHistoryToSarif(report: HistoryAuditReport): SarifLog {
  const safeRepo = report.repository ? sanitizeSarifText(report.repository) : '';
  const rules: SarifRule[] = Object.values(SARIF_RULE_SPECS).map((spec) => ({
    id: spec.id,
    name: spec.name,
    shortDescription: { text: spec.shortDescription },
    helpUri: SARIF_HELP_URI,
    defaultConfiguration: { level: spec.level },
  }));

  const results: SarifResult[] = [];
  for (const pr of report.pullRequests) {
    const safeHead = sanitizeSarifText(pr.head).slice(0, 10);
    const safeBase = sanitizeSarifText(pr.baseBranch);
    // 一律輸出相對 PR 參照路徑，絕不暴露本機檔案系統路徑或機密資訊。
    const prUri = safeRepo ? `${safeRepo}/pull/${pr.number}` : `pull/${pr.number}`;
    const logicalName = `PR #${pr.number}`;
    const logicalFqn = safeRepo ? `${safeRepo}#${pr.number}` : `#${pr.number}`;
    const location = {
      physicalLocation: {
        artifactLocation: { uri: prUri },
      },
      logicalLocations: [
        {
          name: logicalName,
          fullyQualifiedName: logicalFqn,
          kind: 'pullRequest' as const,
        },
      ],
    };

    for (const finding of pr.findings) {
      const spec = SARIF_RULE_SPECS[finding.code];
      const safeDetail = finding.detail ? sanitizeSarifText(finding.detail) : undefined;
      const detailSuffix = safeDetail ? ` (${safeDetail})` : '';
      results.push({
        ruleId: spec.id,
        level: spec.level,
        message: {
          text: escapeSarifBraces(`${logicalName} (${safeHead} -> ${safeBase}): ${spec.shortDescription}${detailSuffix}`),
        },
        locations: [location],
        properties: {
          mode: report.mode,
          prNumber: pr.number,
          head: sanitizeSarifText(pr.head),
          baseBranch: safeBase,
          findingCode: finding.code,
          ...(safeDetail ? { detail: safeDetail } : {}),
        },
      });
    }

    if (pr.unpinnedChecks) {
      const spec = SARIF_RULE_SPECS.unpinnedChecks;
      results.push({
        ruleId: spec.id,
        level: spec.level,
        message: {
          text: escapeSarifBraces(`${logicalName} (${safeHead} -> ${safeBase}): ${spec.shortDescription}`),
        },
        locations: [location],
        properties: {
          mode: report.mode,
          prNumber: pr.number,
          head: sanitizeSarifText(pr.head),
          baseBranch: safeBase,
          unpinnedChecks: true,
        },
      });
    }
  }

  return {
    $schema: SARIF_SCHEMA_URI,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'reviewlatch',
            version: REVIEWLATCH_VERSION,
            informationUri: SARIF_HELP_URI,
            rules,
          },
        },
        invocations: [{ executionSuccessful: true }],
        results,
      },
    ],
  };
}
