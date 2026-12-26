/*
檔案用途：依審查版本、討論與 CI 決定是否放行；所在層：不做 I/O 的核心。
主要關聯：model.ts、policy.ts、tests/unit/gate.test.ts；來源脈絡見 NOTICE.md。
*/
import { ASCII_LOGIN_RE, hasInvisibleChars, isPlainObject, parseIsoInstant, parseStrictJson } from './model.ts';
import type { Review, Snapshot } from './model.ts';
import type { Policy } from './policy.ts';
import { inspectPrState, inspectThreads } from './readiness.ts';

export type ReasonCode = 'closed' | 'draft' | 'base' | 'release' | 'mergeable' | 'mergeState' |
  'checkMissing' | 'checkFailed' | 'reviewMissing' | 'changesRequested' | 'threads' | 'threadsIncomplete' | 'dependents';
export type Reason = { code: ReasonCode; detail?: string };
export type Decision = { ready: boolean; reasons: Reason[]; reviewers: string[] };

const INVISIBLE_RE = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
function stripInvisible(value: string): string {
  return value.replace(INVISIBLE_RE, '');
}

const IS_BLANK_LINE = (line: string) => /^[ \t]*$/.test(line);

function isOpeningFence(rawLine: string): { ch: '`' | '~'; len: number } | null {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
  if (!m) return null;
  const marker = m[1]!;
  const rest = m[2]!;
  const ch = marker[0] as '`' | '~';
  // 依 CommonMark § 4.5：反引號圍欄的 info string 不可含反引號（否則屬於同行的多反引號 inline code span）。
  if (ch === '`' && rest.includes('`')) return null;
  return { ch, len: marker.length };
}

function isClosingFence(rawLine: string, fenceChar: '`' | '~', fenceLen: number): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
  if (!m) return false;
  const marker = m[1]!;
  return marker[0] === fenceChar && marker.length >= fenceLen;
}

// 依 CommonMark 順序先追蹤程式碼圍欄、引用與縮排區塊，再於有效段落內左至右同步解析 inline code span 與 HTML 註解：
// 既避免圍欄或行內反引號中的字面 `<!--` 吞掉後續合法標記，也擋下註解、引用與程式碼區段內的假標記。
function activeMarkdownLines(body: string, options: { stripQuotesAndIndent?: boolean; stripInlineCode?: boolean } = {}): string[] {
  const workLines = body.split('\n');
  const active: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inHtmlComment = false;

  const isQuoteOrIndent = (line: string) =>
    Boolean(options.stripQuotesAndIndent) && (/^(?: {4}|\t)/.test(line) || line.trimStart().startsWith('>'));

  const isBlockBoundary = (line: string) =>
    IS_BLANK_LINE(line) || isOpeningFence(line) !== null || isQuoteOrIndent(line) || /^ {0,3}<!--/.test(line);

  let idx = 0;
  while (idx < workLines.length) {
    const rawLine = workLines[idx]!;
    if (fenceChar !== null) {
      if (isClosingFence(rawLine, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      active.push('');
      idx++;
      continue;
    }
    let resumedAfterComment = false;
    if (inHtmlComment) {
      const closeIdx = rawLine.indexOf('-->');
      if (closeIdx === -1) {
        active.push('');
        idx++;
        continue;
      }
      inHtmlComment = false;
      workLines[idx] = rawLine.slice(closeIdx + 3);
      resumedAfterComment = true;
    }
    const line = workLines[idx]!;
    if (!resumedAfterComment) {
      const openFence = isOpeningFence(line);
      if (openFence) {
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        active.push('');
        idx++;
        continue;
      }
      if (isQuoteOrIndent(line)) {
        active.push('');
        idx++;
        continue;
      }
      if (/^ {0,3}<!--/.test(line)) {
        inHtmlComment = true;
        workLines[idx] = line.slice(line.indexOf('<!--') + 4);
        continue;
      }
    }
    if (IS_BLANK_LINE(line)) {
      active.push(line);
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
          continue;
        }
        const spanContent = para.slice(runEnd, closeStart);
        const shouldReplaceSpan = spanContent.includes('\n')
          || (Boolean(options.stripInlineCode) && /\*\*Reviewed commit:\*\*/i.test(spanContent))
          || /\*\*Code Review\*\*/i.test(spanContent);
        if (shouldReplaceSpan) {
          // 以置換字元保留非空白佔位與原換行數，防止剝除後把前後殘留文字與獨立 SHA 反引號拼接成假標記。
          out += '\ufffd' + '\n'.repeat((spanContent.match(/\n/g) ?? []).length);
        } else {
          out += para.slice(p, closeStart + tickLen);
        }
        p = closeStart + tickLen;
        continue;
      }
      if (para.startsWith('<!--', p)) {
        const closeComment = para.indexOf('-->', p + 4);
        if (closeComment !== -1) {
          const commentSlice = para.slice(p, closeComment + 3);
          out += '\n'.repeat((commentSlice.match(/\n/g) ?? []).length);
          p = closeComment + 3;
          continue;
        }
        const restOfPara = para.slice(p);
        out += '\n'.repeat((restOfPara.match(/\n/g) ?? []).length);
        inHtmlComment = true;
        break;
      }
      out += para[p]!;
      p++;
    }
    active.push(...out.split('\n'));
    idx = end;
  }
  return active;
}

const REVIEWED_COMMIT_RE = /\*\*Reviewed commit:\*\*[ \t]*(?:\n[ \t]*)?`([0-9a-f]{7,40})`/gi;
// 僅在緊鄰 **Reviewed commit:** 前方的子句尾端出現否定審查完成之語句時才拒絕，
// 避免把 "No review findings."、"Didn't find any issues," 等描述無問題的良性摘要誤判為未完成審查。
const NEGATION_BEFORE_MARKER_RE = /\b(?:not(?:\s+(?:a|an|yet|actually|fully|valid|completed?))?|never(?:\s+(?:completed?|finished|ran|run|reviewed))?|(?:did\s+not|didn't)(?:\s+(?:complete|finish|run|perform|pass|validate|verify|review))?|no(?:\s+(?:review(?:ed)?|valid|completed?))?|without(?:\s+(?:a|any|valid|completing|completed?|finishing|running))?|failed(?:\s+to\s+(?:complete|finish|run|review|validate|verify))?|skip(?:ped)?|incomplete|pending|unreviewed)[\s,:;\-—]*$/i;

// 從原閘門抽出：只認明確且不在註解、引用、程式碼區塊、否定語句或多重衝突聲明中的 commit 證據。
export function reviewedCommit(body: string): string | null {
  if (typeof body !== 'string') return null;
  // GitHub 網頁表單與部分 API 回應會保留配對 CRLF，先正規化為 LF；仍拒絕任何孤立裸 CR（\r）以防行邊界混淆。
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) return null;
  const lines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true });
  const matches: Array<{ sha: string; prefix: string }> = [];
  let start = 0;
  while (start < lines.length) {
    if (IS_BLANK_LINE(lines[start]!)) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < lines.length && !IS_BLANK_LINE(lines[end]!)) end++;
    // 在同一有效段落內允許標籤與下一行 SHA 反引號跨單一軟換行匹配，同時維持空白行與被剝除區塊（空槽位）的段落隔離。
    const para = lines.slice(start, end).join('\n');
    REVIEWED_COMMIT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REVIEWED_COMMIT_RE.exec(para)) !== null) {
      const lineStart = m.index === 0 ? 0 : para.lastIndexOf('\n', m.index - 1) + 1;
      matches.push({ sha: m[1]!.toLowerCase(), prefix: para.slice(lineStart, m.index) });
    }
    start = end;
  }
  if (matches.length !== 1) return null;
  if (NEGATION_BEFORE_MARKER_RE.test(stripInvisible(matches[0]!.prefix))) return null;
  return matches[0]!.sha;
}

const CODEX_SUMMARY_MARKER = '<!-- codex-pull-request-review-summary -->';
const CODEX_SUMMARY_STATE_PATTERN = /^<!-- codex-review-state:v1 (\{[^\n]+\}) -->$/gm;
const CODEX_USAGE_LIMIT_PATTERN = /reached your Codex usage limits/i;

function validIsoTime(value: string | undefined): string | null {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return null;
  // 允許 Codex 既有的微秒補零／格式（如 .467300Z，由鎖定單元測試涵蓋），同時嚴格擋掉曆法進位與 24:00:00。
  const instant = parseIsoInstant(value, { allowSubMsNonZero: true });
  return instant === null ? null : new Date(instant).toISOString();
}

export function isCodexSummary(body: string): boolean {
  if (typeof body !== 'string') return false;
  // 先剝除隱形字元再小寫比對，防止大寫或 ZWSP 拆分 marker 退回寬鬆 reviewedCommit。
  const normalized = stripInvisible(body).toLowerCase();
  return normalized.includes('codex-pull-request-review-summary') || normalized.includes('codex-review-state:');
}

function isValidSecurityReviewBlock(security: unknown, expectedSha: string): boolean {
  if (security === undefined || security === null) return true;
  if (!isPlainObject(security)) return false;
  const allNull = security.commit_sha === null && security.has_any_findings === null
    && security.has_unresolved_findings === null && security.status === null;
  if (allNull) return true;
  return (
    security.status === 'completed'
    && typeof security.commit_sha === 'string'
    && security.commit_sha.toLowerCase() === expectedSha
    && typeof security.has_any_findings === 'boolean'
    && security.has_unresolved_findings === false
  );
}

// 嚴格驗證 Codex v1 結構化摘要與 Code Review 列，未知格式、執行中、仍有未解決意見、安全審查未完或用量受限時一律回傳 null（fail closed）。
export function completedCodexSummary(body: string): { sha: string; at: string } | null {
  if (typeof body !== 'string' || body.includes('\r')) return null;
  if (!body.startsWith(`${CODEX_SUMMARY_MARKER}\n`) || CODEX_USAGE_LIMIT_PATTERN.test(stripInvisible(body))) return null;
  const stripped = stripInvisible(body);
  if (stripped.toLowerCase().split('codex-review-state:').length !== 2) return null;
  const states = [...body.matchAll(new RegExp(CODEX_SUMMARY_STATE_PATTERN, 'gm'))];
  if (states.length !== 1 || states[0]!.index !== CODEX_SUMMARY_MARKER.length + 1) return null;
  let state: unknown;
  // 使用嚴格 JSON 解析拒絕重複鍵（例如 has_unresolved_findings 出現 true 後再被 false 覆蓋）與 own __proto__。
  try { state = parseStrictJson(states[0]![1]!, 'codexState'); } catch { return null; }
  if (!isPlainObject(state) || !isPlainObject(state.code_review)) return null;
  const review = state.code_review;
  if (
    review.status !== 'completed' ||
    typeof review.commit_sha !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(review.commit_sha) ||
    typeof review.has_any_findings !== 'boolean' ||
    review.has_unresolved_findings !== false
  ) return null;
  const fullSha = review.commit_sha.toLowerCase();
  if (!isValidSecurityReviewBlock(state.security_review, fullSha)) return null;
  // 跳過前兩行 marker 後，過濾程式碼圍欄（含未閉合 ~~~/```）與 HTML 註解，避免假表格列被採計。
  const afterHeader = body.split('\n').slice(2).join('\n');
  const rows = activeMarkdownLines(afterHeader).filter((line) => /^\|[^|]*\*\*Code Review\*\*[^|]*\|/.test(line));
  if (rows.length !== 1) return null;
  const cells = rows[0]!.split('|');
  const completed = /^\s*✅ \*\*Completed\*\* <relative-time datetime="([^"]+)">\1<\/relative-time>\s*$/.exec(cells[2] ?? '');
  const shortSha = /^\s*`([0-9a-f]{7,40})`\s*$/i.exec(cells[3] ?? '')?.[1];
  const at = validIsoTime(completed?.[1]);
  if (!at || !shortSha || !fullSha.startsWith(shortSha.toLowerCase())) return null;
  return { sha: fullSha, at };
}

export function codexReviewedCommit(body: string): string | null {
  if (isCodexSummary(body)) return completedCodexSummary(body)?.sha ?? null;
  return reviewedCommit(body);
}

export type StructuredReviewReceiptV1 = {
  schemaVersion: 1;
  provider: string;
  reviewer?: string;
  status: 'completed';
  commit_sha: string;
  unresolved_findings: 0;
  has_unresolved_findings: false;
  has_any_findings?: boolean;
  reviewed_at?: string;
};

export type CompletedStructuredSummary = {
  format: 'codex-v1' | 'reviewlatch-v1';
  provider: string;
  reviewer?: string;
  sha: string;
  at?: string;
};

const BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_RECEIPT_LABEL_LEN = 128;
const REVIEWLATCH_RECEIPT_LINE_RE = /^ {0,3}<!-- reviewlatch-review-state:v1 (\{[^\n]+\}) -->[ \t]*$/;
const VENDOR_SUMMARY_MARKER_RE = /<!--\s*(?:claude(?:[-_ ]code)?[-_ ]review|gemini(?:[-_ ]code[-_ ]assist)?|coderabbit(?:ai)?|pr[-_ ]review[-_ ]summary|code[-_ ]review[-_ ]summary|review[-_ ]state:)/i;
const STRUCTURED_FAILURE_MARKER_RE = /\b(?:in[\s_-]+progress|still[\s_-]+running|incomplete|timed[\s_-]*out|rate[\s_-]+limit(?:ed)?|quota[\s_-]+(?:exceeded|exhausted|reached|limit)|(?:exceeded|exhausted|out\s+of|insufficient)\s+(?:your\s+|the\s+|api\s+)?quota|reached\s+your\s+(?:\S+\s+){0,3}usage\s+limits?|usage[\s_-]+limits?[\s_-]+(?:reached|exceeded|hit)|resource_exhausted|too\s+many\s+requests|review\s+skipped|skipped\s+review|(?:could\s+not|failed\s+to|unable\s+to)\s+(?:complete|finish|review)|review\s+aborted|not\s+completed)\b/i;

function isValidReceiptLabel(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= MAX_RECEIPT_LABEL_LEN
    && !hasInvisibleChars(value)
    && !CONTROL_CHAR_RE.test(value)
  );
}

// 逐字掃描單行內的 inline code span 與 HTML 註解開關，避免 `<!--` 字面量誤啟註解狀態，或 `<!-- a --> <!-- b` 漏判未閉合註解。
function advanceHtmlCommentState(line: string, initiallyInComment: boolean): boolean {
  let inComment = initiallyInComment;
  let i = 0;
  while (i < line.length) {
    if (inComment) {
      const closeIdx = line.indexOf('-->', i);
      if (closeIdx === -1) return true;
      inComment = false;
      i = closeIdx + 3;
      continue;
    }
    if (line[i] === '`') {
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
      i = closeStart === -1 ? runEnd : closeStart + tickLen;
      continue;
    }
    if (line.startsWith('<!--', i)) {
      inComment = true;
      i += 4;
      continue;
    }
    i++;
  }
  return inComment;
}

// 僅抽取落在有效頂層 Markdown 行（非圍欄、非引用、非縮排、非行內程式碼、非外層／巢狀 HTML 註解）內的單一收據行。
function extractSingleReviewLatchReceiptLine(body: string): { line: string; json: string } | null {
  const lines = body.split('\n');
  const candidates: Array<{ line: string; json: string }> = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inHtmlComment = false;

  for (const line of lines) {
    if (fenceChar !== null) {
      if (isClosingFence(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (inHtmlComment) {
      inHtmlComment = advanceHtmlCommentState(line, true);
      continue;
    }
    const openFence = isOpeningFence(line);
    if (openFence) {
      fenceChar = openFence.ch;
      fenceLen = openFence.len;
      continue;
    }
    if (/^(?: {4}|\t)/.test(line) || line.trimStart().startsWith('>')) continue;
    const match = REVIEWLATCH_RECEIPT_LINE_RE.exec(line);
    if (match) {
      // 拒絕夾帶隱形字元或多重 HTML 註解邊界，避免透過 JSON 字串內含 `-->`／`<!--` 破壞註解解析邊界。
      if (hasInvisibleChars(line)) return null;
      if (line.split('<!--').length !== 2 || line.split('-->').length !== 2) return null;
      candidates.push({ line, json: match[1]! });
      continue;
    }
    inHtmlComment = advanceHtmlCommentState(line, false);
  }
  return candidates.length === 1 ? candidates[0]! : null;
}

function hasUnresolvedProseMarker(text: string): boolean {
  if (/\b[1-9]\d*\s+unresolved\b/i.test(text)) return true;
  if (/\bunresolved_findings\s*[:=]\s*(?!0(?![0-9a-zA-Z_.]))\S+/i.test(text)) return true;
  if (/\bhas_unresolved_findings\s*[:=]\s*true\b/i.test(text)) return true;
  if (/\bhas\s+unresolved\b/i.test(text)) return true;
  // 先擷取 `unresolved [noun] [:|=|｜]` 後的實際數值再判定，避免正規表達式在 `\*{0,2}` 與 `s?` 上回溯導致誤判。
  const kvRe = /\bunresolved(?:\s+(?:finding|issue|comment|thread|blocker)s?\b)?[ \t]*\*{0,2}[ \t]*[:=|][ \t]*\*{0,2}[ \t]*([^\s*|]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = kvRe.exec(text)) !== null) {
    const val = m[1]!;
    if (!/^(?:0|none)(?:[,.;:)]|$)/i.test(val) || /^0[0-9a-zA-Z_.]/.test(val)) return true;
  }
  const bareRe = /\bunresolved\s+(?:finding|issue|comment|thread|blocker)s?\b/gi;
  while ((m = bareRe.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 16), m.index);
    const after = text.slice(m.index + m[0]!.length);
    if (/\b(?:no|zero|0|without)\s+$/i.test(before)) continue;
    const afterKv = /^[ \t]*\*{0,2}[ \t]*[:=|][ \t]*\*{0,2}[ \t]*([^\s*|]+)/i.exec(after);
    if (afterKv && /^(?:0|none)(?:[,.;:)]|$)/i.test(afterKv[1]!) && !/^0[0-9a-zA-Z_.]/.test(afterKv[1]!)) continue;
    return true;
  }
  return false;
}

function hasStructuredFailureMarker(text: string): boolean {
  return STRUCTURED_FAILURE_MARKER_RE.test(text) || hasUnresolvedProseMarker(text);
}

export function isReviewLatchSummary(body: string): boolean {
  if (typeof body !== 'string') return false;
  // 先剝除隱形字元再小寫比對，防止大寫或 ZWSP 拆分 marker 躲過失效覆寫或退回 APPROVAL／寬鬆比對。
  return stripInvisible(body).toLowerCase().includes('reviewlatch-review-state:');
}

// 嚴格驗證可攜式 ReviewLatch v1 審查收據：要求單一頂層收據註解、嚴格 JSON、零未解意見、可見 commit 標記與無額度/未完警告。
export function completedReviewLatchSummary(body: string): StructuredReviewReceiptV1 | null {
  if (typeof body !== 'string' || body.includes('\r')) return null;
  // 拒絕任何雙向排版控制字元，避免視覺反轉偽造審查結論或 commit SHA。
  if (BIDI_CONTROL_RE.test(body)) return null;
  if (isCodexSummary(body)) return null;
  const stripped = stripInvisible(body);
  if (stripped.toLowerCase().split('reviewlatch-review-state:').length !== 2) return null;

  const candidate = extractSingleReviewLatchReceiptLine(body);
  if (!candidate) return null;

  let parsed: unknown;
  // 交由 parseStrictJson 拒絕重複 JSON 鍵與 own __proto__，防止後寫欄位覆寫 unresolved_findings 或狀態。
  try { parsed = parseStrictJson(candidate.json, 'reviewlatchState'); } catch { return null; }
  if (!isPlainObject(parsed)) return null;

  const allowedKeys = [
    'schemaVersion',
    'provider',
    'reviewer',
    'status',
    'commit_sha',
    'unresolved_findings',
    'has_unresolved_findings',
    'has_any_findings',
    'reviewed_at',
  ] as const;
  const ownNames = Object.getOwnPropertyNames(parsed);
  if (Object.hasOwn(parsed, '__proto__') || ownNames.some((k) => !(allowedKeys as readonly string[]).includes(k))) {
    return null;
  }

  if (parsed.schemaVersion !== 1) return null;
  if (!isValidReceiptLabel(parsed.provider)) return null;
  if (parsed.reviewer !== undefined && !isValidReceiptLabel(parsed.reviewer)) return null;
  if (parsed.status !== 'completed') return null;
  if (typeof parsed.commit_sha !== 'string' || !/^[0-9a-f]{40}$/i.test(parsed.commit_sha)) return null;
  const fullSha = parsed.commit_sha.toLowerCase();

  const hasUnresolvedCount = parsed.unresolved_findings !== undefined;
  const hasUnresolvedFlag = parsed.has_unresolved_findings !== undefined;
  if (!hasUnresolvedCount && !hasUnresolvedFlag) return null;
  if (hasUnresolvedCount && (typeof parsed.unresolved_findings !== 'number' || !Number.isSafeInteger(parsed.unresolved_findings) || parsed.unresolved_findings !== 0)) {
    return null;
  }
  if (hasUnresolvedFlag && parsed.has_unresolved_findings !== false) return null;
  if (parsed.has_any_findings !== undefined && typeof parsed.has_any_findings !== 'boolean') return null;

  let reviewedAt: string | undefined;
  if (parsed.reviewed_at !== undefined) {
    if (typeof parsed.reviewed_at !== 'string') return null;
    const validAt = validIsoTime(parsed.reviewed_at);
    if (!validAt) return null;
    reviewedAt = validAt;
  }

  const visibleCommit = reviewedCommit(body);
  if (!visibleCommit || !fullSha.startsWith(visibleCommit)) return null;
  // 檢查可見 commit 標記行本身不含隱形字元，防止行尾或前綴藏匿混淆字元。
  const rawActiveCommitLines = activeMarkdownLines(body, { stripQuotesAndIndent: true, stripInlineCode: true });
  for (let i = 0; i < rawActiveCommitLines.length; i++) {
    if (/\*\*Reviewed commit:\*\*/i.test(rawActiveCommitLines[i]!)) {
      if (hasInvisibleChars(rawActiveCommitLines[i]!)) return null;
      if (rawActiveCommitLines[i + 1] && /`[0-9a-f]{7,40}`/i.test(rawActiveCommitLines[i + 1]!) && hasInvisibleChars(rawActiveCommitLines[i + 1]!)) {
        return null;
      }
    }
  }

  // 檢查有效正文（排除圍欄程式碼與 HTML 註解，保留引用區塊與一般文字）不含速率限制、額度耗盡、未完成或未解意見警示。
  const activeProse = activeMarkdownLines(stripped).join('\n');
  if (hasStructuredFailureMarker(activeProse)) return null;

  return {
    schemaVersion: 1,
    provider: parsed.provider,
    ...(parsed.reviewer !== undefined ? { reviewer: parsed.reviewer } : {}),
    status: 'completed',
    commit_sha: fullSha,
    unresolved_findings: 0,
    has_unresolved_findings: false,
    ...(parsed.has_any_findings !== undefined ? { has_any_findings: parsed.has_any_findings } : {}),
    ...(reviewedAt !== undefined ? { reviewed_at: reviewedAt } : {}),
  };
}

export function isStructuredSummary(body: string): boolean {
  if (typeof body !== 'string') return false;
  if (isCodexSummary(body) || isReviewLatchSummary(body)) return true;
  const normalized = stripInvisible(body);
  if (!VENDOR_SUMMARY_MARKER_RE.test(normalized)) return false;
  // 其他已知審查機器人摘要標記若夾帶未完成／額度／速率限制／未解意見或未知 review-state: 欄位，亦須視為異常結構化摘要（fail closed）。
  return /review[-_ ]state:/i.test(normalized) || hasStructuredFailureMarker(normalized);
}

export function completedStructuredSummary(body: string): CompletedStructuredSummary | null {
  if (typeof body !== 'string') return null;
  if (isCodexSummary(body)) {
    if (isReviewLatchSummary(body)) return null;
    const codex = completedCodexSummary(body);
    return codex ? { format: 'codex-v1', provider: 'codex', sha: codex.sha, at: codex.at } : null;
  }
  if (isReviewLatchSummary(body)) {
    const receipt = completedReviewLatchSummary(body);
    if (!receipt) return null;
    return {
      format: 'reviewlatch-v1',
      provider: receipt.provider,
      ...(receipt.reviewer !== undefined ? { reviewer: receipt.reviewer } : {}),
      sha: receipt.commit_sha,
      ...(receipt.reviewed_at !== undefined ? { at: receipt.reviewed_at } : {}),
    };
  }
  return null;
}

export function structuredReviewedCommit(body: string): string | null {
  return completedStructuredSummary(body)?.sha ?? null;
}

export function classifyReviewForPolicy(
  review: Review,
  kind: Policy['review']['kind'],
): { isInvalidSummary: boolean; verifiedCommit: string | null } {
  if (kind === 'approval') return { isInvalidSummary: false, verifiedCommit: null };
  if (kind === 'codex') {
    const isCodexSum = isCodexSummary(review.body);
    const codexSha = isCodexSum ? completedCodexSummary(review.body)?.sha ?? null : null;
    const isInvalidSummary = isCodexSum && codexSha === null;
    const verifiedCommit = isCodexSum ? codexSha : reviewedCommit(review.body);
    return { isInvalidSummary, verifiedCommit };
  }
  // structured 模式絕不退回寬鬆 reviewedCommit()，且摘要宣告的 commit_sha 必須與 GitHub review.commit 完全一致。
  const isStructuredSum = isStructuredSummary(review.body);
  const summary = isStructuredSum ? completedStructuredSummary(review.body) : null;
  const matchesReviewCommit = summary !== null && summary.sha === review.commit;
  return {
    isInvalidSummary: isStructuredSum && !matchesReviewCommit,
    verifiedCommit: matchesReviewCommit ? summary.sha : null,
  };
}

export function reviewTimeInstant(value: string): number {
  const parsed = parseIsoInstant(value, { allowSubMsNonZero: true });
  return parsed === null ? Number.NaN : parsed;
}
export function reviewTiePriority(state: string, isInvalidCodex: boolean): number {
  // 同時刻衝突必須 fail closed：CHANGES_REQUESTED > DISMISSED > 無效 Codex 摘要 > APPROVED。
  if (state === 'CHANGES_REQUESTED') return 4;
  if (state === 'DISMISSED') return 3;
  if (isInvalidCodex) return 2;
  if (state === 'APPROVED') return 1;
  return 0;
}

export function currentReviewers(snapshot: Snapshot, policy: Policy): string[] {
  const trusted = new Set(policy.review.logins);
  const authorNorm = hasInvisibleChars(snapshot.author) ? null : snapshot.author.trim().toLowerCase();
  const baseChangeInstant = snapshot.lastBaseChange ? reviewTimeInstant(snapshot.lastBaseChange) : null;
  const latest = new Map<string, { review: Review; instant: number; priority: number; isInvalidSummary: boolean; verifiedCommit: string | null }>();
  for (const r of snapshot.reviews) {
    // 非 ASCII 帳號（如 Kelvin 符號）不可折疊成 ASCII 政策帳號。
    if (!ASCII_LOGIN_RE.test(r.login)) continue;
    const login = r.login.toLowerCase();
    if (!trusted.has(login) || authorNorm === null || login === authorNorm) continue;
    const instant = reviewTimeInstant(r.at);
    if (!Number.isFinite(instant)) continue;
    const { isInvalidSummary, verifiedCommit } = classifyReviewForPolicy(r, policy.review.kind);
    // 一般 COMMENTED 不撤銷人工 approval；但在 codex／structured 模式下，未完成／異常的結構化摘要必須覆寫舊的乾淨證據。
    if (r.state === 'COMMENTED' && (policy.review.kind === 'approval' || (!isInvalidSummary && !verifiedCommit))) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(r.state)) continue;
    const priority = reviewTiePriority(r.state, isInvalidSummary);
    const prev = latest.get(login);
    if (!prev || instant > prev.instant || (instant === prev.instant && priority >= prev.priority)) {
      latest.set(login, { review: r, instant, priority, isInvalidSummary, verifiedCommit });
    }
  }
  return [...latest.entries()].filter(([, entry]) => {
    const r = entry.review;
    if (r.commit !== snapshot.head) return false;
    if (baseChangeInstant !== null && (!Number.isFinite(baseChangeInstant) || entry.instant <= baseChangeInstant)) return false;
    if (policy.review.kind === 'approval') return r.state === 'APPROVED';
    if (policy.review.kind === 'codex') {
      return ['APPROVED', 'COMMENTED'].includes(r.state) && Boolean(entry.verifiedCommit && snapshot.head.startsWith(entry.verifiedCommit));
    }
    if (r.state === 'APPROVED') return !entry.isInvalidSummary;
    return r.state === 'COMMENTED' && !entry.isInvalidSummary && entry.verifiedCommit === snapshot.head;
  }).map(([login]) => login).sort();
}
export function evaluate(snapshot: Snapshot, policy: Policy, options: { releaseAuthorized?: boolean; purpose?: 'merge' | 'review' } = {}): Decision {
  const reasons: Reason[] = [];
  const add = (code: ReasonCode, detail?: string) => reasons.push(detail ? { code, detail } : { code });
  const merging = options.purpose !== 'review';
  const stateReasons = inspectPrState(snapshot, { baseBranches: policy.baseBranches, purpose: options.purpose });
  reasons.push(...stateReasons.filter((r) => r.code !== 'mergeable' && r.code !== 'mergeState'));
  if (merging && policy.releaseBranches.includes(snapshot.baseBranch) && options.releaseAuthorized !== true) add('release', snapshot.baseBranch);
  // review status 若等待自己的 required check 變綠會形成死結；合併命令才檢查完整 CI／GitHub 狀態。
  reasons.push(...stateReasons.filter((r) => r.code === 'mergeable' || r.code === 'mergeState'));
  for (const required of merging ? policy.requiredChecks : []) {
    const found = snapshot.checks.filter((c) => c.name === required.name && (required.appId === null || required.appId === c.appId));
    if (!found.length) add('checkMissing', required.name);
    // skipped／neutral／未知都不代表必要測試成功；同名結果不一致也不猜。
    else if (found.some((c) => c.state !== 'SUCCESS')) add('checkFailed', required.name);
  }
  const latest = new Map<string, { state: string; instant: number; priority: number }>();
  for (const r of snapshot.reviews) {
    // 只有明確的大寫狀態可推進審查狀態機；PENDING、小寫 pending 或未知狀態絕不可清除 CHANGES_REQUESTED。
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
  if ([...latest.values()].some((r) => r.state === 'CHANGES_REQUESTED')) add('changesRequested');
  const reviewers = currentReviewers(snapshot, policy);
  if (reviewers.length < policy.review.minimum) add('reviewMissing');
  const unresolved = snapshot.threads.filter((t) => !t.resolved);
  reasons.push(...inspectThreads(unresolved.length, true));
  // 第一版不自動改別張 PR 的 base，避免合併刪分支時關閉下游 PR。
  if (merging && snapshot.dependents.length) add('dependents', snapshot.dependents.join(', '));
  return { ready: reasons.length === 0, reasons, reviewers };
}

export function sameRevision(a: Snapshot, b: Snapshot): boolean {
  return a.repository.toLowerCase() === b.repository.toLowerCase() && a.number === b.number &&
    a.head === b.head && a.base === b.base && a.baseBranch === b.baseBranch &&
    a.headBranch === b.headBranch && a.lastBaseChange === b.lastBaseChange;
}
