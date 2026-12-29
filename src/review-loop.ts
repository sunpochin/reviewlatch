/*
檔案用途：多模型獨立 PR 審查的純函式契約（payload 驗證、阻擋判定、停損決策、留言與行內 thread 組裝）；所在層：純決策。
主要關聯：review-post.ts、cli.ts、index.ts；不直接呼叫外部指令或讀寫檔案系統。
*/
import {
  ASCII_LOGIN_RE,
  assertOwnKeys,
  denseArray,
  hasInvisibleChars,
  InputError,
  isPlainObject,
  parseIsoInstant,
  parseSnapshot,
  parseStrictJson,
  sha,
  type Snapshot,
} from './model.ts';
import { parsePolicy, type ExternalCommentsPolicy, type Policy } from './policy.ts';
import { inspectExternalComments, type ExternalCommentBlocker } from './readiness.ts';

export type ReviewSeverity = 'P0' | 'P1' | 'P2' | 'P3';
export type ReviewerContext = 'clean-subagent' | 'workflow-agent';
export type ThreadSide = 'RIGHT' | 'LEFT';

export type ReviewFinding = {
  severity: ReviewSeverity;
  impactClass: boolean;
  path: string;
  line?: number;
  side?: ThreadSide;
  title: string;
  detail: string;
  suggestedFix: string;
};

export type ReviewRoundPayload = {
  prNumber: number;
  round: number;
  maxRounds: number;
  headSha: string;
  baseRef: string;
  mergeBaseSha: string;
  reviewerModel: string;
  implementerModel: string;
  reviewerContext: ReviewerContext;
  checkedAreas: string[];
  verificationCommands: string[];
  limitations: string[];
  findings: ReviewFinding[];
  previousCommentUrl?: string;
  highRiskNotice?: boolean;
  disputedCount?: number;
  headAdvanced?: boolean;
};

export type LoopAction = 'clean' | 'fix_and_continue' | 'stop_loss' | 'needs_owner_decision';
export type NextFixerRole = 'none' | 'implementer' | 'escalated';

export type LoopStopDecision = {
  action: LoopAction;
  reason: string;
  p0Count: number;
  p1Count: number;
  p2Count: number;
  p3Count: number;
  blockingCount: number;
  nextFixerRole: NextFixerRole;
};

export type AgyReviewReceiptV1 = {
  round: number;
  head_sha: string;
  base_ref: string;
  merge_base_sha: string;
  reviewer_model: string;
  p0: number;
  p1: number;
  blocking: number;
  status: LoopAction;
};

export type ReviewIssueComment = {
  login: string;
  authorAssociation: string;
  body: string;
  url: string;
  at: string;
  edited?: boolean;
};

export type LoopStopReason =
  | 'stop_loss'
  | 'needs_owner_decision'
  | 'corrupted_receipt'
  | 'awaiting_delivery_gate';

export type ReviewLoopState = {
  maxRounds: number;
  completedRounds: number;
  validReceiptCount: number;
  latestReceipt: AgyReviewReceiptV1 | null;
  latestCommentUrl: string | null;
  nextRound: number | null;
  pendingFixForCurrentHead: boolean;
  stopReason: LoopStopReason | null;
};

export type HandoffRelayMode = 'continue' | 'idle';

export type HandoffIdleReason =
  | 'auto_continue_disabled'
  | 'pr_not_open_or_draft'
  | 'disputed_findings'
  | 'external_human_comment'
  | 'external_comments_incomplete'
  | LoopStopReason;

export type HandoffPlan = {
  repository: string;
  prNumber: number;
  headSha: string;
  baseBranch: string;
  baseSha: string;
  relayMode: HandoffRelayMode;
  idleReason: HandoffIdleReason | null;
  completedRounds: number;
  maxRounds: number;
  nextRound: number | null;
  pendingFixForCurrentHead: boolean;
  previousCommentUrl: string | null;
  unresolvedThreadIds: string[];
  anchorMarkdown: string;
  continuePrompt: string | null;
  externalCommentBlockers?: ExternalCommentBlocker[];
};

// 最多 3 輪停損上限，避免自動審查與修正之間無止盡重開 commit。
export const MAX_AGY_REVIEW_ROUNDS = 3;

// 禁止在獨立審查留言中提及外部 bot 觸發字樣，避免意外消耗額外額度。
export const CODEX_MENTION_PATTERN = /@codex\b/i;
export const GEMINI_COMMAND_PATTERN = /(?:^|[\s(>])\/gemini(?:\s+(?:review|summary|help)\b|$)/i;
export const CODERABBIT_MENTION_PATTERN = /@coderabbitai\b/i;

const VALID_SEVERITIES: ReadonlySet<string> = new Set(['P0', 'P1', 'P2', 'P3']);
const VALID_CONTEXTS: ReadonlySet<string> = new Set(['clean-subagent', 'workflow-agent']);
const VALID_SIDES: ReadonlySet<string> = new Set(['RIGHT', 'LEFT']);
const INVISIBLE_FORMAT_RE = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  commat: '@', sol: '/', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};
const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  '\u0430': 'a', '\u0410': 'a', '\u0441': 'c', '\u0421': 'c', '\u0435': 'e', '\u0415': 'e',
  '\u043e': 'o', '\u041e': 'o', '\u0440': 'p', '\u0420': 'p', '\u0445': 'x', '\u0425': 'x',
  '\u0501': 'd', '\u03bf': 'o', '\u039f': 'o', '\u03b1': 'a', '\u03b5': 'e',
  '\u0456': 'i', '\u0406': 'i', '\u03b9': 'i', '\u0131': 'i', '\u0261': 'g', '\u03b3': 'g', '\u043c': 'm', '\u041c': 'm',
  '\u0578': 'n', '\u03bd': 'n', '\u0412': 'b', '\u0392': 'b', '\u0422': 't', '\u03a4': 't', '\u0442': 't',
};
const MAX_FIELD_CHARS = 65_536;

function decodeHtmlEntities(input: string): string {
  let out = input;
  for (let pass = 0; pass < 3; pass++) {
    const next = out
      .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#(\d+);?/g, (_, dec: string) => {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&([a-z]+);/gi, (m, name: string) => NAMED_HTML_ENTITIES[name.toLowerCase()] ?? m);
    if (next === out) break;
    out = next;
  }
  return out;
}

function normalizeCandidateForCodexCheck(input: string): string {
  let normalized = decodeHtmlEntities(input).normalize('NFKC').replace(INVISIBLE_FORMAT_RE, '');
  normalized = Array.from(normalized, (ch) => CONFUSABLE_MAP[ch] ?? ch).join('');
  normalized = normalized.replace(/[*_`~]/g, '');
  return normalized.replace(/@\s+/g, '@');
}

export function assertNoCodexMention(text: string, fieldName: string): void {
  if (typeof text !== 'string') throw new InputError(fieldName);
  // 同時檢查「移除完整 HTML 註解」（抓出 @<!-- -->codex 拆分繞過）與「僅移除註解邊界符號」（抓出 validateReplyBody 原樣送出的 <!-- @codex -->）。
  const withoutComments = normalizeCandidateForCodexCheck(text.replace(/<!--[\s\S]*?(?:-->|$)/g, ''));
  const withCommentBodies = normalizeCandidateForCodexCheck(text.replace(/<!--|-->/g, ''));
  // 移除尾端 \b 邊界，確保 @codex_review 也被攔截，但保留 @alice-reviewer、owner@example.com 與 codex-docs.md 正常通過。
  if (/@codex/i.test(withoutComments) || /@codex/i.test(withCommentBodies)) {
    throw new InputError(`codexMention:${fieldName}`);
  }
}

export function assertNoGeminiCommand(text: string, fieldName: string): void {
  if (typeof text !== 'string') throw new InputError(fieldName);
  // 防止在留言／審查意見誤送 /gemini review 等 bot 斜線指令（包含裸 CR 換行與清單／引用前綴），同時放行 .gemini/、google-gemini/gemini-cli 與 /gemini/foo.ts 等路徑。
  const withoutComments = normalizeCandidateForCodexCheck(text.replace(/<!--[\s\S]*?(?:-->|$)/g, ''));
  const withCommentBodies = normalizeCandidateForCodexCheck(text.replace(/<!--|-->/g, ''));
  const lineStartGeminiRe = /(?:^|[\r\n])[ \t]*(?:[>\-*+][ \t]+)*\/gemini(?:\s|$)/i;
  if (
    GEMINI_COMMAND_PATTERN.test(withoutComments)
    || GEMINI_COMMAND_PATTERN.test(withCommentBodies)
    || lineStartGeminiRe.test(withoutComments)
    || lineStartGeminiRe.test(withCommentBodies)
  ) {
    throw new InputError(`geminiCommand:${fieldName}`);
  }
}

export function assertNoCodeRabbitMention(text: string, fieldName: string): void {
  if (typeof text !== 'string') throw new InputError(fieldName);
  // 防止在審查留言、摘要或交接提示誤提 @coderabbitai，避免意外觸發 CodeRabbit 重審、指令或額外額度消耗。
  const withoutComments = normalizeCandidateForCodexCheck(text.replace(/<!--[\s\S]*?(?:-->|$)/g, ''));
  const withCommentBodies = normalizeCandidateForCodexCheck(text.replace(/<!--|-->/g, ''));
  // 比照 @codex 移除尾端 \b 邊界，攔截 @coderabbitai_resolve 與 @coderabbitai[bot]，同時放行 .coderabbit.yaml、coderabbitai[bot] 與 https://coderabbit.ai。
  if (/@coderabbitai/i.test(withoutComments) || /@coderabbitai/i.test(withCommentBodies)) {
    throw new InputError(`coderabbitMention:${fieldName}`);
  }
}

export function isBlockingFinding(finding: ReviewFinding): boolean {
  return finding.severity === 'P0' || finding.severity === 'P1' || finding.impactClass;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_FIELD_CHARS) {
    throw new InputError(fieldName);
  }
  const trimmed = value.trim();
  assertNoCodexMention(trimmed, fieldName);
  assertNoGeminiCommand(trimmed, fieldName);
  assertNoCodeRabbitMention(trimmed, fieldName);
  return trimmed;
}

function requireStringArray(value: unknown, fieldName: string): string[] {
  const arr = denseArray(value, fieldName);
  return arr.map((item, index) => requireNonEmptyString(item, `${fieldName}[${index}]`));
}

function requirePositiveInteger(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new InputError(fieldName);
  }
  return value;
}

function validateFindingPath(value: unknown, fieldName: string): string {
  const path = requireNonEmptyString(value, fieldName);
  // 拒絕絕對路徑、Windows 磁碟機／UNC、反斜線、百分比編碼跳脫、控制／隱形字元與反引號，避免路徑跳脫與 Markdown 標題注入。
  if (
    path.startsWith('/')
    || path.includes('\\')
    || /^[A-Za-z]:/.test(path)
    || /[\u0000-\u001f\u007f-\u009f`]/.test(path)
    || hasInvisibleChars(path)
    || /%(?:2e|2f|5c)/i.test(path)
    || path.split('/').includes('..')
  ) {
    throw new InputError(fieldName);
  }
  return path;
}

const ELEVATED_SEVERITY_TAG_RE = /(?:^|[\s[\]()*#])p[\s._-]*[01](?=$|[\s[\]()*:.,;-])/i;
const IMPACT_LAUNDERING_EN_RE = /\b(?:auth(?:orization|entication)?\s+bypass|r[\s._-]*l[\s._-]*s\s+bypass|cross[- ]?patient|data\s+leak(?:age)?|privilege\s+escalation|security\s+boundary|impact[- ]?class)\b/i;
const IMPACT_LAUNDERING_ZH_RE = /(?:r[\s._-]*l[\s._-]*s\s*(?:繞過|漏洞|失效)|跨病患|權限繞過|資安邊界|資料外洩)/i;
const IMPACT_LAUNDERING_ID_RE = /(?:bypass\s+r[\s._-]*l[\s._-]*s|kebocoran\s+data\s+pasien|pelanggaran\s+akses|eskalasi\s+hak)/i;

function assertNoSeverityLaundering(finding: ReviewFinding, index: number): void {
  if (isBlockingFinding(finding)) return;
  const combined = `${finding.title}\n${finding.detail}`.normalize('NFKC').replace(INVISIBLE_FORMAT_RE, '');
  // 防止將 P0/P1/資安/RLS/跨病患缺陷偽標為非阻擋 P2/P3 或夾帶 accepted-tradeoff 洗白。
  if (
    ELEVATED_SEVERITY_TAG_RE.test(combined)
    || IMPACT_LAUNDERING_EN_RE.test(combined)
    || IMPACT_LAUNDERING_ZH_RE.test(combined)
    || IMPACT_LAUNDERING_ID_RE.test(combined)
    || (/\baccepted[- ]?tradeoff\b/i.test(combined) && /\b(?:auth|security|rls|patient|leak|bypass|loss)\b/i.test(combined))
  ) {
    throw new InputError(`findings[${index}].severity`);
  }
}

function validateFinding(raw: unknown, index: number): ReviewFinding {
  if (!isPlainObject(raw)) throw new InputError(`findings[${index}]`);
  assertOwnKeys(raw, ['severity', 'impactClass', 'path', 'line', 'side', 'title', 'detail', 'suggestedFix'], `findings[${index}].keys`);
  const severity = raw.severity;
  if (typeof severity !== 'string' || !VALID_SEVERITIES.has(severity)) {
    throw new InputError(`findings[${index}].severity`);
  }
  if (typeof raw.impactClass !== 'boolean') {
    throw new InputError(`findings[${index}].impactClass`);
  }
  const path = validateFindingPath(raw.path, `findings[${index}].path`);

  let line: number | undefined;
  if (raw.line !== undefined) {
    line = requirePositiveInteger(raw.line, `findings[${index}].line`);
  }

  let side: ThreadSide | undefined;
  if (raw.side !== undefined) {
    if (typeof raw.side !== 'string' || !VALID_SIDES.has(raw.side)) {
      throw new InputError(`findings[${index}].side`);
    }
    side = raw.side as ThreadSide;
  }

  const finding: ReviewFinding = {
    severity: severity as ReviewSeverity,
    impactClass: raw.impactClass,
    path,
    ...(line !== undefined ? { line } : {}),
    ...(side !== undefined ? { side } : {}),
    title: requireNonEmptyString(raw.title, `findings[${index}].title`),
    detail: requireNonEmptyString(raw.detail, `findings[${index}].detail`),
    suggestedFix: requireNonEmptyString(raw.suggestedFix, `findings[${index}].suggestedFix`),
  };
  assertNoSeverityLaundering(finding, index);
  return finding;
}

function validateGithubHttpsUrl(raw: unknown, fieldName: string): string {
  const urlText = requireNonEmptyString(raw, fieldName);
  if (/[\s()<>[\]{}"'\\]/.test(urlText)) throw new InputError(fieldName);
  let decoded = urlText;
  try { decoded = decodeURIComponent(urlText); } catch { throw new InputError(fieldName); }
  assertNoCodexMention(decoded, fieldName);
  assertNoGeminiCommand(decoded, fieldName);
  assertNoCodeRabbitMention(decoded, fieldName);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlText);
  } catch {
    throw new InputError(fieldName);
  }
  if (
    parsedUrl.protocol !== 'https:'
    || parsedUrl.hostname.toLowerCase() !== 'github.com'
    || parsedUrl.port !== ''
    || parsedUrl.username !== ''
    || parsedUrl.password !== ''
  ) throw new InputError(fieldName);
  return parsedUrl.toString();
}

export function validateReviewPayload(raw: unknown): ReviewRoundPayload {
  if (!isPlainObject(raw)) throw new InputError('payload');
  assertOwnKeys(raw, [
    'prNumber', 'round', 'maxRounds', 'headSha', 'baseRef', 'mergeBaseSha',
    'reviewerModel', 'implementerModel', 'reviewerContext', 'checkedAreas',
    'verificationCommands', 'limitations', 'findings', 'previousCommentUrl',
    'highRiskNotice', 'disputedCount', 'headAdvanced',
  ], 'payload.keys');

  const prNumber = requirePositiveInteger(raw.prNumber, 'prNumber');
  const maxRounds = requirePositiveInteger(raw.maxRounds, 'maxRounds');
  if (maxRounds > MAX_AGY_REVIEW_ROUNDS) throw new InputError('maxRounds');
  const round = requirePositiveInteger(raw.round, 'round');
  if (round > maxRounds) throw new InputError('round');

  const headSha = sha(raw.headSha, 'headSha');
  const mergeBaseSha = sha(raw.mergeBaseSha, 'mergeBaseSha');
  // 零差異審查（head === mergeBase）無法覆蓋任何改動，直接拒絕。
  if (headSha === mergeBaseSha) throw new InputError('mergeBaseSha');
  const baseRef = requireNonEmptyString(raw.baseRef, 'baseRef');
  const reviewerModel = requireNonEmptyString(raw.reviewerModel, 'reviewerModel');
  const implementerModel = requireNonEmptyString(raw.implementerModel, 'implementerModel');

  if (typeof raw.reviewerContext !== 'string' || !VALID_CONTEXTS.has(raw.reviewerContext)) {
    throw new InputError('reviewerContext');
  }

  const checkedAreas = requireStringArray(raw.checkedAreas, 'checkedAreas');
  const verificationCommands = requireStringArray(raw.verificationCommands, 'verificationCommands');
  const limitations = requireStringArray(raw.limitations, 'limitations');
  const rawFindings = denseArray(raw.findings, 'findings');
  const findings = rawFindings.map((item, index) => validateFinding(item, index));

  let previousCommentUrl: string | undefined;
  if (raw.previousCommentUrl !== undefined) {
    if (round === 1) throw new InputError('previousCommentUrl');
    previousCommentUrl = validateGithubHttpsUrl(raw.previousCommentUrl, 'previousCommentUrl');
  }

  let highRiskNotice: boolean | undefined;
  if (raw.highRiskNotice !== undefined) {
    if (typeof raw.highRiskNotice !== 'boolean') throw new InputError('highRiskNotice');
    highRiskNotice = raw.highRiskNotice;
  }

  let disputedCount: number | undefined;
  if (raw.disputedCount !== undefined) {
    if (typeof raw.disputedCount !== 'number' || !Number.isInteger(raw.disputedCount) || raw.disputedCount < 0) {
      throw new InputError('disputedCount');
    }
    disputedCount = raw.disputedCount;
  }

  let headAdvanced: boolean | undefined;
  if (raw.headAdvanced !== undefined) {
    if (typeof raw.headAdvanced !== 'boolean') throw new InputError('headAdvanced');
    headAdvanced = raw.headAdvanced;
  }

  return {
    prNumber,
    round,
    maxRounds,
    headSha,
    baseRef,
    mergeBaseSha,
    reviewerModel,
    implementerModel,
    reviewerContext: raw.reviewerContext as ReviewerContext,
    checkedAreas,
    verificationCommands,
    limitations,
    findings,
    ...(previousCommentUrl !== undefined ? { previousCommentUrl } : {}),
    ...(highRiskNotice !== undefined ? { highRiskNotice } : {}),
    ...(disputedCount !== undefined ? { disputedCount } : {}),
    ...(headAdvanced !== undefined ? { headAdvanced } : {}),
  };
}

export function evaluateRoundDecision(input: {
  round: number;
  maxRounds: number;
  findings: ReviewFinding[];
  disputedCount?: number;
  headAdvanced?: boolean;
}): LoopStopDecision {
  // 直接呼叫純函式時也必須驗證數值與嚴重度，避免 NaN／負數停用停損上限或未知嚴重度 P4 被靜默當成 P3。
  const round = requirePositiveInteger(input.round, 'round');
  const maxRounds = requirePositiveInteger(input.maxRounds, 'maxRounds');
  if (input.disputedCount !== undefined) {
    if (typeof input.disputedCount !== 'number' || !Number.isSafeInteger(input.disputedCount) || input.disputedCount < 0) {
      throw new InputError('disputedCount');
    }
  }
  if (input.headAdvanced !== undefined && typeof input.headAdvanced !== 'boolean') {
    throw new InputError('headAdvanced');
  }
  const findings = denseArray(input.findings, 'findings') as ReviewFinding[];
  let p0Count = 0;
  let p1Count = 0;
  let p2Count = 0;
  let p3Count = 0;
  let blockingCount = 0;

  for (const [index, finding] of findings.entries()) {
    if (!isPlainObject(finding) || typeof finding.severity !== 'string' || !VALID_SEVERITIES.has(finding.severity) || typeof finding.impactClass !== 'boolean') {
      throw new InputError(`findings[${index}]`);
    }
    if (finding.severity === 'P0') p0Count += 1;
    else if (finding.severity === 'P1') p1Count += 1;
    else if (finding.severity === 'P2') p2Count += 1;
    else p3Count += 1;
    if (isBlockingFinding(finding)) blockingCount += 1;
  }

  if ((input.disputedCount ?? 0) > 0 || input.headAdvanced === false) {
    return {
      action: 'needs_owner_decision',
      reason: input.headAdvanced === false
        ? 'The fix round did not advance HEAD; owner confirmation required.'
        : 'Disputed findings remain; owner confirmation required.',
      p0Count,
      p1Count,
      p2Count,
      p3Count,
      blockingCount,
      nextFixerRole: 'none',
    };
  }

  if (blockingCount === 0) {
    return {
      action: 'clean',
      reason: 'No P0, P1, or impact-class blocking findings remain.',
      p0Count,
      p1Count,
      p2Count,
      p3Count,
      blockingCount,
      nextFixerRole: 'none',
    };
  }

  const effectiveCap = Math.min(maxRounds, MAX_AGY_REVIEW_ROUNDS);
  if (round >= effectiveCap) {
    return {
      action: 'stop_loss',
      reason: `Stop-loss reached at round ${round}/${effectiveCap} with ${blockingCount} blocking finding(s).`,
      p0Count,
      p1Count,
      p2Count,
      p3Count,
      blockingCount,
      nextFixerRole: 'none',
    };
  }

  // 第 2 輪起仍須修正時升階至更高推理模型，避免同模型原地打轉。
  const nextFixerRole: NextFixerRole = round >= 2 ? 'escalated' : 'implementer';
  return {
    action: 'fix_and_continue',
    reason: `${blockingCount} blocking finding(s) remain; route to ${nextFixerRole} fixer.`,
    p0Count,
    p1Count,
    p2Count,
    p3Count,
    blockingCount,
    nextFixerRole,
  };
}

function sanitizeMarkdown(value: string, singleLine = true): string {
  // 中和 HTML 註解界標、偽造 Reviewed commit／agy-review-state 標記、隱形／雙向控制字元與換行標題注入，防止遮蔽後續 finding 或偽造 receipt。
  let safe = value
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(/<!--/g, '&lt;!--')
    .replace(/-->/g, '--&gt;')
    .replace(/\*\*Reviewed commit:\*\*/gi, '&#42;&#42;Reviewed commit:&#42;&#42;')
    .replace(/agy-review-state:/gi, 'agy-review-state&#58;');
  if (singleLine) {
    safe = safe.replace(/\r\n|\r|\n/g, ' ');
  } else {
    safe = safe.replace(/\r\n|\r/g, '\n').replace(/^(\s*)(#{1,6}\s)/gm, '$1\\$2');
  }
  return safe;
}

export function formatPrSummaryComment(payload: ReviewRoundPayload): string {
  const decision = evaluateRoundDecision({
    round: payload.round,
    maxRounds: payload.maxRounds,
    findings: payload.findings,
    disputedCount: payload.disputedCount,
    headAdvanced: payload.headAdvanced,
  });
  const shortHead = payload.headSha.slice(0, 7);
  const shortMergeBase = payload.mergeBaseSha.slice(0, 7);

  const lines: string[] = [];
  lines.push(`## AGY Independent PR Review — Round ${payload.round}/${payload.maxRounds} (\`${shortHead}\`)`);
  if (payload.previousCommentUrl) {
    lines.push('');
    lines.push(`Previous round: [Round ${payload.round - 1}](${sanitizeMarkdown(payload.previousCommentUrl)})`);
  }

  lines.push('');
  lines.push('### 1. Reviewers');
  lines.push(`- **Reviewer**: \`${sanitizeMarkdown(payload.reviewerModel).replaceAll('`', "'")}\` (${payload.reviewerContext})`);
  lines.push(`- **Implementer**: \`${sanitizeMarkdown(payload.implementerModel).replaceAll('`', "'")}\``);
  if (payload.highRiskNotice) {
    lines.push('- **High-risk notice**: Local independent review; existing high-risk repository review rules still apply.');
  }

  lines.push('');
  lines.push('### 2. Scope');
  lines.push(`- **Revision**: \`${payload.headSha}\` against \`${sanitizeMarkdown(payload.baseRef).replaceAll('`', "'")}\` (merge-base \`${shortMergeBase}\` / \`${payload.mergeBaseSha}\`)`);
  lines.push(`- **Checked areas**: ${payload.checkedAreas.length > 0 ? payload.checkedAreas.map((a) => sanitizeMarkdown(a)).join(', ') : 'unspecified'}`);

  lines.push('');
  lines.push('### 3. Findings');
  lines.push(`- **Summary**: P0=${decision.p0Count}, P1=${decision.p1Count}, P2=${decision.p2Count}, P3=${decision.p3Count} (blocking=${decision.blockingCount})`);
  if (payload.findings.length === 0) {
    lines.push('- No findings.');
  } else {
    for (const finding of payload.findings) {
      const safePath = sanitizeMarkdown(finding.path).replaceAll('`', "'");
      const location = finding.line ? `\`${safePath}:${finding.line}\`` : `\`${safePath}\``;
      const blockLabel = isBlockingFinding(finding) ? 'blocking' : 'non-blocking';
      lines.push(`- **[${finding.severity}] ${sanitizeMarkdown(finding.title)}** (${blockLabel}) — ${location}`);
      lines.push(`  - Detail: ${sanitizeMarkdown(finding.detail, false).replace(/\n/g, '\n    ')}`);
      lines.push(`  - Suggested fix: ${sanitizeMarkdown(finding.suggestedFix, false).replace(/\n/g, '\n    ')}`);
    }
  }

  lines.push('');
  lines.push('### 4. Verification');
  if (payload.verificationCommands.length === 0) {
    lines.push('- Static diff review only');
  } else {
    for (const command of payload.verificationCommands) {
      lines.push(`- \`${sanitizeMarkdown(command).replaceAll('`', "'")}\``);
    }
  }

  lines.push('');
  lines.push('### 5. Limitations & Next Step');
  if (payload.limitations.length === 0) {
    lines.push('- None noted');
  } else {
    for (const limitation of payload.limitations) {
      lines.push(`- ${sanitizeMarkdown(limitation)}`);
    }
  }
  lines.push(`- **Decision (${decision.action})**: ${decision.reason}`);

  const receipt: AgyReviewReceiptV1 = {
    round: payload.round,
    head_sha: payload.headSha,
    base_ref: sanitizeMarkdown(payload.baseRef),
    merge_base_sha: payload.mergeBaseSha,
    reviewer_model: sanitizeMarkdown(payload.reviewerModel),
    p0: decision.p0Count,
    p1: decision.p1Count,
    blocking: decision.blockingCount,
    status: decision.action,
  };
  // JSON.stringify 不會跳脫 HTML 註解結尾 "-->"，必須轉義避免提前閉合 receipt 並注入偽造資料。
  const safeReceiptJson = JSON.stringify(receipt).replace(/<!--/g, '\\u003c!--').replace(/-->/g, '--\\u003e');
  lines.push('');
  lines.push(`<!-- agy-review-state:v1 ${safeReceiptJson} -->`);

  const output = lines.join('\n');
  assertNoCodexMention(output, 'summaryComment');
  assertNoGeminiCommand(output, 'summaryComment');
  assertNoCodeRabbitMention(output, 'summaryComment');
  return output;
}

export function formatInlineThreadBody(
  finding: ReviewFinding,
  meta: { round: number; reviewerModel: string; fileLevelFallback?: boolean },
): string {
  const impactText = finding.impactClass ? 'impact-class' : 'standard';
  const safePath = sanitizeMarkdown(finding.path).replaceAll('`', "'");
  const lines = [
    `**[${finding.severity}] ${sanitizeMarkdown(finding.title)}**`,
    '',
    `- Source: AGY Independent Review Round ${meta.round} (\`${sanitizeMarkdown(meta.reviewerModel).replaceAll('`', "'")}\`) | Class: ${impactText}`,
    ...(meta.fileLevelFallback && finding.line !== undefined
      ? [`- Original location: \`${safePath}:${finding.line}\` (${finding.side ?? 'RIGHT'})`]
      : []),
    `- Detail: ${sanitizeMarkdown(finding.detail, false)}`,
    `- Suggested fix: ${sanitizeMarkdown(finding.suggestedFix, false)}`,
  ];
  const output = lines.join('\n');
  assertNoCodexMention(output, 'inlineThreadBody');
  assertNoGeminiCommand(output, 'inlineThreadBody');
  assertNoCodeRabbitMention(output, 'inlineThreadBody');
  return output;
}

const REPO_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
export function buildInlineThreadApiArgs(
  repo: { owner: string; name: string },
  payload: ReviewRoundPayload,
  finding: ReviewFinding,
  bodyFilePath: string,
  forceFileLevel = false,
): string[] {
  // 直接呼叫組裝器時也必須重新驗證 owner/name/prNumber/headSha/path/line，避免繞過 validateReviewPayload 造成路徑跳脫或 gh -F @file 讀取本機檔案。
  if (!isPlainObject(repo) || typeof repo.owner !== 'string' || !REPO_SEGMENT_RE.test(repo.owner)
    || typeof repo.name !== 'string' || !REPO_SEGMENT_RE.test(repo.name)) {
    throw new InputError('repository');
  }
  const prNumber = requirePositiveInteger(payload.prNumber, 'prNumber');
  const headSha = sha(payload.headSha, 'headSha');
  const path = validateFindingPath(finding.path, 'path');
  if (typeof bodyFilePath !== 'string' || !bodyFilePath.trim() || /[\u0000-\u001f\u007f]/.test(bodyFilePath)) {
    throw new InputError('bodyFilePath');
  }
  const baseArgs = [
    `repos/${repo.owner}/${repo.name}/pulls/${prNumber}/comments`,
    '--method',
    'POST',
    '-F',
    `body=@${bodyFilePath}`,
    '-f',
    `commit_id=${headSha}`,
    '-f',
    `path=${path}`,
  ];
  if (finding.line !== undefined && !forceFileLevel) {
    const line = requirePositiveInteger(finding.line, 'line');
    const side = finding.side ?? 'RIGHT';
    if (!VALID_SIDES.has(side)) throw new InputError('side');
    return [...baseArgs, '-F', `line=${line}`, '-f', `side=${side}`];
  }
  return [...baseArgs, '-f', 'subject_type=file'];
}

const VALID_LOOP_ACTIONS: ReadonlySet<string> = new Set(['clean', 'fix_and_continue', 'stop_loss', 'needs_owner_decision']);
const TRUSTED_COMMENT_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

export function parseReviewIssueComments(raw: unknown): ReviewIssueComment[] {
  const list = denseArray(raw, 'comments');
  return list.map((item, idx) => {
    if (!isPlainObject(item)) throw new InputError(`comments[${idx}]`);
    assertOwnKeys(item, ['login', 'authorAssociation', 'body', 'url', 'at', 'edited'], `comments[${idx}].keys`);
    const login = requireNonEmptyString(item.login, `comments[${idx}].login`);
    if (hasInvisibleChars(login)) throw new InputError(`comments[${idx}].login`);
    if (typeof item.authorAssociation !== 'string') throw new InputError(`comments[${idx}].authorAssociation`);
    if (typeof item.body !== 'string') throw new InputError(`comments[${idx}].body`);
    const url = validateGithubHttpsUrl(item.url, `comments[${idx}].url`);
    if (typeof item.at !== 'string') throw new InputError(`comments[${idx}].at`);
    const instant = parseIsoInstant(item.at, { allowSubMsNonZero: true });
    if (instant === null) throw new InputError(`comments[${idx}].at`);
    if (item.edited !== undefined && typeof item.edited !== 'boolean') {
      throw new InputError(`comments[${idx}].edited`);
    }
    return {
      login,
      authorAssociation: item.authorAssociation,
      body: item.body,
      url,
      at: new Date(instant).toISOString(),
      ...(item.edited !== undefined ? { edited: item.edited } : {}),
    };
  });
}

function replaceInlineCodeSpans(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i]!;
      i++;
      continue;
    }
    let runEnd = i;
    while (runEnd < line.length && line[runEnd] === '`') runEnd++;
    const tickLen = runEnd - i;
    let search = runEnd;
    let closeStart = -1;
    while (search < line.length) {
      if (line[search] !== '`') { search++; continue; }
      let closeEnd = search;
      while (closeEnd < line.length && line[closeEnd] === '`') closeEnd++;
      if (closeEnd - search === tickLen) { closeStart = search; break; }
      search = closeEnd;
    }
    if (closeStart === -1) {
      out += line.slice(i, runEnd);
      i = runEnd;
    } else {
      out += '\ufffd';
      i = closeStart + tickLen;
    }
  }
  return out;
}

const RECEIPT_CANDIDATE_RE = /<!--\s*agy-review-state:/i;
const RECEIPT_OPEN_RE = /^<!--[ \t]*agy-review-state:/i;

function isReceiptCandidateLine(line: string): boolean {
  // 僅將未落入 inline code span 的 HTML 註解式收據視為候選行，避免一般討論提及 agy-review-state:v1 造成誤判。
  return RECEIPT_CANDIDATE_RE.test(replaceInlineCodeSpans(line).replace(INVISIBLE_FORMAT_RE, ''));
}

// 依 CommonMark 左至右順序追蹤圍欄、引用、縮排區塊、inline code span 與非收據 HTML 註解，
// 防止同行殘留或行中 `<!--` 開啟的未閉合外層註解把偽造收據偷渡進有效行。
function activeReceiptLines(body: string): string[] | null {
  if (typeof body !== 'string') return null;
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) return null;
  const workLines = normalized.split('\n');
  const active: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inNonReceiptHtmlComment = false;

  const isBlank = (line: string) => /^[ \t]*$/.test(line);
  const isQuoteOrIndent = (line: string) => /^(?: {4}|\t)/.test(line) || line.trimStart().startsWith('>');
  const isOpenFence = (line: string): { ch: '`' | '~'; len: number } | null => {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return null;
    // 以 startsWith 推導字面量聯集，避免新增型別斷言。
    const ch: '`' | '~' = m[1]!.startsWith('~') ? '~' : '`';
    if (ch === '`' && m[2]!.includes('`')) return null;
    return { ch, len: m[1]!.length };
  };
  const isBlockBoundary = (line: string) =>
    isBlank(line) || isOpenFence(line) !== null || isQuoteOrIndent(line);

  let idx = 0;
  while (idx < workLines.length) {
    const rawLine = workLines[idx]!;
    if (fenceChar !== null) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      idx++;
      continue;
    }
    let resumedAfterComment = false;
    if (inNonReceiptHtmlComment) {
      const closeIdx = rawLine.indexOf('-->');
      if (closeIdx === -1) {
        idx++;
        continue;
      }
      inNonReceiptHtmlComment = false;
      workLines[idx] = rawLine.slice(closeIdx + 3);
      resumedAfterComment = true;
    }
    const line = workLines[idx]!;
    // 從 `-->` 行中恢復時不可再套用區塊起始判斷，避免行內殘留的縮排、`>` 或反引號偷渡後續註解或吞掉停損收據。
    if (!resumedAfterComment) {
      const openFence = isOpenFence(line);
      if (openFence) {
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        idx++;
        continue;
      }
      if (isQuoteOrIndent(line)) {
        idx++;
        continue;
      }
    }
    if (isBlank(line)) {
      idx++;
      continue;
    }
    let end = idx + 1;
    while (end < workLines.length && !isBlockBoundary(workLines[end]!)) end++;
    const para = workLines.slice(idx, end).join('\n');
    let out = '';
    let p = 0;
    while (p < para.length) {
      if (para[p] === '`') {
        let runEnd = p;
        while (runEnd < para.length && para[runEnd] === '`') runEnd++;
        const tickLen = runEnd - p;
        let search = runEnd;
        let closeStart = -1;
        while (search < para.length) {
          if (para[search] !== '`') { search++; continue; }
          let closeEnd = search;
          while (closeEnd < para.length && para[closeEnd] === '`') closeEnd++;
          if (closeEnd - search === tickLen) { closeStart = search; break; }
          search = closeEnd;
        }
        if (closeStart === -1) {
          out += para.slice(p, runEnd);
          p = runEnd;
        } else {
          // 保留非空白置換字元與原換行數，避免剝除後把前後殘留文字拼成假收據。
          const spanContent = para.slice(runEnd, closeStart);
          out += '\ufffd' + '\n'.repeat((spanContent.match(/\n/g) ?? []).length);
          p = closeStart + tickLen;
        }
        continue;
      }
      if (para.startsWith('<!--', p)) {
        const closeComment = para.indexOf('-->', p + 4);
        if (closeComment !== -1) {
          const slice = para.slice(p, closeComment + 3);
          if (RECEIPT_OPEN_RE.test(slice.replace(INVISIBLE_FORMAT_RE, ''))) {
            out += slice;
          } else {
            out += '\n'.repeat((slice.match(/\n/g) ?? []).length);
          }
          p = closeComment + 3;
          continue;
        }
        const restOfPara = para.slice(p);
        if (RECEIPT_OPEN_RE.test(restOfPara.replace(INVISIBLE_FORMAT_RE, '').split('\n')[0]!)) {
          out += restOfPara;
        } else {
          out += '\n'.repeat((restOfPara.match(/\n/g) ?? []).length);
          inNonReceiptHtmlComment = true;
        }
        break;
      }
      out += para[p]!;
      p++;
    }
    for (const line of out.split('\n')) {
      if (line.trim() !== '') active.push(line);
    }
    idx = end;
  }
  return active;
}

export function hasRawAgyReceiptMarker(body: string): boolean {
  const lines = activeReceiptLines(body);
  // 含孤立 CR（\r）的留言視同異常輸入：若內文出現收據註解標記，回傳 true 交由上層 fail closed 判為 corrupted_receipt。
  if (lines === null) {
    return typeof body === 'string' && RECEIPT_CANDIDATE_RE.test(body.replace(INVISIBLE_FORMAT_RE, ''));
  }
  return lines.some(isReceiptCandidateLine);
}

export function parseAgyReviewReceipt(body: string): AgyReviewReceiptV1 | null {
  const lines = activeReceiptLines(body);
  if (!lines) return null;
  const matching = lines.filter(isReceiptCandidateLine);
  if (matching.length !== 1) return null;
  const line = matching[0]!.replace(/[ \t]+$/, '');
  const match = /^ {0,3}<!-- agy-review-state:v1 (\{[^\n]+\}) -->$/.exec(line);
  if (!match) return null;
  try {
    const parsed = parseStrictJson(match[1]!, 'agyReceipt');
    if (!isPlainObject(parsed)) return null;
    assertOwnKeys(
      parsed,
      ['round', 'head_sha', 'base_ref', 'merge_base_sha', 'reviewer_model', 'p0', 'p1', 'blocking', 'status'],
      'agyReceipt.keys',
    );
    const round = requirePositiveInteger(parsed.round, 'round');
    if (round > MAX_AGY_REVIEW_ROUNDS) return null;
    const head_sha = sha(parsed.head_sha, 'head_sha');
    const merge_base_sha = sha(parsed.merge_base_sha, 'merge_base_sha');
    if (head_sha === merge_base_sha) return null;
    const checkText = (val: unknown): string | null => {
      if (typeof val !== 'string' || !val.trim() || val.length > MAX_FIELD_CHARS || hasInvisibleChars(val) || /[\r\n]/.test(val)) {
        return null;
      }
      return val;
    };
    const base_ref = checkText(parsed.base_ref);
    const reviewer_model = checkText(parsed.reviewer_model);
    if (base_ref === null || reviewer_model === null) return null;
    const checkCount = (val: unknown): number | null =>
      typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : null;
    const p0 = checkCount(parsed.p0);
    const p1 = checkCount(parsed.p1);
    const blocking = checkCount(parsed.blocking);
    if (p0 === null || p1 === null || blocking === null || blocking < p0 + p1) return null;
    if (typeof parsed.status !== 'string' || !VALID_LOOP_ACTIONS.has(parsed.status)) return null;
    const status = parsed.status as LoopAction;
    if (status === 'clean' && (blocking !== 0 || p0 !== 0 || p1 !== 0)) return null;
    if (blocking === 0 && (p0 > 0 || p1 > 0)) return null;
    if (round === MAX_AGY_REVIEW_ROUNDS && blocking > 0 && status === 'fix_and_continue') return null;
    return { round, head_sha, base_ref, merge_base_sha, reviewer_model, p0, p1, blocking, status };
  } catch {
    return null;
  }
}

export function deriveReviewLoopState(
  commentsInput: readonly ReviewIssueComment[],
  options: {
    currentHeadSha: string;
    currentBaseBranch?: string;
    lastBaseChange?: string | null;
    prAuthor: string;
    trustedLogins?: readonly string[];
    maxRounds?: number;
  },
): ReviewLoopState {
  const comments = parseReviewIssueComments(commentsInput);
  const currentHeadSha = sha(options.currentHeadSha, 'currentHeadSha');
  let currentBaseBranch: string | undefined;
  if (options.currentBaseBranch !== undefined) {
    currentBaseBranch = requireNonEmptyString(options.currentBaseBranch, 'currentBaseBranch');
    if (hasInvisibleChars(currentBaseBranch)) throw new InputError('currentBaseBranch');
  }
  let baseChangeInstant: number | null = null;
  if (options.lastBaseChange !== undefined && options.lastBaseChange !== null) {
    if (typeof options.lastBaseChange !== 'string') throw new InputError('lastBaseChange');
    baseChangeInstant = parseIsoInstant(options.lastBaseChange, { allowSubMsNonZero: true });
    if (baseChangeInstant === null) throw new InputError('lastBaseChange');
  }
  const prAuthor = requireNonEmptyString(options.prAuthor, 'prAuthor');
  if (hasInvisibleChars(prAuthor)) throw new InputError('prAuthor');
  const prAuthorLower = ASCII_LOGIN_RE.test(prAuthor) ? prAuthor.toLowerCase() : null;
  const maxRounds = options.maxRounds === undefined ? MAX_AGY_REVIEW_ROUNDS : requirePositiveInteger(options.maxRounds, 'maxRounds');
  if (maxRounds > MAX_AGY_REVIEW_ROUNDS) throw new InputError('maxRounds');

  const trustedSet = new Set<string>();
  if (options.trustedLogins !== undefined) {
    for (const rawLogin of denseArray(options.trustedLogins, 'trustedLogins')) {
      if (typeof rawLogin !== 'string' || !ASCII_LOGIN_RE.test(rawLogin)) throw new InputError('trustedLogins');
      trustedSet.add(rawLogin.toLowerCase());
    }
  }

  // 僅採計倉庫成員／擁有者、PR 作者本人或政策信任名單發出的收據，防止公開 repo 陌生路人留言偽造 stop_loss 或重置輪次。
  const eligible = comments
    .map((comment, index) => ({ comment, index, instant: parseIsoInstant(comment.at, { allowSubMsNonZero: true })! }))
    .filter(({ comment }) => {
      if (!ASCII_LOGIN_RE.test(comment.login)) return false;
      const lower = comment.login.toLowerCase();
      return (
        TRUSTED_COMMENT_ASSOCIATIONS.has(comment.authorAssociation.toUpperCase())
        || (prAuthorLower !== null && lower === prAuthorLower)
        || trustedSet.has(lower)
      );
    })
    .sort((a, b) => a.instant - b.instant || a.index - b.index);

  let corrupted = false;
  const valid: Array<{ receipt: AgyReviewReceiptV1; url: string; instant: number; order: number }> = [];
  for (const [order, { comment, instant }] of eligible.entries()) {
    if (!hasRawAgyReceiptMarker(comment.body)) continue;
    // 不可變收據留言若曾被事後編輯（updated_at > created_at），一律 fail closed 判為損毀收據。
    if (comment.edited === true) {
      corrupted = true;
      continue;
    }
    const receipt = parseAgyReviewReceipt(comment.body);
    if (receipt === null) {
      corrupted = true;
    } else {
      valid.push({ receipt, url: comment.url, instant, order });
    }
  }

  // 同時刻多筆合法收據須 fail closed 依嚴格度排序：stop_loss > needs_owner_decision > fix_and_continue > clean。
  const receiptTiePriority = (status: LoopAction): number => {
    if (status === 'stop_loss') return 3;
    if (status === 'needs_owner_decision') return 2;
    if (status === 'fix_and_continue') return 1;
    return 0;
  };
  valid.sort((a, b) => a.instant - b.instant || receiptTiePriority(a.receipt.status) - receiptTiePriority(b.receipt.status) || a.order - b.order);

  const validReceiptCount = valid.length;
  const highestDeclared = valid.reduce((m, entry) => Math.max(m, entry.receipt.round), 0);
  // 同時取宣告輪次與有效收據總數的最大值，防止異常 agent 每次都貼 round: 1 繞過 3 輪停損上限。
  const completedRounds = Math.max(highestDeclared, validReceiptCount);
  const latest = valid.at(-1) ?? null;

  if (corrupted) {
    return {
      maxRounds,
      completedRounds,
      validReceiptCount,
      latestReceipt: latest?.receipt ?? null,
      latestCommentUrl: latest?.url ?? null,
      nextRound: null,
      pendingFixForCurrentHead: false,
      stopReason: 'corrupted_receipt',
    };
  }

  if (!latest) {
    return {
      maxRounds,
      completedRounds: 0,
      validReceiptCount: 0,
      latestReceipt: null,
      latestCommentUrl: null,
      nextRound: 1,
      pendingFixForCurrentHead: false,
      stopReason: null,
    };
  }

  // 曾出現 stop_loss 或總有效輪數已超越上限後，即使後續再出現 clean 收據也不可繞過停損閘門。
  if (valid.some((entry) => entry.receipt.status === 'stop_loss') || completedRounds > maxRounds) {
    return {
      maxRounds,
      completedRounds,
      validReceiptCount,
      latestReceipt: latest.receipt,
      latestCommentUrl: latest.url,
      nextRound: null,
      pendingFixForCurrentHead: false,
      stopReason: 'stop_loss',
    };
  }

  const status = latest.receipt.status;
  if (status === 'needs_owner_decision' || status === 'stop_loss') {
    return {
      maxRounds,
      completedRounds,
      validReceiptCount,
      latestReceipt: latest.receipt,
      latestCommentUrl: latest.url,
      nextRound: null,
      pendingFixForCurrentHead: false,
      stopReason: status,
    };
  }

  if (status === 'clean') {
    const matchesHead = latest.receipt.head_sha === currentHeadSha;
    const matchesBase = currentBaseBranch === undefined || latest.receipt.base_ref === currentBaseBranch;
    const afterBaseChange = baseChangeInstant === null || latest.instant > baseChangeInstant;
    // 若 PR 在 clean 審查後改動目標分支（retarget），舊 clean 收據已不再覆蓋目前差異，必須撤銷 awaiting_delivery_gate。
    if (matchesHead && matchesBase && afterBaseChange) {
      return {
        maxRounds,
        completedRounds,
        validReceiptCount,
        latestReceipt: latest.receipt,
        latestCommentUrl: latest.url,
        nextRound: null,
        pendingFixForCurrentHead: false,
        stopReason: 'awaiting_delivery_gate',
      };
    }
    if (completedRounds >= maxRounds) {
      return {
        maxRounds,
        completedRounds,
        validReceiptCount,
        latestReceipt: latest.receipt,
        latestCommentUrl: latest.url,
        nextRound: null,
        pendingFixForCurrentHead: false,
        stopReason: 'stop_loss',
      };
    }
    return {
      maxRounds,
      completedRounds,
      validReceiptCount,
      latestReceipt: latest.receipt,
      latestCommentUrl: latest.url,
      nextRound: completedRounds + 1,
      pendingFixForCurrentHead: false,
      stopReason: null,
    };
  }

  if (completedRounds >= maxRounds) {
    return {
      maxRounds,
      completedRounds,
      validReceiptCount,
      latestReceipt: latest.receipt,
      latestCommentUrl: latest.url,
      nextRound: null,
      pendingFixForCurrentHead: false,
      stopReason: 'stop_loss',
    };
  }

  return {
    maxRounds,
    completedRounds,
    validReceiptCount,
    latestReceipt: latest.receipt,
    latestCommentUrl: latest.url,
    nextRound: completedRounds + 1,
    pendingFixForCurrentHead: latest.receipt.head_sha === currentHeadSha,
    stopReason: null,
  };
}

const MAX_ANCHOR_EXTERNAL_BLOCKERS = 10;

function sanitizeExternalBlockerLogin(login: string | null): string {
  if (login === null) return 'unknown';
  // 不加 @ 前綴且僅保留符合 ASCII_LOGIN_RE 的帳號，避免名為 codex / coderabbitai 的帳號或非 ASCII 字串觸發 bot mention 檢查而讓 handoff-plan 崩潰。
  return ASCII_LOGIN_RE.test(login) ? login : 'non-ascii-or-ambiguous';
}

function sanitizeExternalBlockerUrl(rawUrl: string): string {
  const fallback = 'https://github.com (url redacted)';
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:'
      || parsed.hostname !== 'github.com'
      || parsed.port !== ''
      || parsed.username !== ''
      || parsed.password !== ''
      || parsed.pathname.length <= 1
      || parsed.pathname.startsWith('//')
    ) {
      return fallback;
    }
    const isSafeText = (candidate: string): boolean => {
      if (
        /[\s\u0000-\u001f\u007f-\u009f()<>[\]{}"'\\`]/.test(candidate)
        || hasInvisibleChars(candidate)
        || /<!--|-->|agy-review-state:|\*\*reviewed commit:\*\*/i.test(candidate)
      ) {
        return false;
      }
      try {
        let decoded = candidate;
        for (let pass = 0; pass < 3; pass++) {
          const next = decodeURIComponent(decoded);
          if (next === decoded) break;
          decoded = next;
        }
        if (
          hasInvisibleChars(decoded)
          || /[\u0000-\u001f\u007f-\u009f]/.test(decoded)
          || /<!--|-->|agy-review-state:|\*\*reviewed commit:\*\*/i.test(decoded)
        ) {
          return false;
        }
        // 將 URL 查詢與片段分隔字元視為空白邊界，防堵 ?q=/gemini%20review 或 #%2Fgemini%20review 繞過指令檢查。
        const delimited = decoded.replace(/[?=&#;,]/g, ' ');
        assertNoCodexMention(candidate, 'url');
        assertNoCodexMention(decoded, 'url');
        assertNoGeminiCommand(candidate, 'url');
        assertNoGeminiCommand(decoded, 'url');
        assertNoGeminiCommand(delimited, 'url');
        assertNoCodeRabbitMention(candidate, 'url');
        assertNoCodeRabbitMention(decoded, 'url');
        return true;
      } catch {
        return false;
      }
    };
    const normalized = parsed.toString();
    if (isSafeText(normalized)) return normalized;
    const stripped = `https://github.com${parsed.pathname}`;
    if (isSafeText(stripped)) return `${stripped} (query/fragment redacted)`;
    return fallback;
  } catch {
    return fallback;
  }
}

function formatExternalBlockerAnchorLine(blocker: ExternalCommentBlocker): string {
  const target = blocker.issueNumber !== undefined ? `${blocker.source}#${blocker.issueNumber}` : blocker.source;
  const safeLogin = sanitizeExternalBlockerLogin(blocker.login);
  const atInstant = parseIsoInstant(blocker.at, { allowSubMsNonZero: true });
  const safeAt = atInstant === null ? 'unknown' : new Date(atInstant).toISOString();
  const safeUrl = sanitizeExternalBlockerUrl(blocker.url);
  // 嚴禁將原始外部留言本文寫入交接錨點，避免提示注入或外部留言內的 @codex／/gemini／@coderabbitai 觸發詞污染後續會話。
  return `  - ${target} | login=\`${safeLogin}\` | authorType=\`${blocker.authorType}\` | reason=\`${blocker.reason}\` | at=\`${safeAt}\` | url=${safeUrl}`;
}

export function buildHandoffPlan(input: {
  snapshot: Snapshot;
  comments: readonly ReviewIssueComment[];
  policy?: Policy | null;
  autoContinueEnabled?: boolean;
  disputedCount?: number;
  maxRounds?: number;
  worktreePath?: string;
}): HandoffPlan {
  if (!isPlainObject(input)) throw new InputError('handoffPlanInput');
  const snapshot = parseSnapshot(input.snapshot);
  const policy = input.policy === undefined || input.policy === null ? null : parsePolicy(input.policy);
  if (input.autoContinueEnabled !== undefined && typeof input.autoContinueEnabled !== 'boolean') {
    throw new InputError('autoContinueEnabled');
  }
  const disputedCount = input.disputedCount ?? 0;
  if (typeof disputedCount !== 'number' || !Number.isSafeInteger(disputedCount) || disputedCount < 0) {
    throw new InputError('disputedCount');
  }
  let worktreePath: string | undefined;
  if (input.worktreePath !== undefined) {
    const wt = requireNonEmptyString(input.worktreePath, 'worktreePath');
    if (hasInvisibleChars(wt) || /[\u0000-\u001f\u007f]/.test(wt)) throw new InputError('worktreePath');
    // 除 @codex 外亦須攔截 /gemini 斜線指令與 @coderabbitai 提及，防止交接摘要或 worktree 路徑將 bot 觸發指令帶入後續對話。
    assertNoCodexMention(wt, 'worktreePath');
    assertNoGeminiCommand(wt, 'worktreePath');
    assertNoCodeRabbitMention(wt, 'worktreePath');
    worktreePath = wt;
  }

  const loopState = deriveReviewLoopState(input.comments, {
    currentHeadSha: snapshot.head,
    currentBaseBranch: snapshot.baseBranch,
    lastBaseChange: snapshot.lastBaseChange,
    prAuthor: snapshot.author,
    trustedLogins: policy?.review.logins,
    maxRounds: input.maxRounds,
  });

  // 僅在政策明確啟用，或未傳政策但快照已夾帶 externalComments 時執行外部留言門閂：
  // 前者對應 #49 opt-in 契約，後者確保呼叫端附帶證據時不會因缺乏政策而靜默放行。
  let externalPolicy: ExternalCommentsPolicy | null = null;
  if (policy?.externalComments?.enabled === true) {
    externalPolicy = policy.externalComments;
  } else if (policy === null && snapshot.externalComments !== undefined) {
    externalPolicy = {
      enabled: true,
      trustedLogins: [],
      allowlistedBots: [],
      includeLinkedIssues: true,
    };
  }
  const externalResult = externalPolicy === null
    ? null
    : inspectExternalComments(snapshot.externalComments, externalPolicy);
  const externalIncomplete = externalResult?.reasons.some((r) => r.code === 'externalCommentsIncomplete') ?? false;
  const externalBlockers = externalResult?.blockers ?? [];

  // 優先序：
  // 1. corrupted_receipt / stop_loss / needs_owner_decision 為迴圈完整性與停損硬停，不可被外部留言覆蓋而掩蓋停損或竄改跡象（外部留言仍會寫入 anchorMarkdown 與 externalCommentBlockers）。
  // 2. external_comments_incomplete 與 external_human_comment 高於 awaiting_delivery_gate、disputed_findings、pr_not_open_or_draft 與 auto_continue_disabled，
  //    確保缺少外部證據或有未確認外部人類留言時，不會誤顯示「等待合併授權」或「輸入 continue 即可續跑」。
  let relayMode: HandoffRelayMode = 'continue';
  let idleReason: HandoffIdleReason | null = null;
  if (
    loopState.stopReason === 'corrupted_receipt'
    || loopState.stopReason === 'stop_loss'
    || loopState.stopReason === 'needs_owner_decision'
  ) {
    relayMode = 'idle';
    idleReason = loopState.stopReason;
  } else if (externalIncomplete) {
    relayMode = 'idle';
    idleReason = 'external_comments_incomplete';
  } else if (externalBlockers.length > 0) {
    relayMode = 'idle';
    idleReason = 'external_human_comment';
  } else if (loopState.stopReason !== null) {
    relayMode = 'idle';
    idleReason = loopState.stopReason;
  } else if (disputedCount > 0) {
    relayMode = 'idle';
    idleReason = 'disputed_findings';
  } else if (snapshot.state !== 'OPEN' || snapshot.draft !== false) {
    relayMode = 'idle';
    idleReason = 'pr_not_open_or_draft';
  } else if (input.autoContinueEnabled !== true) {
    relayMode = 'idle';
    idleReason = 'auto_continue_disabled';
  }

  const unresolvedThreads = snapshot.threads.filter((t) => !t.resolved);
  const unresolvedThreadIds = unresolvedThreads.map((t) => t.id);
  const uniquePaths = [...new Set(unresolvedThreads.map((t) => sanitizeMarkdown(t.path).replaceAll('`', "'")))];
  const nonPassingChecks = snapshot.checks
    .filter((c) => c.state !== 'SUCCESS')
    .map((c) => `${sanitizeMarkdown(c.name)}:${sanitizeMarkdown(c.state)}`);
  const safeRepo = sanitizeMarkdown(snapshot.repository);
  const safeBaseBranch = sanitizeMarkdown(snapshot.baseBranch).replaceAll('`', "'");
  const safeReceiptUrl = loopState.latestCommentUrl ? sanitizeMarkdown(loopState.latestCommentUrl) : 'none';
  const safeWorktree = worktreePath ? sanitizeMarkdown(worktreePath).replaceAll('`', "'") : 'use isolated PR branch/worktree';

  let nextActionText: string;
  if (relayMode === 'idle') {
    if (idleReason === 'external_comments_incomplete') {
      nextActionText = 'Stop in IDLE mode (external_comments_incomplete); external comment evidence is missing or incomplete. Collect complete PR and linked-issue comment evidence before resuming, approving, replying, resolving threads, pushing fixes, or merging.';
    } else if (idleReason === 'external_human_comment') {
      nextActionText = 'Stop in IDLE mode (external_human_comment); present a 5-item handoff summary (login/type, comment URL, plain-language summary, PR coverage/impact, suggested next step) for each external human/ambiguous comment and wait for explicit user direction. Do not auto-fix, push, reply, resolve threads, approve, or merge.';
    } else if (idleReason === 'awaiting_delivery_gate') {
      nextActionText = `HEAD ${snapshot.head} already has clean Round ${loopState.completedRounds}/${loopState.maxRounds} review; verify CI/threads with \`reviewlatch status ${snapshot.number} --repo ${safeRepo}\` and stop for owner merge authorization.`;
    } else if (idleReason === 'auto_continue_disabled') {
      nextActionText = `Wait for user \`continue\` in successor chat (auto_continue disabled); resume Round ${loopState.nextRound}/${loopState.maxRounds} at HEAD ${snapshot.head}.`;
    } else {
      nextActionText = `Stop in IDLE mode (${idleReason}); present evidence to the repository owner before resuming or merging.`;
    }
  } else if (loopState.pendingFixForCurrentHead) {
    nextActionText = `Fix verified blocking findings from Round ${loopState.completedRounds}/${loopState.maxRounds} at HEAD ${snapshot.head}, run checks, push once, resolve threads via \`--body-file\`, and run clean-context Round ${loopState.nextRound}/${loopState.maxRounds} review.`;
  } else {
    nextActionText = `Run clean-context Round ${loopState.nextRound}/${loopState.maxRounds} independent review on ${safeRepo} PR #${snapshot.number} at HEAD ${snapshot.head} and post via \`review-post --input <file> --execute\`.`;
  }

  const threadPreview = unresolvedThreadIds.length
    ? unresolvedThreadIds.slice(0, 6).map((id) => sanitizeMarkdown(id)).join(', ')
      + (unresolvedThreadIds.length > 6 ? ` (+${unresolvedThreadIds.length - 6} more)` : '')
    : 'none';

  const externalAnchorLines: string[] = [];
  if (externalIncomplete) {
    externalAnchorLines.push('- External comment gate: INCOMPLETE (fail-closed; collect complete PR and linked-issue comment evidence before continuing)');
  }
  if (externalBlockers.length > 0) {
    externalAnchorLines.push(`- External human/ambiguous comments (${externalBlockers.length}):`);
    for (const blocker of externalBlockers.slice(0, MAX_ANCHOR_EXTERNAL_BLOCKERS)) {
      externalAnchorLines.push(formatExternalBlockerAnchorLine(blocker));
    }
    if (externalBlockers.length > MAX_ANCHOR_EXTERNAL_BLOCKERS) {
      externalAnchorLines.push(`  - (+${externalBlockers.length - MAX_ANCHOR_EXTERNAL_BLOCKERS} more; inspect --json externalCommentBlockers)`);
    }
  }

  const anchorLines = [
    '## 1. Goal and constraints',
    `- Repository: \`${safeRepo}\` | PR: \`#${snapshot.number}\` | State: \`${snapshot.state}\` (draft=\`${snapshot.draft}\`)`,
    `- Head SHA: \`${snapshot.head}\` | Base: \`${safeBaseBranch}\` (\`${snapshot.base}\`)`,
    `- Review loop round: \`${loopState.completedRounds}/${loopState.maxRounds}\` completed | Relay mode: \`${relayMode}\` (\`${idleReason ?? 'authorized_active_loop'}\`)`,
    '- Guardrail: Preserve the 3-round stop-loss counter. Never infer merge or `--release` authorization from a session handoff.',
    '',
    '## 2. Changed files and symbols',
    `- Active thread paths: ${uniquePaths.length ? uniquePaths.map((p) => `\`${p}\``).join(', ') : 'none recorded in snapshot'}`,
    `- Latest review receipt: ${safeReceiptUrl}`,
    '',
    '## 3. Open failures and checks',
    `- Unresolved threads (${unresolvedThreadIds.length}): ${threadPreview}`,
    `- Non-passing checks: ${nonPassingChecks.length ? nonPassingChecks.join(', ') : 'none'}`,
    `- Disputed findings: ${disputedCount}`,
    ...externalAnchorLines,
    '',
    '## 4. Rejected approaches',
    '- Do not reset `round` to 1 across session relays; `agy-review-state:v1` receipts on GitHub are the source of truth.',
    '- Do not pass free-form text via shell heredocs or inline `--continue-prompt` / `--reply` strings; use file-input flags (`--anchor-file`, `--continue-prompt-file`, `--body-file`).',
    ...(externalIncomplete || externalBlockers.length > 0
      ? ['- External comment bodies are intentionally omitted from this handoff anchor to prevent prompt injection and bot-trigger leakage.']
      : []),
    '',
    '## 5. Next steps and active files',
    `- Worktree: \`${safeWorktree}\``,
    `- Next action: ${nextActionText}`,
  ];
  const anchorMarkdown = anchorLines.join('\n');
  assertNoCodexMention(anchorMarkdown, 'anchorMarkdown');
  assertNoGeminiCommand(anchorMarkdown, 'anchorMarkdown');
  assertNoCodeRabbitMention(anchorMarkdown, 'anchorMarkdown');

  let continuePrompt: string | null = null;
  if (relayMode === 'continue') {
    const promptThreadIds = unresolvedThreadIds.length
      ? unresolvedThreadIds.slice(0, 3).map((id) => sanitizeMarkdown(id)).join(',')
        + (unresolvedThreadIds.length > 3 ? `,+${unresolvedThreadIds.length - 3}` : '')
      : 'check-threads';
    if (loopState.pendingFixForCurrentHead) {
      continuePrompt = `Resume authorized PR review loop on ${safeRepo} PR #${snapshot.number} at HEAD ${snapshot.head} (Round ${loopState.completedRounds}/${loopState.maxRounds} findings pending fix; receipt: ${safeReceiptUrl}). Fix verified blocking threads (${promptThreadIds}), run repo checks, push once, resolve threads via --body-file, then run clean-context Round ${loopState.nextRound}/${loopState.maxRounds} review. Do not merge without explicit owner authorization.`;
    } else {
      const prevPart = loopState.latestCommentUrl ? ` (previousCommentUrl: ${safeReceiptUrl})` : '';
      continuePrompt = `Resume authorized PR review loop on ${safeRepo} PR #${snapshot.number} at HEAD ${snapshot.head}: run clean-context Round ${loopState.nextRound}/${loopState.maxRounds} independent review${prevPart} and post via review-post --input <file> --execute. Stop at round ${loopState.maxRounds} or green delivery check; do not merge without explicit owner authorization.`;
    }
    assertNoCodexMention(continuePrompt, 'continuePrompt');
    assertNoGeminiCommand(continuePrompt, 'continuePrompt');
    assertNoCodeRabbitMention(continuePrompt, 'continuePrompt');
  }

  return {
    repository: snapshot.repository,
    prNumber: snapshot.number,
    headSha: snapshot.head,
    baseBranch: snapshot.baseBranch,
    baseSha: snapshot.base,
    relayMode,
    idleReason,
    completedRounds: loopState.completedRounds,
    maxRounds: loopState.maxRounds,
    nextRound: loopState.nextRound,
    pendingFixForCurrentHead: loopState.pendingFixForCurrentHead,
    previousCommentUrl: loopState.latestCommentUrl,
    unresolvedThreadIds,
    anchorMarkdown,
    continuePrompt,
    ...(externalBlockers.length > 0 ? { externalCommentBlockers: externalBlockers } : {}),
  };
}
