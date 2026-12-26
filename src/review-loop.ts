/*
檔案用途：多模型獨立 PR 審查的純函式契約（payload 驗證、阻擋判定、停損決策、留言與行內 thread 組裝）；所在層：純決策。
主要關聯：review-post.ts、cli.ts、index.ts；不直接呼叫外部指令或讀寫檔案系統。
*/
import { assertOwnKeys, denseArray, hasInvisibleChars, InputError, isPlainObject, sha } from './model.ts';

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

// 最多 3 輪停損上限，避免自動審查與修正之間無止盡重開 commit。
export const MAX_AGY_REVIEW_ROUNDS = 3;

// 禁止在獨立審查留言中提及外部 bot 觸發字樣，避免意外消耗額外額度。
export const CODEX_MENTION_PATTERN = /@codex\b/i;
export const GEMINI_COMMAND_PATTERN = /(?:^|[\s(>])\/gemini(?:\s+(?:review|summary|help)\b|$)/i;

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
  '\u0456': 'i', '\u0406': 'i', '\u03b9': 'i', '\u0261': 'g', '\u043c': 'm', '\u041c': 'm',
  '\u0578': 'n', '\u03bd': 'n',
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
  // 防止在留言／審查意見誤送 /gemini review 等 bot 斜線指令，同時放行 .gemini/、google-gemini/gemini-cli 與 /gemini/foo.ts 等路徑。
  const withoutComments = normalizeCandidateForCodexCheck(text.replace(/<!--[\s\S]*?(?:-->|$)/g, ''));
  const withCommentBodies = normalizeCandidateForCodexCheck(text.replace(/<!--|-->/g, ''));
  const lineStartGeminiRe = /(?:^|\n)[ \t]*\/gemini(?:\s|$)/i;
  if (
    GEMINI_COMMAND_PATTERN.test(withoutComments)
    || GEMINI_COMMAND_PATTERN.test(withCommentBodies)
    || lineStartGeminiRe.test(withoutComments)
    || lineStartGeminiRe.test(withCommentBodies)
  ) {
    throw new InputError(`geminiCommand:${fieldName}`);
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
    const urlText = requireNonEmptyString(raw.previousCommentUrl, 'previousCommentUrl');
    if (/[\s()<>[\]{}"'\\]/.test(urlText)) throw new InputError('previousCommentUrl');
    let decoded = urlText;
    try { decoded = decodeURIComponent(urlText); } catch { throw new InputError('previousCommentUrl'); }
    assertNoCodexMention(decoded, 'previousCommentUrl');
    assertNoGeminiCommand(decoded, 'previousCommentUrl');
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(urlText);
    } catch {
      throw new InputError('previousCommentUrl');
    }
    if (
      parsedUrl.protocol !== 'https:'
      || parsedUrl.hostname.toLowerCase() !== 'github.com'
      || parsedUrl.port !== ''
      || parsedUrl.username !== ''
      || parsedUrl.password !== ''
    ) throw new InputError('previousCommentUrl');
    previousCommentUrl = parsedUrl.toString();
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
  // 中和 HTML 註解界標、偽造 Reviewed commit 標記、隱形／雙向控制字元與換行標題注入，防止遮蔽後續 finding 或偽造 receipt。
  let safe = value
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(/<!--/g, '&lt;!--')
    .replace(/-->/g, '--&gt;')
    .replace(/\*\*Reviewed commit:\*\*/gi, '&#42;&#42;Reviewed commit:&#42;&#42;');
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
