/*
檔案用途：把專案政策與通用判斷分離；所在層：設定邊界。
主要關聯：gate.ts、reviewlatch.json、docs/configuration.md。
*/
import { array, ASCII_LOGIN_RE, assertOwnKeys, InputError, integer, isReviewLatchCheckName, nonBlankString, object, type Snapshot } from './model.ts';

export const GITHUB_ACTIONS_APP_ID = 15368;

export type ReviewKind = 'approval' | 'codex' | 'gemini' | 'coderabbit' | 'claude' | 'copilot';
// 透過 switch 縮窄聯合型別，避免對 r.kind 使用非 const 的 `as` 型別斷言。
function parseReviewKind(value: unknown): ReviewKind | null {
  switch (value) {
    case 'approval':
    case 'codex':
    case 'gemini':
    case 'coderabbit':
    case 'claude':
    case 'copilot':
      return value;
    default:
      return null;
  }
}

export type Policy = {
  schemaVersion: 1;
  baseBranches: string[];
  releaseBranches: string[];
  requiredChecks: { name: string; appId: number | null }[];
  review: { kind: ReviewKind; logins: string[]; minimum: number };
  mergeMethod: 'merge' | 'squash' | 'rebase';
};
function parseMergeMethod(value: unknown): Policy['mergeMethod'] | null {
  switch (value) {
    case 'merge':
    case 'squash':
    case 'rebase':
      return value;
    default:
      return null;
  }
}
function strings(value: unknown, field: string): string[] {
  const result = array(value, field).map((v) => nonBlankString(v, field));
  if (new Set(result).size !== result.length) throw new InputError(field);
  return result;
}
function keys(value: Record<string, unknown>, allowed: string[], field: string): void {
  // 設定打錯字、多餘欄位或 own __proto__ 都應停止，不能把拼錯的安全條件默默忽略。
  assertOwnKeys(value, allowed, field);
}
export function parsePolicy(value: unknown): Policy {
  const v = object(value, 'policy');
  keys(v, ['schemaVersion', 'baseBranches', 'releaseBranches', 'requiredChecks', 'review', 'mergeMethod'], 'policy.keys');
  if (v.schemaVersion !== 1) throw new InputError('policy.schemaVersion');
  const baseBranches = strings(v.baseBranches, 'baseBranches');
  const releaseBranches = strings(v.releaseBranches, 'releaseBranches');
  if (!baseBranches.length || releaseBranches.some((b) => !baseBranches.includes(b))) throw new InputError('baseBranches');
  const seenChecks = new Set<string>();
  const requiredChecks = array(v.requiredChecks, 'requiredChecks').map((item) => {
    const c = object(item, 'requiredCheck');
    keys(c, ['name', 'appId'], 'requiredCheck.keys');
    const name = nonBlankString(c.name, 'requiredCheck.name');
    if (isReviewLatchCheckName(name)) throw new InputError('requiredCheck.recursion');
    const appId = c.appId === null ? null : integer(c.appId, 'requiredCheck.appId');
    const dedupKey = `${name}\0${appId ?? 'null'}`;
    if (seenChecks.has(dedupKey)) throw new InputError('requiredChecks');
    seenChecks.add(dedupKey);
    return { name, appId };
  });
  if (!requiredChecks.length) throw new InputError('requiredChecks');
  const r = object(v.review, 'review');
  keys(r, ['kind', 'logins', 'minimum'], 'review.keys');
  const kind = parseReviewKind(r.kind);
  if (kind === null) throw new InputError('review.kind');
  const rawLogins = strings(r.logins, 'review.logins');
  // 必須先驗證純 ASCII 字元再轉小寫（同時容許大小寫 [BOT] 後綴），防止 U+212A (Kelvin 符號) 折疊成 'k' 繞過檢查。
  if (rawLogins.some((login) => !ASCII_LOGIN_RE.test(login))) throw new InputError('review.logins');
  const logins = rawLogins.map((login) => login.toLowerCase());
  if (new Set(logins).size !== logins.length) throw new InputError('review.logins');
  const minimum = integer(r.minimum, 'review.minimum');
  if (minimum > logins.length) throw new InputError('review.minimum');
  // 不可用 String(v.mergeMethod)，否則陣列 ["squash"] 或具 toString() 的物件會被隱式轉型通過。
  const mergeMethod = parseMergeMethod(v.mergeMethod);
  if (mergeMethod === null) throw new InputError('mergeMethod');
  return { schemaVersion: 1, baseBranches, releaseBranches, requiredChecks,
    review: { kind, logins, minimum }, mergeMethod };
}

export type CheckNoiseCategory =
  | 'core_ci'
  | 'lint_type_security'
  | 'docs_preview_deploy'
  | 'label_triage_stale_bot'
  | 'coverage'
  | 'reviewlatch_self'
  | 'other';

export type WorkflowCheckCandidate = {
  name: string;
  sourceFile: string;
  appId: number;
  triggers: string[];
};

export type SuggestedExclusion = {
  name: string;
  category: CheckNoiseCategory;
  reason: string;
  source: 'workflow' | 'history' | 'both';
};

export type PolicySuggestionInput = {
  workflows?: Array<{ path: string; content: string }>;
  snapshots?: Snapshot[];
  baseBranch?: string;
  mergeMethod?: 'merge' | 'squash' | 'rebase';
  reviewKind?: ReviewKind;
  reviewLogins?: string[];
};

export type PolicySuggestion = {
  schemaVersion: 1;
  policy: Policy;
  suggestedChecks: Array<{
    name: string;
    appId: number | null;
    source: 'workflow' | 'history' | 'both';
    category: CheckNoiseCategory;
    observedCount: number;
    passRate: number | null;
  }>;
  excludedChecks: SuggestedExclusion[];
  warnings: string[];
  requiresManualReview: boolean;
};

const PR_RELEVANT_TRIGGERS = new Set(['pull_request', 'pull_request_target', 'push']);
const MAX_WORKFLOW_LINES = 10_000;
const COVERAGE_RE = /codecov|coveralls|coverage/;
// 使用非字母邊界隔離 cla/dco/size/doc，避免誤排除 clang-format、claude-review、resize 或 docker-build 等核心檢查。
const LABEL_TRIAGE_RE = /auto-?label|license-bot|mergify|dependabot|(?:^|[^a-z])(?:label(?:er|ing|s)?|triage|stale|welcome|greet(?:er|ing)?|size|cla|dco)(?:$|[^a-z])/;
const DOCS_PREVIEW_DEPLOY_RE = /mkdocs|documentation|storybook|netlify|vercel|release-notes|changelog|(?:^|[^a-z])(?:docs?|pages?|website|previews?|deploy(?:ment|s)?)(?:$|[^a-z])/;
const LINT_TYPE_SECURITY_RE = /lint|format|prettier|eslint|ruff|flake8|mypy|pyright|typecheck|type-check|tsc|clippy|vet|bandit|codeql|security|audit|snyk|trivy|semgrep|sonar|spell|style/;
const CORE_CI_RE = /test|ci|build|check|matrix|ubuntu|macos|windows|node|python|rust|go|java|ruby|php|e2e|integration|unit|spec|compile|bench|smoke|verify|pkg|package|docker/;

export function classifyCheckNoise(name: string): { category: CheckNoiseCategory; noisy: boolean; reason?: string } {
  if (isReviewLatchCheckName(name)) {
    return {
      category: 'reviewlatch_self',
      noisy: true,
      reason: 'Excluded to prevent recursive self-gating on reviewlatch/ statuses.',
    };
  }
  const lowered = name.toLowerCase();
  if (COVERAGE_RE.test(lowered)) {
    return {
      category: 'coverage',
      noisy: true,
      reason: 'Coverage telemetry check is excluded by default as noisy advisory status.',
    };
  }
  if (LABEL_TRIAGE_RE.test(lowered)) {
    return {
      category: 'label_triage_stale_bot',
      noisy: true,
      reason: 'Label/triage/stale/bot check is excluded by default as non-CI noise.',
    };
  }
  if (DOCS_PREVIEW_DEPLOY_RE.test(lowered)) {
    return {
      category: 'docs_preview_deploy',
      noisy: true,
      reason: 'Docs/preview/deploy check is excluded by default as conditional or noisy.',
    };
  }
  if (LINT_TYPE_SECURITY_RE.test(lowered)) {
    return { category: 'lint_type_security', noisy: false };
  }
  if (CORE_CI_RE.test(lowered)) {
    return { category: 'core_ci', noisy: false };
  }
  return { category: 'other', noisy: false };
}

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") { i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseYamlKeyValue(content: string): { key: string; rest: string } | null {
  const m = /^(?:"([^"\\]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:(?:\s+(.*)|\s*)$/.exec(content);
  if (!m) return null;
  const key = m[1] ?? m[2] ?? m[3];
  if (!key) return null;
  return { key, rest: (m[4] ?? '').trim() };
}

function leadingSpaces(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === ' ') i++;
  return i;
}

function parseInlineTriggers(rest: string): string[] {
  if (!rest) return [];
  if (rest.startsWith('[') && rest.endsWith(']')) {
    return rest
      .slice(1, -1)
      .split(',')
      .map((item) => unquoteYamlScalar(item).toLowerCase())
      .filter((item) => /^[a-z0-9_-]+$/.test(item));
  }
  if (rest.startsWith('{') && rest.endsWith('}')) {
    // 支援簡易頂層 flow mapping（如 on: { pull_request: {}, push: {} }），避免合法 PR 觸發條件被誤判為空。
    const inner = rest.slice(1, -1).trim();
    if (!inner) return [];
    const results: string[] = [];
    for (const part of inner.split(',')) {
      const kv = parseYamlKeyValue(part.trim());
      if (!kv) continue;
      const key = kv.key.toLowerCase();
      if (/^[a-z0-9_-]+$/.test(key)) results.push(key);
    }
    return results;
  }
  const single = unquoteYamlScalar(rest).toLowerCase();
  return /^[a-z0-9_-]+$/.test(single) ? [single] : [];
}

// 以無相依、有限行的 YAML 擷取器讀取頂層 on: 觸發條件與 jobs: 清單；異常或空白工作流略過而不崩潰。
export function extractWorkflowChecks(
  workflowFiles: Array<{ path: string; content: string }>,
): WorkflowCheckCandidate[] {
  const candidates: WorkflowCheckCandidate[] = [];
  for (const file of workflowFiles) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') continue;
    const rawLines = file.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    if (rawLines.length > MAX_WORKFLOW_LINES) continue;
    const lines = rawLines.map((raw) => stripYamlComment(raw));

    const triggers: string[] = [];
    const seenTriggers = new Set<string>();
    const pushTrigger = (trigger: string) => {
      const normalized = trigger.toLowerCase();
      if (!normalized || seenTriggers.has(normalized)) return;
      seenTriggers.add(normalized);
      triggers.push(normalized);
    };

    const jobs: Array<{ key: string; name?: string }> = [];
    let section: 'none' | 'on' | 'jobs' = 'none';
    let childIndent: number | null = null;
    let currentJob: { key: string; name?: string } | null = null;
    let jobChildIndent: number | null = null;

    for (const line of lines) {
      if (!line.trim()) continue;
      // 忽略含前導 tab 的異常縮排列，避免誤猜 YAML 階層。
      if (line.startsWith('\t')) continue;
      const indent = leadingSpaces(line);
      const trimmed = line.slice(indent);
      if (trimmed === '---' || trimmed === '...') continue;

      if (indent === 0) {
        // YAML 允許序列項與映射鍵同層（如 on:\n- pull_request\n- push），不可重設 section。
        if (section === 'on' && trimmed.startsWith('-')) {
          if (childIndent === null) childIndent = 0;
          if (childIndent === 0) {
            const item = unquoteYamlScalar(trimmed.slice(1)).toLowerCase();
            if (/^[a-z0-9_-]+$/.test(item)) pushTrigger(item);
          }
          continue;
        }
        if (currentJob) {
          jobs.push(currentJob);
          currentJob = null;
        }
        jobChildIndent = null;
        childIndent = null;
        const kv = parseYamlKeyValue(trimmed);
        if (!kv) {
          section = 'none';
          continue;
        }
        if (kv.key === 'on') {
          section = 'on';
          for (const t of parseInlineTriggers(kv.rest)) pushTrigger(t);
        } else if (kv.key === 'jobs') {
          section = 'jobs';
        } else {
          section = 'none';
        }
        continue;
      }

      if (section === 'on') {
        if (childIndent === null) childIndent = indent;
        if (indent !== childIndent) continue;
        if (trimmed.startsWith('-')) {
          const item = unquoteYamlScalar(trimmed.slice(1)).toLowerCase();
          if (/^[a-z0-9_-]+$/.test(item)) pushTrigger(item);
        } else {
          const kv = parseYamlKeyValue(trimmed);
          if (kv) pushTrigger(kv.key);
        }
        continue;
      }

      if (section === 'jobs') {
        if (childIndent === null) childIndent = indent;
        if (indent === childIndent) {
          if (currentJob) jobs.push(currentJob);
          jobChildIndent = null;
          const kv = parseYamlKeyValue(trimmed);
          if (kv && /^[A-Za-z0-9_-]+$/.test(kv.key)) {
            currentJob = { key: kv.key };
          } else {
            currentJob = null;
          }
          continue;
        }
        if (currentJob && indent > childIndent) {
          if (jobChildIndent === null) jobChildIndent = indent;
          if (indent !== jobChildIndent) continue;
          const kv = parseYamlKeyValue(trimmed);
          if (kv && kv.key === 'name' && kv.rest && !/^[|>][-+\d]*$/.test(kv.rest)) {
            const unquoted = unquoteYamlScalar(kv.rest);
            if (unquoted.length > 0) currentJob.name = unquoted;
          }
        }
      }
    }
    if (currentJob) jobs.push(currentJob);

    const seenNames = new Set<string>();
    for (const job of jobs) {
      // 含 GitHub Actions 表達式 (${{ ... }}) 的動態名稱無法在離線階段唯一確定，退回穩定的 job key。
      const resolvedName = job.name && !job.name.includes('${{') ? job.name : job.key;
      if (!resolvedName.trim() || seenNames.has(resolvedName)) continue;
      seenNames.add(resolvedName);
      candidates.push({
        name: resolvedName,
        sourceFile: file.path,
        appId: GITHUB_ACTIONS_APP_ID,
        triggers: [...triggers],
      });
    }
  }
  return candidates;
}

type AggregatedCandidate = {
  name: string;
  hasWorkflow: boolean;
  hasHistory: boolean;
  hasPrTrigger: boolean;
  workflowTriggers: Set<string>;
  observedCount: number;
  successCount: number;
  skippedOrNeutralCount: number;
  historyAppIds: Set<number | null>;
};

export function suggestPolicy(input: PolicySuggestionInput): PolicySuggestion {
  const workflows = input.workflows ?? [];
  const snapshots = input.snapshots ?? [];
  const warnings: string[] = [];
  let requiresManualReview = false;

  for (const file of workflows) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') continue;
    const lineCount = file.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').length;
    if (lineCount > MAX_WORKFLOW_LINES) {
      warnings.push(`Workflow file "${file.path}" exceeded ${MAX_WORKFLOW_LINES} lines and was skipped; review its jobs manually.`);
      requiresManualReview = true;
    }
  }

  const workflowCandidates = extractWorkflowChecks(workflows);
  const aggregated = new Map<string, AggregatedCandidate>();
  const ensure = (name: string): AggregatedCandidate => {
    let entry = aggregated.get(name);
    if (!entry) {
      entry = {
        name,
        hasWorkflow: false,
        hasHistory: false,
        hasPrTrigger: false,
        workflowTriggers: new Set<string>(),
        observedCount: 0,
        successCount: 0,
        skippedOrNeutralCount: 0,
        historyAppIds: new Set<number | null>(),
      };
      aggregated.set(name, entry);
    }
    return entry;
  };

  for (const candidate of workflowCandidates) {
    const entry = ensure(candidate.name);
    entry.hasWorkflow = true;
    for (const trigger of candidate.triggers) entry.workflowTriggers.add(trigger);
    if (candidate.triggers.some((t) => PR_RELEVANT_TRIGGERS.has(t))) {
      entry.hasPrTrigger = true;
    }
  }

  for (const snapshot of snapshots) {
    for (const check of snapshot.checks) {
      const entry = ensure(check.name);
      entry.hasHistory = true;
      entry.observedCount += 1;
      entry.historyAppIds.add(check.appId);
      const state = check.state.toUpperCase();
      if (state === 'SUCCESS') entry.successCount += 1;
      else if (state === 'SKIPPED' || state === 'NEUTRAL') entry.skippedOrNeutralCount += 1;
    }
  }

  const suggestedChecks: PolicySuggestion['suggestedChecks'] = [];
  const excludedChecks: SuggestedExclusion[] = [];

  // 使用與執行環境語系無關的 UTF-16 code unit 排序，確保跨機器輸出完全確定。
  const sortedEntries = [...aggregated.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of sortedEntries) {
    const source: 'workflow' | 'history' | 'both' =
      entry.hasWorkflow && entry.hasHistory ? 'both' : entry.hasWorkflow ? 'workflow' : 'history';
    const noise = classifyCheckNoise(entry.name);

    if (noise.category === 'reviewlatch_self') {
      excludedChecks.push({
        name: entry.name,
        category: noise.category,
        reason: noise.reason ?? 'Excluded reviewlatch/ self-check.',
        source,
      });
      continue;
    }

    if (entry.hasWorkflow && !entry.hasPrTrigger && !entry.hasHistory) {
      const triggerList = entry.workflowTriggers.size ? [...entry.workflowTriggers].join(', ') : 'none';
      excludedChecks.push({
        name: entry.name,
        category: noise.category,
        reason: `Workflow triggers (${triggerList}) do not include pull_request or push.`,
        source,
      });
      continue;
    }

    if (noise.noisy) {
      excludedChecks.push({
        name: entry.name,
        category: noise.category,
        reason: noise.reason ?? 'Excluded as noisy non-core check.',
        source,
      });
      continue;
    }

    if (entry.hasWorkflow && !entry.hasPrTrigger && entry.hasHistory) {
      const triggerList = entry.workflowTriggers.size ? [...entry.workflowTriggers].join(', ') : 'none';
      warnings.push(`Check "${entry.name}" appeared in merged PR history but its parsed workflow triggers (${triggerList}) lacked pull_request/push; confirm trigger configuration.`);
      requiresManualReview = true;
    }

    const predominantlySkipped =
      (entry.observedCount >= 2 && entry.skippedOrNeutralCount / entry.observedCount >= 0.5)
      || (entry.observedCount === 1 && entry.skippedOrNeutralCount === 1);
    if (predominantlySkipped) {
      excludedChecks.push({
        name: entry.name,
        category: noise.category,
        reason: 'Excluded because merged PR history shows predominantly SKIPPED or NEUTRAL outcomes.',
        source,
      });
      continue;
    }

    let appId: number | null;
    if (entry.historyAppIds.size === 1) {
      appId = [...entry.historyAppIds][0]!;
      if (appId === null) {
        warnings.push(`Check "${entry.name}" is a classic unpinned status (appId: null); verify provenance or migrate to a GitHub App check.`);
        requiresManualReview = true;
      }
    } else if (entry.historyAppIds.size > 1) {
      if (entry.hasWorkflow && entry.historyAppIds.has(GITHUB_ACTIONS_APP_ID)) {
        appId = GITHUB_ACTIONS_APP_ID;
        warnings.push(`Check "${entry.name}" had multiple app IDs in history; pinned to GitHub Actions (${GITHUB_ACTIONS_APP_ID}). Confirm this matches your CI producer.`);
      } else {
        appId = null;
        warnings.push(`Check "${entry.name}" had multiple app IDs in history; left unpinned (appId: null) for manual review.`);
      }
      requiresManualReview = true;
    } else {
      appId = GITHUB_ACTIONS_APP_ID;
    }

    suggestedChecks.push({
      name: entry.name,
      appId,
      source,
      category: noise.category,
      observedCount: entry.observedCount,
      passRate: entry.observedCount > 0 ? Number((entry.successCount / entry.observedCount).toFixed(3)) : null,
    });
  }

  let requiredChecks = suggestedChecks.map((check) => ({ name: check.name, appId: check.appId }));
  if (requiredChecks.length === 0) {
    requiredChecks = [{ name: 'ci', appId: GITHUB_ACTIONS_APP_ID }];
    warnings.push('No non-noisy required checks were discovered; emitted placeholder check "ci" (appId 15368). Replace with real CI check names before enforcing.');
    requiresManualReview = true;
  }

  let baseBranch = input.baseBranch;
  if (!baseBranch) {
    const counts = new Map<string, number>();
    for (const snapshot of snapshots) {
      counts.set(snapshot.baseBranch, (counts.get(snapshot.baseBranch) ?? 0) + 1);
    }
    let bestBranch = 'main';
    let bestCount = 0;
    for (const [branch, count] of counts.entries()) {
      if (count > bestCount) {
        bestBranch = branch;
        bestCount = count;
      }
    }
    baseBranch = bestBranch;
  }

  const hasExplicitLogins = Array.isArray(input.reviewLogins) && input.reviewLogins.length > 0;
  const reviewLogins = hasExplicitLogins ? input.reviewLogins! : ['maintainer-login'];
  if (!hasExplicitLogins) {
    warnings.push('Placeholder reviewer login "maintainer-login" must be replaced with trusted reviewer GitHub logins before enforcing.');
    requiresManualReview = true;
  }

  const policy = parsePolicy({
    schemaVersion: 1,
    baseBranches: [baseBranch],
    releaseBranches: [],
    requiredChecks,
    review: {
      kind: input.reviewKind ?? 'approval',
      logins: reviewLogins,
      minimum: 1,
    },
    mergeMethod: input.mergeMethod ?? 'squash',
  });

  return {
    schemaVersion: 1,
    policy,
    suggestedChecks,
    excludedChecks,
    warnings,
    requiresManualReview,
  };
}
