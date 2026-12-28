#!/usr/bin/env node
/*
檔案用途：將本機唯讀審計快取聚合為完全匿名之統計 JSON、異常案例分析與離線互動圖表 HTML；所在層：實證審計分析腳本。
主要關聯：scripts/empirical-audit-runner.mjs、docs/data/empirical-150-summary.json、docs/empirical-150-chart.html。
*/
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CACHE_DIR = resolve(ROOT_DIR, '.audit-cache/empirical-150');
const DEFAULT_JSON_OUT = resolve(ROOT_DIR, 'docs/data/empirical-150-summary.json');
const DEFAULT_HTML_OUT = resolve(ROOT_DIR, 'docs/empirical-150-chart.html');

const FORBIDDEN_EXPORT_KEYS = new Set([
  'repo',
  'repository',
  'author',
  'reviewers',
  'head',
  'pullRequests',
  'stderrSummary',
  'prNumber',
]);

// 以粗粒度關鍵字將非 SUCCESS check 名稱分桶，避免在公開報告或圖表中洩漏特定 repo 的內部 job 名稱。
export function bucketCheckName(name) {
  const s = String(name ?? '').toLowerCase();
  if (/codecov|coveralls|coverage/.test(s)) return 'coverage';
  if (/label|triage|stale|welcome|greet|auto-?label|size|cla|dco|license-bot|mergify|dependabot/.test(s)) return 'label_triage_stale_bot';
  if (/docs?|storybook|preview|deploy|netlify|vercel|pages|website|release-notes|changelog/.test(s)) return 'docs_preview_deploy';
  if (/lint|format|prettier|eslint|ruff|flake8|mypy|pyright|typecheck|type-check|tsc|clippy|vet|bandit|codeql|security|audit|snyk|trivy|semgrep|sonar|spell|style/.test(s)) return 'lint_format_type_security';
  if (/test|ci|build|check|matrix|ubuntu|macos|windows|node|python|rust|go|java|ruby|php|e2e|integration|unit|spec|compile|bench|smoke|verify|pkg|package/.test(s)) return 'ci_test_build_matrix';
  return 'other';
}

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const idx = (p / 100) * (sortedValues.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedValues[lo];
  const weight = idx - lo;
  return Number((sortedValues[lo] * (1 - weight) + sortedValues[hi] * weight).toFixed(2));
}

export function summarizeDistribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) {
    return { min: 0, p10: 0, p25: 0, median: 0, p75: 0, p90: 0, p95: 0, max: 0, mean: 0 };
  }
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    min: sorted[0],
    p10: percentile(sorted, 10),
    p25: percentile(sorted, 25),
    median: percentile(sorted, 50),
    p75: percentile(sorted, 75),
    p90: percentile(sorted, 90),
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1],
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

function pct(part, total) {
  if (!total) return 0;
  return Number(((part / total) * 100).toFixed(1));
}

function loadCheckpoints(cacheDir) {
  const reposDir = resolve(cacheDir, 'repos');
  if (!existsSync(reposDir)) throw new Error(`Checkpoint directory not found: ${reposDir}`);
  const files = readdirSync(reposDir).filter((f) => f.endsWith('.json')).sort();
  const records = files.map((f) => JSON.parse(readFileSync(resolve(reposDir, f), 'utf8')));
  // 依 anonId 排序，確保即使重跑或檔名雜湊順序不同也能產出完全穩定的輸出。
  records.sort((a, b) => String(a.anonId).localeCompare(String(b.anonId)));
  return records;
}

export function analyzeCheckpoints(records, options = {}) {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const targetRepos = options.targetRepos ?? records.length;
  const wallClockSec = options.wallClockSec ?? null;
  const okRecords = records.filter((r) => r.status === 'ok' && r.report && Array.isArray(r.report.pullRequests));
  const errRecords = records.filter((r) => r.status !== 'ok');

  const sensitiveRepos = [];
  const sensitiveShas = [];
  for (const rec of records) {
    if (typeof rec.repo === 'string' && rec.repo.includes('/')) sensitiveRepos.push(rec.repo);
    if (rec.report && Array.isArray(rec.report.pullRequests)) {
      for (const pr of rec.report.pullRequests) {
        if (typeof pr.head === 'string' && /^[0-9a-f]{40}$/i.test(pr.head)) {
          sensitiveShas.push(pr.head.toLowerCase());
        }
      }
    }
  }

  let totalMergedPrs = 0;
  let cleanMerged = 0;
  let flaggedMerged = 0;
  let cleanExcludingChecks = 0;
  let flaggedExcludingChecks = 0;
  let unreviewedHead = 0;
  let staleReview = 0;
  let changesRequested = 0;
  let unresolvedThreadsPrs = 0;
  let unresolvedThreadsTotal = 0;
  let maxUnresolvedThreadsInPr = 0;
  let approvedWithUnresolvedThreads = 0;
  let checkMissingPrs = 0;
  let checkFailedPrs = 0;
  let checkGapsPrs = 0;
  let checkFailedInstances = 0;
  let maxCheckFailedInPr = 0;
  let unpinnedCheckPrs = 0;

  let checkOnlyFlagged = 0;
  let reviewOnlyFlagged = 0;
  let threadsOnlyFlagged = 0;
  let changesOnlyFlagged = 0;
  let multiCategoryFlagged = 0;

  const checkBuckets = {
    ci_test_build_matrix: 0,
    docs_preview_deploy: 0,
    lint_format_type_security: 0,
    label_triage_stale_bot: 0,
    coverage: 0,
    other: 0,
  };

  const repoRows = [];
  const cohortMap = new Map();
  const durationsSec = [];

  const anomalyCases = [];
  const prLevelThreadStorms = [];
  const prLevelChangesReq = [];
  const prLevelMultiRisk = [];

  const reposAffected = {
    cleanAtLeastOne: 0,
    cleanZero: 0,
    flagged: 0,
    unreviewedOrStale: 0,
    staleReview: 0,
    changesRequested: 0,
    unresolvedThreads: 0,
    checkGaps: 0,
    checkGapsAll: 0,
    checkMissing: 0,
    unpinnedChecks: 0,
    unpinnedChecksAll: 0,
  };

  for (let i = 0; i < okRecords.length; i++) {
    const rec = okRecords[i];
    const repoId = /^repo-\d{3,4}$/.test(String(rec.anonId))
      ? rec.anonId
      : `repo-${String(i + 1).padStart(3, '0')}`;
    const cohort = String(rec.cohort ?? 'other').toLowerCase();
    const prs = rec.report.pullRequests;
    const durationSec = Number(((rec.durationMs ?? 0) / 1000).toFixed(2));
    durationsSec.push(durationSec);

    if (!cohortMap.has(cohort)) {
      cohortMap.set(cohort, {
        cohort,
        repos: 0,
        totalMerged: 0,
        cleanMerged: 0,
        cleanExcludingChecks: 0,
        unreviewedHead: 0,
        staleReview: 0,
        changesRequested: 0,
        unresolvedThreadsPrs: 0,
        unresolvedThreadsTotal: 0,
        approvedWithUnresolvedThreads: 0,
        checkMissingPrs: 0,
        checkFailedPrs: 0,
        checkGapsPrs: 0,
        checkOnlyFlagged: 0,
        unpinnedCheckPrs: 0,
      });
    }
    const cStat = cohortMap.get(cohort);
    cStat.repos++;

    let rClean = 0;
    let rCleanExcl = 0;
    let rUnrev = 0;
    let rStale = 0;
    let rChanges = 0;
    let rThreadsPrs = 0;
    let rThreadsTotal = 0;
    let rApprovedThreads = 0;
    let rCheckMissing = 0;
    let rCheckFailed = 0;
    let rCheckGaps = 0;
    let rCheckOnly = 0;
    let rReviewOnly = 0;
    let rThreadsOnly = 0;
    let rChangesOnly = 0;
    let rMultiCategory = 0;
    let rUnpinned = 0;

    for (let j = 0; j < prs.length; j++) {
      const pr = prs[j];
      const findings = Array.isArray(pr.findings) ? pr.findings : [];
      const hasUnrev = findings.some((f) => f.code === 'unreviewedHead');
      const hasStale = findings.some((f) => f.code === 'staleReview');
      const hasReviewGap = hasUnrev || hasStale;
      const hasChanges = findings.some((f) => f.code === 'changesRequested');
      const threadCount = Number.isFinite(pr.unresolvedThreads) ? pr.unresolvedThreads : 0;
      const hasThreads = threadCount > 0;
      const hasCheckMiss = findings.some((f) => f.code === 'checkMissing');
      const failedFindings = findings.filter((f) => f.code === 'checkFailed');
      const hasCheckFail = failedFindings.length > 0;
      const hasCheckGap = hasCheckMiss || hasCheckFail;
      const hasHumanGap = hasReviewGap || hasChanges || hasThreads;
      const isClean = Boolean(pr.clean);

      totalMergedPrs++;
      cStat.totalMerged++;

      if (isClean) {
        cleanMerged++;
        rClean++;
        cStat.cleanMerged++;
      } else {
        flaggedMerged++;
      }

      if (!hasHumanGap) {
        cleanExcludingChecks++;
        rCleanExcl++;
        cStat.cleanExcludingChecks++;
      } else {
        flaggedExcludingChecks++;
      }

      if (hasUnrev) { unreviewedHead++; rUnrev++; cStat.unreviewedHead++; }
      if (hasStale) { staleReview++; rStale++; cStat.staleReview++; }
      if (hasChanges) { changesRequested++; rChanges++; cStat.changesRequested++; }
      if (hasThreads) {
        unresolvedThreadsPrs++;
        rThreadsPrs++;
        cStat.unresolvedThreadsPrs++;
        unresolvedThreadsTotal += threadCount;
        rThreadsTotal += threadCount;
        cStat.unresolvedThreadsTotal += threadCount;
        if (threadCount > maxUnresolvedThreadsInPr) maxUnresolvedThreadsInPr = threadCount;
        if (!hasReviewGap) {
          approvedWithUnresolvedThreads++;
          rApprovedThreads++;
          cStat.approvedWithUnresolvedThreads++;
        }
      }

      if (hasCheckMiss) { checkMissingPrs++; rCheckMissing++; cStat.checkMissingPrs++; }
      if (hasCheckFail) {
        checkFailedPrs++;
        rCheckFailed++;
        cStat.checkFailedPrs++;
        checkFailedInstances += failedFindings.length;
        if (failedFindings.length > maxCheckFailedInPr) maxCheckFailedInPr = failedFindings.length;
        for (const f of failedFindings) {
          const bucket = bucketCheckName(f.detail);
          checkBuckets[bucket]++;
        }
      }
      if (hasCheckGap) { checkGapsPrs++; rCheckGaps++; cStat.checkGapsPrs++; }
      if (pr.unpinnedChecks) { unpinnedCheckPrs++; rUnpinned++; cStat.unpinnedCheckPrs++; }

      const catCount = [hasCheckGap, hasReviewGap, hasChanges, hasThreads].filter(Boolean).length;
      if (catCount === 1) {
        if (hasCheckGap) { checkOnlyFlagged++; rCheckOnly++; cStat.checkOnlyFlagged++; }
        else if (hasReviewGap) { reviewOnlyFlagged++; rReviewOnly++; }
        else if (hasThreads) { threadsOnlyFlagged++; rThreadsOnly++; }
        else if (hasChanges) { changesOnlyFlagged++; rChangesOnly++; }
      } else if (catCount >= 2) {
        multiCategoryFlagged++;
        rMultiCategory++;
      }

      const anonPrId = `${repoId}#pr-${String(j + 1).padStart(2, '0')}`;
      if (threadCount >= 5) {
        prLevelThreadStorms.push({
          category: 'unresolved_thread_storm',
          repoId,
          anonPrId,
          cohort,
          unresolvedThreads: threadCount,
          freshApprovalOnHead: !hasReviewGap,
          hasCheckGap,
          hasChangesRequested: hasChanges,
        });
      }
      if (hasChanges) {
        prLevelChangesReq.push({
          category: 'changes_requested_merged',
          repoId,
          anonPrId,
          cohort,
          unresolvedThreads: threadCount,
          reviewGap: hasStale ? 'staleReview' : (hasUnrev ? 'unreviewedHead' : 'none'),
          hasCheckGap,
        });
      }
      if (catCount >= 3) {
        prLevelMultiRisk.push({
          category: 'high_risk_multi_category',
          repoId,
          anonPrId,
          cohort,
          categories: [
            hasCheckGap ? 'checkGap' : null,
            hasStale ? 'staleReview' : (hasUnrev ? 'unreviewedHead' : null),
            hasChanges ? 'changesRequested' : null,
            hasThreads ? `unresolvedThreads(${threadCount})` : null,
          ].filter(Boolean),
          categoryCount: catCount,
          unresolvedThreads: threadCount,
          nonSuccessChecks: failedFindings.length,
        });
      }
    }

    if (rClean > 0) reposAffected.cleanAtLeastOne++;
    else reposAffected.cleanZero++;
    if (rClean < prs.length) reposAffected.flagged++;
    if (rUnrev + rStale > 0) reposAffected.unreviewedOrStale++;
    if (rStale > 0) reposAffected.staleReview++;
    if (rChanges > 0) reposAffected.changesRequested++;
    if (rThreadsPrs > 0) reposAffected.unresolvedThreads++;
    if (rCheckGaps > 0) reposAffected.checkGaps++;
    if (prs.length > 0 && rCheckGaps === prs.length) reposAffected.checkGapsAll++;
    if (rCheckMissing > 0) reposAffected.checkMissing++;
    if (rUnpinned > 0) reposAffected.unpinnedChecks++;
    if (prs.length > 0 && rUnpinned === prs.length) reposAffected.unpinnedChecksAll++;

    repoRows.push({
      repoId,
      cohort,
      totalMerged: prs.length,
      cleanMerged: rClean,
      cleanExcludingChecks: rCleanExcl,
      unreviewedHead: rUnrev,
      staleReview: rStale,
      unreviewedOrStale: rUnrev + rStale,
      changesRequested: rChanges,
      unresolvedThreadsPrs: rThreadsPrs,
      unresolvedThreadsTotal: rThreadsTotal,
      approvedWithUnresolvedThreads: rApprovedThreads,
      checkMissingPrs: rCheckMissing,
      checkFailedPrs: rCheckFailed,
      checkGapsPrs: rCheckGaps,
      checkOnlyFlagged: rCheckOnly,
      reviewOnlyFlagged: rReviewOnly,
      threadsOnlyFlagged: rThreadsOnly,
      changesOnlyFlagged: rChangesOnly,
      multiCategoryFlagged: rMultiCategory,
      unpinnedCheckPrs: rUnpinned,
      durationSec,
    });
  }

  // 匿名異常案例彙整：保留各類最極端與具代表性案例（含 API 邊界錯誤與零違規標竿倉庫）。
  const topThreadStorms = [...prLevelThreadStorms]
    .sort((a, b) => b.unresolvedThreads - a.unresolvedThreads || a.anonPrId.localeCompare(b.anonPrId))
    .slice(0, 12);
  for (const item of topThreadStorms) {
    anomalyCases.push({
      category: item.category,
      severity: item.unresolvedThreads >= 10 ? 'critical' : 'high',
      repoId: item.repoId,
      cohort: item.cohort,
      metricValue: item.unresolvedThreads,
      metricLabel: 'unresolved_threads',
      summary: `${item.anonPrId} merged with ${item.unresolvedThreads} unresolved review threads (${item.freshApprovalOnHead ? 'with fresh approval on head' : 'without fresh approval on head'}).`,
      signals: {
        freshApprovalOnHead: item.freshApprovalOnHead,
        hasCheckGap: item.hasCheckGap,
        hasChangesRequested: item.hasChangesRequested,
      },
    });
  }

  for (const item of prLevelChangesReq.slice(0, 20)) {
    anomalyCases.push({
      category: item.category,
      severity: 'critical',
      repoId: item.repoId,
      cohort: item.cohort,
      metricValue: 1,
      metricLabel: 'changes_requested',
      summary: `${item.anonPrId} merged with an outstanding CHANGES_REQUESTED review (reviewGap=${item.reviewGap}, unresolvedThreads=${item.unresolvedThreads}).`,
      signals: {
        reviewGap: item.reviewGap,
        unresolvedThreads: item.unresolvedThreads,
        hasCheckGap: item.hasCheckGap,
      },
    });
  }

  const topMultiRisk = [...prLevelMultiRisk]
    .sort((a, b) => b.categoryCount - a.categoryCount || b.unresolvedThreads - a.unresolvedThreads || b.nonSuccessChecks - a.nonSuccessChecks)
    .slice(0, 10);
  for (const item of topMultiRisk) {
    anomalyCases.push({
      category: item.category,
      severity: item.categoryCount >= 4 ? 'critical' : 'high',
      repoId: item.repoId,
      cohort: item.cohort,
      metricValue: item.categoryCount,
      metricLabel: 'risk_categories',
      summary: `${item.anonPrId} triggered ${item.categoryCount} simultaneous categories: ${item.categories.join(', ')}.`,
      signals: {
        categories: item.categories,
        unresolvedThreads: item.unresolvedThreads,
        nonSuccessChecks: item.nonSuccessChecks,
      },
    });
  }

  const staleBursts = [...repoRows]
    .filter((r) => r.staleReview >= 4)
    .sort((a, b) => b.staleReview - a.staleReview || a.repoId.localeCompare(b.repoId))
    .slice(0, 10);
  for (const r of staleBursts) {
    anomalyCases.push({
      category: 'stale_review_burst',
      severity: r.staleReview >= 8 ? 'high' : 'medium',
      repoId: r.repoId,
      cohort: r.cohort,
      metricValue: r.staleReview,
      metricLabel: 'stale_review_prs',
      summary: `${r.repoId} recorded ${r.staleReview}/${r.totalMerged} PRs (${pct(r.staleReview, r.totalMerged)}%) with stale approvals after subsequent commits or base changes.`,
      signals: {
        totalMerged: r.totalMerged,
        unreviewedHead: r.unreviewedHead,
        unresolvedThreadsPrs: r.unresolvedThreadsPrs,
      },
    });
  }

  const approvedThreadHotspots = [...repoRows]
    .filter((r) => r.approvedWithUnresolvedThreads >= 4)
    .sort((a, b) => b.approvedWithUnresolvedThreads - a.approvedWithUnresolvedThreads || a.repoId.localeCompare(b.repoId))
    .slice(0, 10);
  for (const r of approvedThreadHotspots) {
    anomalyCases.push({
      category: 'approved_with_unresolved_threads',
      severity: r.approvedWithUnresolvedThreads >= 8 ? 'high' : 'medium',
      repoId: r.repoId,
      cohort: r.cohort,
      metricValue: r.approvedWithUnresolvedThreads,
      metricLabel: 'approved_unresolved_prs',
      summary: `${r.repoId} merged ${r.approvedWithUnresolvedThreads}/${r.totalMerged} PRs with both a fresh APPROVED review on head and unresolved threads.`,
      signals: {
        unresolvedThreadsTotal: r.unresolvedThreadsTotal,
        cleanExcludingChecks: r.cleanExcludingChecks,
      },
    });
  }

  const zeroCiRepos = [...repoRows]
    .filter((r) => r.checkMissingPrs >= 5)
    .sort((a, b) => b.checkMissingPrs - a.checkMissingPrs || a.repoId.localeCompare(b.repoId))
    .slice(0, 10);
  for (const r of zeroCiRepos) {
    anomalyCases.push({
      category: 'zero_ci_check_missing',
      severity: r.checkMissingPrs === r.totalMerged ? 'high' : 'medium',
      repoId: r.repoId,
      cohort: r.cohort,
      metricValue: r.checkMissingPrs,
      metricLabel: 'check_missing_prs',
      summary: `${r.repoId} had zero non-ReviewLatch CI checks reported at merge time on ${r.checkMissingPrs}/${r.totalMerged} PRs.`,
      signals: {
        unreviewedOrStale: r.unreviewedOrStale,
        cleanExcludingChecks: r.cleanExcludingChecks,
      },
    });
  }

  const unpinnedAllRepos = [...repoRows]
    .filter((r) => r.totalMerged > 0 && r.unpinnedCheckPrs === r.totalMerged)
    .sort((a, b) => a.repoId.localeCompare(b.repoId))
    .slice(0, 10);
  for (const r of unpinnedAllRepos) {
    anomalyCases.push({
      category: 'unpinned_status_heavy',
      severity: 'info',
      repoId: r.repoId,
      cohort: r.cohort,
      metricValue: r.unpinnedCheckPrs,
      metricLabel: 'unpinned_check_prs',
      summary: `${r.repoId} used classic unpinned commit statuses (appId === null) on ${r.unpinnedCheckPrs}/${r.totalMerged} merged PRs (telemetry only).`,
      signals: {
        cleanMerged: r.cleanMerged,
        checkGapsPrs: r.checkGapsPrs,
      },
    });
  }

  const cleanExemplars = [...repoRows]
    .filter((r) => r.cleanMerged >= 12)
    .sort((a, b) => b.cleanMerged - a.cleanMerged || a.repoId.localeCompare(b.repoId))
    .slice(0, 8);
  for (const r of cleanExemplars) {
    anomalyCases.push({
      category: 'clean_exemplar',
      severity: 'positive',
      repoId: r.repoId,
      cohort: r.cohort,
      metricValue: r.cleanMerged,
      metricLabel: 'clean_merged_prs',
      summary: `${r.repoId} achieved ${r.cleanMerged}/${r.totalMerged} clean baseline PRs (${pct(r.cleanMerged, r.totalMerged)}%) with zero unconfigured findings.`,
      signals: {
        cleanExcludingChecks: r.cleanExcludingChecks,
        unpinnedCheckPrs: r.unpinnedCheckPrs,
      },
    });
  }

  const errorBreakdown = {};
  for (const err of errRecords) {
    const kind = String(err.errorKind ?? 'unknown_error');
    errorBreakdown[kind] = (errorBreakdown[kind] ?? 0) + 1;
    anomalyCases.push({
      category: 'api_edge_case',
      severity: 'info',
      repoId: String(err.anonId ?? 'repo-err'),
      cohort: String(err.cohort ?? 'other'),
      metricValue: Number(err.exitCode ?? 2),
      metricLabel: 'exit_code',
      summary: `${err.anonId ?? 'repo-err'} (${err.cohort ?? 'other'}) failed closed with errorKind=${kind} (exitCode=${err.exitCode ?? 2}).`,
      signals: { errorKind: kind },
    });
  }

  const cohorts = [...cohortMap.values()]
    .sort((a, b) => a.cohort.localeCompare(b.cohort))
    .map((c) => ({
      ...c,
      cleanShare: pct(c.cleanMerged, c.totalMerged),
      cleanExcludingChecksShare: pct(c.cleanExcludingChecks, c.totalMerged),
      unreviewedHeadShare: pct(c.unreviewedHead, c.totalMerged),
      staleReviewShare: pct(c.staleReview, c.totalMerged),
      unresolvedThreadsShare: pct(c.unresolvedThreadsPrs, c.totalMerged),
      checkGapsShare: pct(c.checkGapsPrs, c.totalMerged),
      unpinnedCheckShare: pct(c.unpinnedCheckPrs, c.totalMerged),
    }));

  const summary = {
    schemaVersion: 1,
    generatedAt,
    studyScope: {
      targetRepos,
      completedRepos: okRecords.length,
      failedRepos: errRecords.length,
      totalMergedPrs,
      prsPerRepo: okRecords[0]?.limit ?? 20,
      mode: 'baseline',
      anonymized: true,
      readOnly: true,
    },
    aggregate: {
      cleanMerged,
      cleanShare: pct(cleanMerged, totalMergedPrs),
      flaggedMerged,
      flaggedShare: pct(flaggedMerged, totalMergedPrs),
      cleanExcludingChecks,
      cleanExcludingChecksShare: pct(cleanExcludingChecks, totalMergedPrs),
      flaggedExcludingChecks,
      flaggedExcludingChecksShare: pct(flaggedExcludingChecks, totalMergedPrs),
      unreviewedOrStale: unreviewedHead + staleReview,
      unreviewedOrStaleShare: pct(unreviewedHead + staleReview, totalMergedPrs),
      unreviewedHead,
      unreviewedHeadShare: pct(unreviewedHead, totalMergedPrs),
      staleReview,
      staleReviewShare: pct(staleReview, totalMergedPrs),
      changesRequested,
      changesRequestedShare: pct(changesRequested, totalMergedPrs),
      unresolvedThreadsPrs,
      unresolvedThreadsShare: pct(unresolvedThreadsPrs, totalMergedPrs),
      unresolvedThreadsTotal,
      maxUnresolvedThreadsInPr,
      approvedWithUnresolvedThreads,
      approvedWithUnresolvedShareOfThreads: pct(approvedWithUnresolvedThreads, unresolvedThreadsPrs),
      checkMissingPrs,
      checkMissingShare: pct(checkMissingPrs, totalMergedPrs),
      checkFailedPrs,
      checkFailedShare: pct(checkFailedPrs, totalMergedPrs),
      checkGapsPrs,
      checkGapsShare: pct(checkGapsPrs, totalMergedPrs),
      checkFailedInstances,
      maxCheckFailedInPr,
      unpinnedCheckPrs,
      unpinnedCheckShare: pct(unpinnedCheckPrs, totalMergedPrs),
      overlap: {
        clean: cleanMerged,
        checkOnlyFlagged,
        reviewOnlyFlagged,
        threadsOnlyFlagged,
        changesOnlyFlagged,
        multiCategoryFlagged,
      },
      reposAffected,
      errorBreakdown,
    },
    distributions: {
      cleanMerged: summarizeDistribution(repoRows.map((r) => r.cleanMerged)),
      cleanExcludingChecks: summarizeDistribution(repoRows.map((r) => r.cleanExcludingChecks)),
      unreviewedOrStale: summarizeDistribution(repoRows.map((r) => r.unreviewedOrStale)),
      staleReview: summarizeDistribution(repoRows.map((r) => r.staleReview)),
      unresolvedThreadsPrs: summarizeDistribution(repoRows.map((r) => r.unresolvedThreadsPrs)),
      checkGapsPrs: summarizeDistribution(repoRows.map((r) => r.checkGapsPrs)),
      unpinnedCheckPrs: summarizeDistribution(repoRows.map((r) => r.unpinnedCheckPrs)),
    },
    checkBuckets,
    latency: {
      perRepoSec: summarizeDistribution(durationsSec),
      totalCumulativeSec: Number(durationsSec.reduce((a, b) => a + b, 0).toFixed(1)),
      wallClockSec,
    },
    cohorts,
    repositories: repoRows,
    anomalySummary: {
      totalThreadStormPrs: prLevelThreadStorms.length,
      totalChangesRequestedPrs: prLevelChangesReq.length,
      totalMultiCategory3PlusPrs: prLevelMultiRisk.length,
      totalStaleBurstRepos: repoRows.filter((r) => r.staleReview >= 4).length,
      totalApprovedUnresolvedHotspots: repoRows.filter((r) => r.approvedWithUnresolvedThreads >= 4).length,
      totalZeroCiRepos: repoRows.filter((r) => r.checkMissingPrs >= 5).length,
      totalAllUnpinnedRepos: repoRows.filter((r) => r.totalMerged > 0 && r.unpinnedCheckPrs === r.totalMerged).length,
      totalCleanExemplarRepos: repoRows.filter((r) => r.cleanMerged >= 12).length,
      totalApiEdgeCases: errRecords.length,
    },
    anomalies: anomalyCases,
  };

  assertNoIdentityLeak(summary, { sensitiveRepos, sensitiveShas });
  return summary;
}

function checkForbiddenKeys(node, path = '$') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) checkForbiddenKeys(node[i], `${path}[${i}]`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (FORBIDDEN_EXPORT_KEYS.has(key)) {
      throw new Error(`Anonymization guard rejected forbidden key "${key}" at ${path}`);
    }
    checkForbiddenKeys(node[key], `${path}.${key}`);
  }
}

export function assertNoIdentityLeak(payload, { sensitiveRepos = [], sensitiveShas = [] } = {}) {
  checkForbiddenKeys(payload);
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const lower = serialized.toLowerCase();
  for (const repo of sensitiveRepos) {
    if (lower.includes(repo.toLowerCase())) {
      throw new Error(`Anonymization guard detected leaked repository identifier.`);
    }
  }
  for (const sha of sensitiveShas) {
    if (sha.length === 40 && lower.includes(sha)) {
      throw new Error(`Anonymization guard detected leaked 40-char commit SHA.`);
    }
  }
  if (/https?:\/\/github\.com\/(?!sunpochin\/reviewlatch)/i.test(serialized)) {
    throw new Error(`Anonymization guard detected unexpected GitHub URL in export.`);
  }
}

export function renderInteractiveChartHtml(summary) {
  // 轉義 < 以避免嵌入式 JSON 在瀏覽器 <script> 解析時提早閉合標籤。
  const safeJson = JSON.stringify(summary).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<!DOCTYPE html>
<!-- 檔案用途：ReviewLatch 150 倉庫匿名實證審計離線互動圖表；所在層：文件視覺化；主要關聯：docs/data/empirical-150-summary.json、docs/empirical-150-audit.md。 -->
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ReviewLatch — 150-Repo Empirical OSS Audit</title>
<style>
  :root {
    --bg: #0f172a;
    --panel: #1e293b;
    --panel-alt: #0b1220;
    --border: #334155;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --good: #10b981;
    --warn: #f59e0b;
    --bad: #f43f5e;
    --purple: #a78bfa;
    --slate: #64748b;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.45;
  }
  .wrap { max-width: 1280px; margin: 0 auto; padding: 24px 20px 60px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 18px; margin-bottom: 20px; }
  h1 { margin: 0 0 6px; font-size: 1.65rem; letter-spacing: -0.02em; }
  .subtitle { color: var(--muted); font-size: 0.92rem; margin: 0; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button, select {
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 12px;
    font-size: 0.85rem;
    cursor: pointer;
  }
  button:hover, select:hover { border-color: var(--accent); }
  button.active { background: var(--accent); color: #082f49; border-color: var(--accent); font-weight: 600; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .kpi-label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-val { font-size: 1.55rem; font-weight: 700; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }
  .kpi-sub { color: var(--muted); font-size: 0.8rem; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; margin-bottom: 18px; }
  h2 { font-size: 1.05rem; margin: 0 0 10px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
  .legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 0.78rem; color: var(--muted); margin-top: 8px; }
  .dot { display: inline-block; width: 10px; height: 10px; border-radius: 999px; margin-right: 5px; vertical-align: middle; }
  .bar-stack { display: flex; height: 28px; border-radius: 8px; overflow: hidden; border: 1px solid var(--border); margin: 10px 0; }
  .bar-seg { height: 100%; transition: width 0.25s ease; }
  svg { width: 100%; height: auto; display: block; background: var(--panel-alt); border-radius: 8px; border: 1px solid var(--border); }
  table { width: 100%; border-collapse: collapse; font-size: 0.83rem; }
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; }
  th { color: var(--muted); font-weight: 600; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .badge { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 0.74rem; font-weight: 600; }
  .sev-critical { background: rgba(244,63,94,0.2); color: #fda4af; }
  .sev-high { background: rgba(245,158,11,0.2); color: #fcd34d; }
  .sev-medium { background: rgba(56,189,248,0.2); color: #7dd3fc; }
  .sev-info { background: rgba(148,163,184,0.2); color: #cbd5e1; }
  .sev-positive { background: rgba(16,185,129,0.2); color: #6ee7b7; }
  .tooltip {
    position: fixed;
    pointer-events: none;
    background: #020617;
    color: var(--text);
    border: 1px solid var(--accent);
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 0.78rem;
    max-width: 280px;
    z-index: 50;
    opacity: 0;
    transition: opacity 0.1s;
    white-space: pre-line;
  }
  .scroll-x { overflow-x: auto; }
  footer { margin-top: 28px; color: var(--muted); font-size: 0.8rem; border-top: 1px solid var(--border); padding-top: 14px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1 id="title">ReviewLatch — 150-Repo Empirical OSS Audit</h1>
      <p class="subtitle" id="subtitle"></p>
    </div>
    <div class="toolbar">
      <button id="btn-lang" type="button">繁中 / EN</button>
      <button id="btn-csv" type="button">Export CSV</button>
      <button id="btn-json" type="button">Export JSON</button>
    </div>
  </header>

  <div class="chips" id="cohort-chips"></div>
  <section class="kpi-grid" id="kpi-grid"></section>

  <section class="card" style="margin-bottom:18px;">
    <h2 id="overlap-title">Finding Overlap Breakdown</h2>
    <div class="bar-stack" id="overlap-bar"></div>
    <div class="legend" id="overlap-legend"></div>
  </section>

  <div class="grid-2">
    <section class="card">
      <h2>
        <span id="cohort-chart-title">Ecosystem Cohort Comparison</span>
        <select id="cohort-metric">
          <option value="cleanExcludingChecks">Clean (excl. checks)</option>
          <option value="cleanMerged">Clean (baseline)</option>
          <option value="unreviewedOrStale">Unreviewed + Stale</option>
          <option value="staleReview">Stale review</option>
          <option value="unresolvedThreadsPrs">Unresolved threads</option>
          <option value="checkGapsPrs">Check gaps</option>
          <option value="unpinnedCheckPrs">Unpinned checks</option>
        </select>
      </h2>
      <svg id="cohort-svg" viewBox="0 0 640 310" role="img" aria-label="Ecosystem Cohort Comparison"></svg>
    </section>

    <section class="card">
      <h2 id="buckets-title">Non-SUCCESS Check Buckets</h2>
      <svg id="buckets-svg" viewBox="0 0 640 310" role="img" aria-label="Non-SUCCESS Check Buckets"></svg>
    </section>
  </div>

  <section class="card" style="margin-bottom:18px;">
    <h2>
      <span id="scatter-title">Per-Repository Distribution (Anonymized)</span>
      <select id="scatter-metric">
        <option value="cleanExcludingChecks">Clean excl. checks (per repo)</option>
        <option value="cleanMerged">Clean baseline (per repo)</option>
        <option value="unreviewedOrStale">Unreviewed + Stale (per repo)</option>
        <option value="staleReview">Stale review (per repo)</option>
        <option value="unresolvedThreadsPrs">Unresolved threads PRs (per repo)</option>
        <option value="checkGapsPrs">Check gaps (per repo)</option>
        <option value="unpinnedCheckPrs">Unpinned checks (per repo)</option>
      </select>
    </h2>
    <svg id="scatter-svg" viewBox="0 0 1200 280" role="img" aria-label="Per-Repository Distribution"></svg>
    <div class="legend" id="scatter-legend"></div>
  </section>

  <section class="card" style="margin-bottom:18px;">
    <h2 id="dist-title">Per-Repository Percentiles (filtered cohort)</h2>
    <div class="scroll-x"><table id="dist-table"></table></div>
  </section>

  <section class="card">
    <h2>
      <span id="anomaly-title">Anonymized Anomaly Cases</span>
      <select id="anomaly-filter"></select>
    </h2>
    <div class="scroll-x"><table id="anomaly-table"></table></div>
  </section>

  <footer id="footer-note"></footer>
</div>
<div class="tooltip" id="tooltip"></div>
<script id="empirical-data" type="application/json">${safeJson}</script>
<script>
(() => {
  const DATA = JSON.parse(document.getElementById('empirical-data').textContent);
  const COLORS = ['#38bdf8', '#10b981', '#f59e0b', '#a78bfa', '#f43f5e', '#22d3ee', '#fb923c', '#84cc16'];
  const COHORT_NAMES = [...new Set(DATA.repositories.map((r) => r.cohort))].sort();
  const COHORT_COLOR = Object.fromEntries(COHORT_NAMES.map((c, i) => [c, COLORS[i % COLORS.length]]));

  let selectedCohort = 'all';
  let selectedAnomaly = 'all';
  let lang = 'en';

  const I18N = {
    en: {
      title: 'ReviewLatch — 150-Repo Empirical OSS Audit',
      subtitle: (s) => s.completedRepos + '/' + s.targetRepos + ' anonymized public OSS repos · ' + s.totalMergedPrs.toLocaleString() + ' merged PRs · baseline read-only mode · zero mutations',
      all: 'All Cohorts',
      overlap: 'Finding Overlap Breakdown (PRs)',
      cohortChart: 'Ecosystem Cohort Comparison (% of PRs)',
      buckets: 'Non-SUCCESS Check Name Buckets',
      scatter: 'Per-Repository Distribution (sorted, anonymized)',
      dist: 'Per-Repository Percentiles',
      anomaly: 'Anonymized Anomaly Cases',
      footer: 'Strictly read-only offline export. No repository names, PR numbers, author logins, commit SHAs, or raw check names are disclosed.',
      csv: 'Export CSV',
      json: 'Export JSON',
      kpis: ['Clean (baseline)', 'Clean (excl. checks)', 'Unreviewed + Stale', 'Stale Review', 'Unresolved Threads', 'Approved + Unresolved', 'Check Gaps', 'Unpinned Statuses'],
    },
    zh: {
      title: 'ReviewLatch — 150 個開源倉庫匿名實證審計',
      subtitle: (s) => s.completedRepos + '/' + s.targetRepos + ' 個匿名公開開源倉庫 · ' + s.totalMergedPrs.toLocaleString() + ' 筆已合併 PR · baseline 唯讀模式 · 零寫入',
      all: '全部生態系',
      overlap: '問題類別重疊分布（PR 數）',
      cohortChart: '各生態系比例比較（% of PRs）',
      buckets: '非 SUCCESS Check 名稱粗粒度分桶',
      scatter: '單一倉庫分布圖（排序後、完全匿名）',
      dist: '單一倉庫百分位統計',
      anomaly: '匿名異常案例探索',
      footer: '純離線唯讀匯出。不含任何真實倉庫名稱、PR 編號、作者帳號、commit SHA 或原始 check 名稱。',
      csv: '匯出 CSV',
      json: '匯出 JSON',
      kpis: ['乾淨合併（baseline）', '排除 Check 後乾淨', '未審查＋過期審查', '過期審查（stale）', '未解討論串', '已核准卻有未解串', 'Check 缺口', '未釘選 App 狀態'],
    },
  };

  const tooltip = document.getElementById('tooltip');
  function showTip(evt, text) {
    tooltip.textContent = text;
    tooltip.style.opacity = '1';
    tooltip.style.left = Math.min(window.innerWidth - 295, evt.clientX + 12) + 'px';
    tooltip.style.top = Math.min(window.innerHeight - 120, evt.clientY + 12) + 'px';
  }
  function hideTip() { tooltip.style.opacity = '0'; }

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  function filteredRepos() {
    return selectedCohort === 'all' ? DATA.repositories : DATA.repositories.filter((r) => r.cohort === selectedCohort);
  }

  function pct(part, total) { return total ? ((part / total) * 100).toFixed(1) : '0.0'; }
  function quantile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? sorted[lo] : (sorted[lo] * (1 - (idx - lo)) + sorted[hi] * (idx - lo)).toFixed(1);
  }

  function csvCell(val) {
    const s = String(val ?? '');
    // 防範試算表公式注入（以 = + - @ 開頭時前置單引號）。
    const safe = /^[=+\\-@\\t\\r]/.test(s) ? "'" + s : s;
    return '"' + safe.replace(/"/g, '""') + '"';
  }

  function downloadFile(name, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function renderChips() {
    const root = document.getElementById('cohort-chips');
    root.textContent = '';
    const allBtn = document.createElement('button');
    allBtn.textContent = I18N[lang].all + ' (' + DATA.repositories.length + ')';
    if (selectedCohort === 'all') allBtn.className = 'active';
    allBtn.onclick = () => { selectedCohort = 'all'; render(); };
    root.appendChild(allBtn);

    for (const c of COHORT_NAMES) {
      const count = DATA.repositories.filter((r) => r.cohort === c).length;
      const btn = document.createElement('button');
      btn.textContent = c + ' (' + count + ')';
      if (selectedCohort === c) btn.className = 'active';
      btn.onclick = () => { selectedCohort = c; render(); };
      root.appendChild(btn);
    }
  }

  function renderKpis(repos) {
    const sum = (k) => repos.reduce((a, r) => a + (r[k] || 0), 0);
    const total = sum('totalMerged');
    const threadsPrs = sum('unresolvedThreadsPrs');
    const appThreads = sum('approvedWithUnresolvedThreads');
    const labels = I18N[lang].kpis;
    const cards = [
      [labels[0], sum('cleanMerged'), pct(sum('cleanMerged'), total) + '% of ' + total, '#10b981'],
      [labels[1], sum('cleanExcludingChecks'), pct(sum('cleanExcludingChecks'), total) + '% of ' + total, '#38bdf8'],
      [labels[2], sum('unreviewedOrStale'), pct(sum('unreviewedOrStale'), total) + '% of ' + total, '#f59e0b'],
      [labels[3], sum('staleReview'), pct(sum('staleReview'), total) + '% of ' + total, '#fb923c'],
      [labels[4], threadsPrs, pct(threadsPrs, total) + '% · ' + sum('unresolvedThreadsTotal') + ' threads', '#f43f5e'],
      [labels[5], appThreads, pct(appThreads, threadsPrs) + '% of unresolved-thread PRs', '#a78bfa'],
      [labels[6], sum('checkGapsPrs'), pct(sum('checkGapsPrs'), total) + '% (missing ' + sum('checkMissingPrs') + ')', '#64748b'],
      [labels[7], sum('unpinnedCheckPrs'), pct(sum('unpinnedCheckPrs'), total) + '% (telemetry)', '#94a3b8'],
    ];
    const grid = document.getElementById('kpi-grid');
    grid.textContent = '';
    for (const [label, val, sub, color] of cards) {
      const card = document.createElement('div');
      card.className = 'card';
      const l = document.createElement('div'); l.className = 'kpi-label'; l.textContent = label;
      const v = document.createElement('div'); v.className = 'kpi-val'; v.style.color = color; v.textContent = String(val);
      const s = document.createElement('div'); s.className = 'kpi-sub'; s.textContent = sub;
      card.append(l, v, s);
      grid.appendChild(card);
    }
  }

  function renderOverlap(repos) {
    const bar = document.getElementById('overlap-bar');
    const legend = document.getElementById('overlap-legend');
    bar.textContent = '';
    legend.textContent = '';
    const total = repos.reduce((a, r) => a + r.totalMerged, 0) || 1;
    const clean = repos.reduce((a, r) => a + r.cleanMerged, 0);
    const checkOnly = repos.reduce((a, r) => a + (r.checkOnlyFlagged || 0), 0);
    const reviewOnly = repos.reduce((a, r) => a + (r.reviewOnlyFlagged || 0), 0);
    const threadsOnly = repos.reduce((a, r) => a + (r.threadsOnlyFlagged || 0), 0);
    const changesOnly = repos.reduce((a, r) => a + (r.changesOnlyFlagged || 0), 0);
    const multi = repos.reduce((a, r) => a + (r.multiCategoryFlagged || 0), 0);
    const segs = [
      ['Clean', clean, '#10b981'],
      ['Check-only', checkOnly, '#64748b'],
      ['Review-only', reviewOnly, '#f59e0b'],
      ['Threads-only', threadsOnly, '#a78bfa'],
      ['Changes-only', changesOnly, '#ef4444'],
      ['Multi-category', multi, '#f43f5e'],
    ];
    for (const [name, count, color] of segs) {
      if (!count) continue;
      const div = document.createElement('div');
      div.className = 'bar-seg';
      div.style.width = ((count / total) * 100).toFixed(2) + '%';
      div.style.background = color;
      div.onmousemove = (e) => showTip(e, name + ': ' + count + ' PRs (' + pct(count, total) + '%)');
      div.onmouseleave = hideTip;
      bar.appendChild(div);

      const item = document.createElement('span');
      const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = color;
      item.append(dot, document.createTextNode(name + ': ' + count + ' (' + pct(count, total) + '%)'));
      legend.appendChild(item);
    }
  }

  function renderCohortChart() {
    const svg = document.getElementById('cohort-svg');
    svg.textContent = '';
    const metric = document.getElementById('cohort-metric').value;
    const rows = DATA.cohorts.map((c) => ({
      cohort: c.cohort,
      repos: c.repos,
      val: c.totalMerged ? (c[metric] / c.totalMerged) * 100 : 0,
      raw: c[metric],
      total: c.totalMerged,
    })).sort((a, b) => b.val - a.val);

    const padL = 148, padR = 54, padT = 18, rowH = Math.max(24, Math.floor(270 / Math.max(1, rows.length)));
    const barW = 640 - padL - padR;
    rows.forEach((r, idx) => {
      const y = padT + idx * rowH;
      const label = svgEl('text', { x: padL - 8, y: y + rowH * 0.62, fill: '#cbd5e1', 'font-size': 12, 'text-anchor': 'end' });
      label.textContent = r.cohort + ' (' + r.repos + ')';
      svg.appendChild(label);

      const bg = svgEl('rect', { x: padL, y: y + 4, width: barW, height: rowH - 10, rx: 4, fill: '#1e293b' });
      svg.appendChild(bg);

      const w = Math.max(2, (r.val / 100) * barW);
      const rect = svgEl('rect', {
        x: padL,
        y: y + 4,
        width: w,
        height: rowH - 10,
        rx: 4,
        fill: COHORT_COLOR[r.cohort] || '#38bdf8',
        opacity: selectedCohort === 'all' || selectedCohort === r.cohort ? 1 : 0.35,
      });
      rect.addEventListener('mousemove', (e) => showTip(e, r.cohort + '\\n' + r.raw + '/' + r.total + ' PRs (' + r.val.toFixed(1) + '%)'));
      rect.addEventListener('mouseleave', hideTip);
      rect.style.cursor = 'pointer';
      rect.addEventListener('click', () => { selectedCohort = selectedCohort === r.cohort ? 'all' : r.cohort; render(); });
      svg.appendChild(rect);

      const txt = svgEl('text', { x: padL + barW + 6, y: y + rowH * 0.62, fill: '#94a3b8', 'font-size': 11 });
      txt.textContent = r.val.toFixed(1) + '%';
      svg.appendChild(txt);
    });
  }

  function renderBucketsChart() {
    const svg = document.getElementById('buckets-svg');
    svg.textContent = '';
    const entries = Object.entries(DATA.checkBuckets).sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((a, [, v]) => a + v, 0) || 1;
    const maxVal = entries[0]?.[1] || 1;
    const padL = 175, padR = 64, padT = 28, rowH = 42;
    const barW = 640 - padL - padR;

    entries.forEach(([k, v], idx) => {
      const y = padT + idx * rowH;
      const lbl = svgEl('text', { x: padL - 8, y: y + 20, fill: '#cbd5e1', 'font-size': 12, 'text-anchor': 'end' });
      lbl.textContent = k;
      svg.appendChild(lbl);

      svg.appendChild(svgEl('rect', { x: padL, y: y + 5, width: barW, height: 22, rx: 4, fill: '#1e293b' }));
      const w = Math.max(v ? 3 : 0, (v / maxVal) * barW);
      const rect = svgEl('rect', { x: padL, y: y + 5, width: w, height: 22, rx: 4, fill: COLORS[idx % COLORS.length] });
      rect.addEventListener('mousemove', (e) => showTip(e, k + ': ' + v + ' check instances (' + pct(v, total) + '%)'));
      rect.addEventListener('mouseleave', hideTip);
      svg.appendChild(rect);

      const valTxt = svgEl('text', { x: padL + barW + 6, y: y + 20, fill: '#94a3b8', 'font-size': 11 });
      valTxt.textContent = v + ' (' + pct(v, total) + '%)';
      svg.appendChild(valTxt);
    });
  }

  function renderScatter(repos) {
    const svg = document.getElementById('scatter-svg');
    const legend = document.getElementById('scatter-legend');
    svg.textContent = '';
    legend.textContent = '';
    const metric = document.getElementById('scatter-metric').value;
    const sorted = [...repos].sort((a, b) => (b[metric] || 0) - (a[metric] || 0) || a.repoId.localeCompare(b.repoId));
    const maxY = Math.max(20, ...sorted.map((r) => r.totalMerged || 20));
    const padL = 42, padR = 20, padT = 20, padB = 34;
    const W = 1200 - padL - padR, H = 280 - padT - padB;

    for (let tick = 0; tick <= maxY; tick += 5) {
      const y = padT + H - (tick / maxY) * H;
      svg.appendChild(svgEl('line', { x1: padL, y1: y, x2: padL + W, y2: y, stroke: '#1e293b', 'stroke-width': 1 }));
      const t = svgEl('text', { x: padL - 8, y: y + 4, fill: '#94a3b8', 'font-size': 10, 'text-anchor': 'end' });
      t.textContent = String(tick);
      svg.appendChild(t);
    }

    const barWidth = Math.max(3, Math.floor(W / Math.max(1, sorted.length)) - 1);
    sorted.forEach((r, idx) => {
      const x = padL + (idx / Math.max(1, sorted.length)) * W;
      const val = r[metric] || 0;
      const h = (val / maxY) * H;
      const rect = svgEl('rect', {
        x: x,
        y: padT + H - h,
        width: barWidth,
        height: Math.max(val ? 2 : 1, h),
        fill: COHORT_COLOR[r.cohort] || '#38bdf8',
        opacity: val ? 0.92 : 0.25,
      });
      rect.addEventListener('mousemove', (e) => showTip(e,
        r.repoId + ' (' + r.cohort + ')\\n' +
        'clean=' + r.cleanMerged + '/' + r.totalMerged + ' · exclChecks=' + r.cleanExcludingChecks + '\\n' +
        'unrev=' + r.unreviewedHead + ' · stale=' + r.staleReview + ' · threads=' + r.unresolvedThreadsPrs + ' PRs (' + r.unresolvedThreadsTotal + ')\\n' +
        'checkGaps=' + r.checkGapsPrs + ' · unpinned=' + r.unpinnedCheckPrs + ' · ' + r.durationSec + 's'
      ));
      rect.addEventListener('mouseleave', hideTip);
      svg.appendChild(rect);
    });

    const axisLbl = svgEl('text', { x: padL + W / 2, y: 270, fill: '#94a3b8', 'font-size': 11, 'text-anchor': 'middle' });
    axisLbl.textContent = sorted.length + ' anonymized repositories (sorted high to low)';
    svg.appendChild(axisLbl);

    for (const c of COHORT_NAMES) {
      const item = document.createElement('span');
      const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = COHORT_COLOR[c];
      item.append(dot, document.createTextNode(c));
      legend.appendChild(item);
    }
  }

  function renderDistTable(repos) {
    const tbl = document.getElementById('dist-table');
    tbl.textContent = '';
    const metrics = [
      ['Clean merged (baseline)', 'cleanMerged'],
      ['Clean excluding checks', 'cleanExcludingChecks'],
      ['Unreviewed or stale head', 'unreviewedOrStale'],
      ['Stale review', 'staleReview'],
      ['Unresolved threads PRs', 'unresolvedThreadsPrs'],
      ['Check gaps (baseline)', 'checkGapsPrs'],
      ['Classic unpinned checks', 'unpinnedCheckPrs'],
    ];
    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    ['Metric (per repo)', 'Min', 'P25', 'Median', 'P75', 'P95', 'Max', 'Mean'].forEach((h, i) => {
      const th = document.createElement('th'); th.textContent = h; if (i > 0) th.className = 'num'; htr.appendChild(th);
    });
    thead.appendChild(htr);
    tbl.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const [label, key] of metrics) {
      const vals = repos.map((r) => r[key] || 0).sort((a, b) => a - b);
      const mean = vals.length ? (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2) : '0.00';
      const tr = document.createElement('tr');
      [label, vals[0] ?? 0, quantile(vals, 25), quantile(vals, 50), quantile(vals, 75), quantile(vals, 95), vals[vals.length - 1] ?? 0, mean].forEach((cell, i) => {
        const td = document.createElement('td'); td.textContent = String(cell); if (i > 0) td.className = 'num'; tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
  }

  function renderAnomalyControls() {
    const sel = document.getElementById('anomaly-filter');
    const prev = sel.value || selectedAnomaly;
    sel.textContent = '';
    const cats = ['all', ...new Set(DATA.anomalies.map((a) => a.category)).values()];
    for (const c of cats) {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c === 'all' ? 'All categories (' + DATA.anomalies.length + ')' : c + ' (' + DATA.anomalies.filter((a) => a.category === c).length + ')';
      sel.appendChild(opt);
    }
    sel.value = cats.includes(prev) ? prev : 'all';
    selectedAnomaly = sel.value;
  }

  function renderAnomalyTable() {
    const tbl = document.getElementById('anomaly-table');
    tbl.textContent = '';
    const rows = DATA.anomalies.filter((a) =>
      (selectedCohort === 'all' || a.cohort === selectedCohort) &&
      (selectedAnomaly === 'all' || a.category === selectedAnomaly)
    );
    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    ['Severity', 'Category', 'Repo ID', 'Cohort', 'Metric', 'Summary'].forEach((h) => {
      const th = document.createElement('th'); th.textContent = h; htr.appendChild(th);
    });
    thead.appendChild(htr);
    tbl.appendChild(thead);

    const tbody = document.createElement('tbody');
    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td'); td.colSpan = 6; td.textContent = 'No anomaly cases match the active filter.';
      tr.appendChild(td); tbody.appendChild(tr);
    }
    for (const a of rows) {
      const tr = document.createElement('tr');
      const tdSev = document.createElement('td');
      const badge = document.createElement('span'); badge.className = 'badge sev-' + a.severity; badge.textContent = a.severity;
      tdSev.appendChild(badge);
      const tdCat = document.createElement('td'); tdCat.textContent = a.category;
      const tdRepo = document.createElement('td'); tdRepo.textContent = a.repoId;
      const tdCoh = document.createElement('td'); tdCoh.textContent = a.cohort;
      const tdMet = document.createElement('td'); tdMet.textContent = a.metricValue + ' ' + a.metricLabel;
      const tdSum = document.createElement('td'); tdSum.textContent = a.summary;
      tr.append(tdSev, tdCat, tdRepo, tdCoh, tdMet, tdSum);
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
  }

  function render() {
    const t = I18N[lang];
    document.getElementById('title').textContent = t.title;
    document.getElementById('subtitle').textContent = t.subtitle(DATA.studyScope);
    document.getElementById('overlap-title').textContent = t.overlap;
    document.getElementById('cohort-chart-title').textContent = t.cohortChart;
    document.getElementById('buckets-title').textContent = t.buckets;
    document.getElementById('scatter-title').textContent = t.scatter;
    document.getElementById('dist-title').textContent = t.dist;
    document.getElementById('anomaly-title').textContent = t.anomaly;
    document.getElementById('footer-note').textContent = t.footer;
    document.getElementById('btn-csv').textContent = t.csv;
    document.getElementById('btn-json').textContent = t.json;

    const repos = filteredRepos();
    renderChips();
    renderKpis(repos);
    renderOverlap(repos);
    renderCohortChart();
    renderBucketsChart();
    renderScatter(repos);
    renderDistTable(repos);
    renderAnomalyTable();
  }

  document.getElementById('btn-lang').onclick = () => { lang = lang === 'en' ? 'zh' : 'en'; render(); };
  document.getElementById('cohort-metric').onchange = renderCohortChart;
  document.getElementById('scatter-metric').onchange = () => renderScatter(filteredRepos());
  document.getElementById('anomaly-filter').onchange = (e) => { selectedAnomaly = e.target.value; renderAnomalyTable(); };
  document.getElementById('btn-json').onclick = () => downloadFile('reviewlatch-empirical-150-summary.json', JSON.stringify(DATA, null, 2), 'application/json');
  document.getElementById('btn-csv').onclick = () => {
    const cols = ['repoId', 'cohort', 'totalMerged', 'cleanMerged', 'cleanExcludingChecks', 'unreviewedHead', 'staleReview', 'unreviewedOrStale', 'changesRequested', 'unresolvedThreadsPrs', 'unresolvedThreadsTotal', 'approvedWithUnresolvedThreads', 'checkMissingPrs', 'checkFailedPrs', 'checkGapsPrs', 'checkOnlyFlagged', 'reviewOnlyFlagged', 'threadsOnlyFlagged', 'changesOnlyFlagged', 'multiCategoryFlagged', 'unpinnedCheckPrs', 'durationSec'];
    const lines = [cols.join(','), ...filteredRepos().map((r) => cols.map((c) => csvCell(r[c])).join(','))];
    downloadFile('reviewlatch-empirical-150-repos.csv', lines.join('\\n') + '\\n', 'text/csv');
  };

  renderAnomalyControls();
  render();
})();
</script>
</body>
</html>
`;
}

function parseCliArgs(argv) {
  const opts = {
    cacheDir: DEFAULT_CACHE_DIR,
    jsonOut: DEFAULT_JSON_OUT,
    htmlOut: DEFAULT_HTML_OUT,
    targetRepos: undefined,
    wallClockSec: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const val = argv[++i];
    if (!val || val.startsWith('--')) throw new Error(`Missing value for ${key}`);
    if (key === '--cache-dir') opts.cacheDir = resolve(val);
    else if (key === '--json-out') opts.jsonOut = resolve(val);
    else if (key === '--html-out') opts.htmlOut = resolve(val);
    else if (key === '--target-repos') opts.targetRepos = Number(val);
    else if (key === '--wall-clock-sec') opts.wallClockSec = Number(val);
    else throw new Error(`Unknown flag: ${key}`);
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const records = loadCheckpoints(opts.cacheDir);
  const summary = analyzeCheckpoints(records, {
    targetRepos: opts.targetRepos ?? records.length,
    wallClockSec: opts.wallClockSec,
  });
  const html = renderInteractiveChartHtml(summary);
  assertNoIdentityLeak(html, {
    sensitiveRepos: records.map((r) => r.repo).filter((v) => typeof v === 'string' && v.includes('/')),
    sensitiveShas: records.flatMap((r) => (r.report?.pullRequests ?? []).map((p) => p.head)).filter((v) => typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v)).map((v) => v.toLowerCase()),
  });

  mkdirSync(dirname(opts.jsonOut), { recursive: true });
  mkdirSync(dirname(opts.htmlOut), { recursive: true });
  writeFileSync(opts.jsonOut, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  writeFileSync(opts.htmlOut, html, 'utf8');
  process.stdout.write(`Wrote anonymized summary: ${opts.jsonOut}\nWrote interactive chart: ${opts.htmlOut}\n`);
}
