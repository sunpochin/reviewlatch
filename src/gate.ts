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

// 依 CommonMark § 2.4：緊鄰於奇數個反斜線後的字元屬於跳脫字元，不啟動程式碼片段或 HTML 註解。
function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

function advanceColumns(text: string, startCol = 0): number {
  let col = startCol;
  for (let i = 0; i < text.length; i++) {
    col += text[i] === '\t' ? 4 - (col % 4) : 1;
  }
  return col;
}

function leadingIndentColumns(line: string, startCol = 0): { cols: number; contentIndex: number } {
  let cols = startCol;
  let i = 0;
  while (i < line.length) {
    if (line[i] === ' ') { cols += 1; i++; }
    else if (line[i] === '\t') { cols += 4 - (cols % 4); i++; }
    else break;
  }
  return { cols, contentIndex: i };
}

function isOpeningFence(rawLine: string): { ch: '`' | '~'; len: number; minContentCol: number; maxCloseIndent: number } | null {
  const top = leadingIndentColumns(rawLine);
  if (top.cols <= 3) {
    const m = /^(`{3,}|~{3,})(.*)$/.exec(rawLine.slice(top.contentIndex));
    if (m) {
      const marker = m[1]!;
      const rest = m[2]!;
      const ch = marker[0] as '`' | '~';
      // 依 CommonMark § 4.5：反引號圍欄的 info string 不可含反引號（否則屬於同行的多反引號 inline code span）。
      if (ch === '`' && rest.includes('`')) return null;
      return { ch, len: marker.length, minContentCol: 0, maxCloseIndent: 3 };
    }
  }
  // 依 CommonMark § 5.2：清單標記後僅 1–4 欄空白內可啟動圍欄；5 欄以上屬於縮排程式碼區塊而非圍欄。
  let rest = rawLine;
  let baseCol = 0;
  let listMatched = false;
  while (true) {
    const ind = leadingIndentColumns(rest, baseCol);
    if (ind.cols - baseCol > 3) break;
    const afterInd = rest.slice(ind.contentIndex);
    const markerMatch = /^([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(afterInd);
    if (!markerMatch) break;
    const markerEndCol = ind.cols + markerMatch[1]!.length;
    const afterWsCol = advanceColumns(markerMatch[2]!, markerEndCol);
    const wsCols = afterWsCol - markerEndCol;
    if (wsCols < 1 || wsCols > 4) break;
    listMatched = true;
    baseCol = afterWsCol;
    rest = markerMatch[3]!;
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(rest);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2]!;
      const ch = marker[0] as '`' | '~';
      if (ch === '`' && info.includes('`')) return null;
      return { ch, len: marker.length, minContentCol: baseCol, maxCloseIndent: baseCol + 3 };
    }
  }
  void listMatched;
  return null;
}

function isClosingFence(rawLine: string, fenceChar: '`' | '~', fenceLen: number, maxCloseIndent = 3): boolean {
  const { cols, contentIndex } = leadingIndentColumns(rawLine);
  if (cols > maxCloseIndent) return false;
  const m = /^(`{3,}|~{3,})[ \t]*$/.exec(rawLine.slice(contentIndex));
  if (!m) return false;
  const marker = m[1]!;
  return marker[0] === fenceChar && marker.length >= fenceLen;
}

const RAW_HTML_TYPE1_OPEN_RE = /^ {0,3}<(pre|script|style|textarea)(?=[\t >]|$)/i;
const RAW_HTML_TYPE6_OPEN_RE = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\t />]|$)/i;
const RAW_HTML_TYPE7_OPEN_RE = /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;

type RawHtmlBlockState =
  | { kind: 'type1'; closeRe: RegExp }
  | { kind: 'marker'; closeRe: RegExp }
  | { kind: 'blank' };

function detectRawHtmlBlockStart(line: string): RawHtmlBlockState | null {
  const type1 = RAW_HTML_TYPE1_OPEN_RE.exec(line);
  if (type1) {
    const closeRe = new RegExp(`</${type1[1]!}>`, 'i');
    return closeRe.test(line) ? null : { kind: 'type1', closeRe };
  }
  if (/^ {0,3}<\?/.test(line)) return /\?>/.test(line) ? null : { kind: 'marker', closeRe: /\?>/ };
  if (/^ {0,3}<![A-Z]/.test(line)) return />/.test(line) ? null : { kind: 'marker', closeRe: />/ };
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return /\]\]>/.test(line) ? null : { kind: 'marker', closeRe: /\]\]>/ };
  if (RAW_HTML_TYPE6_OPEN_RE.test(line) || RAW_HTML_TYPE7_OPEN_RE.test(line)) {
    return { kind: 'blank' };
  }
  return null;
}

function isSameLineRawHtmlBlock(line: string): boolean {
  const type1 = RAW_HTML_TYPE1_OPEN_RE.exec(line);
  if (type1) return new RegExp(`</${type1[1]!}>`, 'i').test(line);
  if (/^ {0,3}<\?/.test(line)) return /\?>/.test(line);
  if (/^ {0,3}<![A-Z]/.test(line)) return />/.test(line);
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return /\]\]>/.test(line);
  return false;
}

const HTML_CONTAINER_TAGS = ['pre', 'code', 'details', 'script', 'style', 'textarea'] as const;
type HtmlContainerTag = (typeof HTML_CONTAINER_TAGS)[number];
type HtmlContainerScannerState = {
  depths: Record<HtmlContainerTag, number>;
  pendingOpenTag: HtmlContainerTag | null;
  pendingOpenQuote: '"' | "'" | null;
};

function createHtmlContainerScannerState(): HtmlContainerScannerState {
  return {
    depths: { pre: 0, code: 0, details: 0, script: 0, style: 0, textarea: 0 },
    pendingOpenTag: null,
    pendingOpenQuote: null,
  };
}

function findHtmlCommentClose(text: string, fromIndex: number, allowAbruptClose: boolean): { index: number; len: number } | null {
  const stdIdx = text.indexOf('-->', fromIndex);
  if (!allowAbruptClose) return stdIdx === -1 ? null : { index: stdIdx, len: 3 };
  const bangIdx = text.indexOf('--!>', fromIndex);
  if (stdIdx === -1 && bangIdx === -1) return null;
  if (stdIdx !== -1 && (bangIdx === -1 || stdIdx <= bangIdx)) return { index: stdIdx, len: 3 };
  return { index: bangIdx, len: 4 };
}

function scanHtmlTagEnd(text: string, startIndex: number, initialQuote: '"' | "'" | null): { endIndex: number; quote: '"' | "'" | null } {
  let quote = initialQuote;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return { endIndex: i, quote: null };
  }
  return { endIndex: -1, quote };
}

function stripCommentsAndInlineCode(
  line: string,
  initiallyInComment: boolean,
  isMarkdownContext: boolean,
  allowAbruptClose: boolean,
): { activeText: string; inComment: boolean } {
  let out = '';
  let inComment = initiallyInComment;
  let i = 0;
  while (i < line.length) {
    if (inComment) {
      const close = findHtmlCommentClose(line, i, allowAbruptClose);
      if (!close) return { activeText: out, inComment: true };
      inComment = false;
      i = close.index + close.len;
      continue;
    }
    if (isMarkdownContext && line[i] === '`' && !isEscapedAt(line, i)) {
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
      if (closeStart !== -1) {
        i = closeStart + tickLen;
        continue;
      }
      out += line.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (line.startsWith('<!--', i) && (!isMarkdownContext || !isEscapedAt(line, i))) {
      if (allowAbruptClose && (line.startsWith('<!-->', i) || line.startsWith('<!--->', i))) {
        i += line.startsWith('<!--->', i) ? 6 : 5;
        continue;
      }
      const close = findHtmlCommentClose(line, i + 4, allowAbruptClose);
      if (!close) return { activeText: out, inComment: true };
      i = close.index + close.len;
      continue;
    }
    // 跳過一般 HTML 標籤內的引號屬性值（如 `<span title="<!--">`），避免屬性中的 `<!--` 誤啟註解狀態。
    if (line[i] === '<' && i + 1 < line.length && /[A-Za-z/]/.test(line[i + 1]!)) {
      const tagScan = scanHtmlTagEnd(line, i + 1, null);
      if (tagScan.endIndex !== -1) {
        out += line.slice(i, tagScan.endIndex + 1);
        i = tagScan.endIndex + 1;
        continue;
      }
    }
    out += line[i]!;
    i++;
  }
  return { activeText: out, inComment };
}

function scanHtmlContainers(text: string, state: HtmlContainerScannerState): void {
  let i = 0;
  while (i < text.length) {
    if (state.pendingOpenTag !== null) {
      const scan = scanHtmlTagEnd(text, i, state.pendingOpenQuote);
      if (scan.endIndex === -1) {
        state.pendingOpenQuote = scan.quote;
        return;
      }
      // 非 void 容器標籤（pre/code/details/script/style/textarea）依 HTML5 規範忽略自閉合斜線 `/>`。
      state.depths[state.pendingOpenTag]++;
      state.pendingOpenTag = null;
      state.pendingOpenQuote = null;
      i = scan.endIndex + 1;
      continue;
    }
    const lt = text.indexOf('<', i);
    if (lt === -1) return;
    const tagMatch = /^<(\/?)(pre|code|details|script|style|textarea)(?=[\t />]|$)/i.exec(text.slice(lt));
    if (!tagMatch) {
      i = lt + 1;
      continue;
    }
    const isClose = tagMatch[1] === '/';
    const tag = tagMatch[2]!.toLowerCase() as HtmlContainerTag;
    const afterName = lt + tagMatch[0]!.length;
    const scan = scanHtmlTagEnd(text, afterName, null);
    if (scan.endIndex === -1) {
      if (!isClose) {
        state.pendingOpenTag = tag;
        state.pendingOpenQuote = scan.quote;
      }
      return;
    }
    if (isClose) {
      state.depths[tag] = Math.max(0, state.depths[tag] - 1);
    } else {
      state.depths[tag]++;
    }
    i = scan.endIndex + 1;
  }
}

function hasOpenHtmlContainer(state: HtmlContainerScannerState): boolean {
  return state.pendingOpenTag !== null || HTML_CONTAINER_TAGS.some((tag) => state.depths[tag] > 0);
}

// 依 CommonMark 順序先追蹤程式碼圍欄、引用與縮排區塊，再於有效段落內左至右同步解析 inline code span 與 HTML 註解：
// 既避免圍欄或行內反引號中的字面 `<!--` 吞掉後續合法標記，也擋下註解、引用與程式碼區段內的假標記。
function activeMarkdownLines(
  body: string,
  options: {
    stripQuotesAndIndent?: boolean;
    stripInlineCode?: boolean;
    stripRawHtmlType1?: boolean;
    stripHtmlContainers?: boolean;
    allowAbruptHtmlCommentClose?: boolean;
  } = {},
): string[] {
  const workLines = body.split('\n');
  const active: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceMinContentCol = 0;
  let fenceMaxCloseIndent = 3;
  let inHtmlComment = false;
  let rawHtmlType1CloseRe: RegExp | null = null;
  const containerState = createHtmlContainerScannerState();
  const allowAbrupt = Boolean(options.allowAbruptHtmlCommentClose);

  const isQuoteOrIndent = (line: string) =>
    Boolean(options.stripQuotesAndIndent) && (/^(?: {4}|\t)/.test(line) || line.trimStart().startsWith('>'));

  const isBlockBoundary = (line: string) =>
    IS_BLANK_LINE(line)
    || isOpeningFence(line) !== null
    || isQuoteOrIndent(line)
    || /^ {0,3}<!--/.test(line)
    || (Boolean(options.stripRawHtmlType1) && RAW_HTML_TYPE1_OPEN_RE.test(line));

  let idx = 0;
  while (idx < workLines.length) {
    const rawLine = workLines[idx]!;
    if (fenceChar !== null) {
      if (isClosingFence(rawLine, fenceChar, fenceLen, fenceMaxCloseIndent)) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        active.push('');
        idx++;
        continue;
      }
      if (fenceMinContentCol > 0 && !IS_BLANK_LINE(rawLine) && leadingIndentColumns(rawLine).cols < fenceMinContentCol) {
        // 依 CommonMark §5.2：清單內圍欄不可懶惰延續，縮排低於內容欄時圍欄已在前一行結束，必須正常解析本行。
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
      } else {
        active.push('');
        idx++;
        continue;
      }
    }
    if (rawHtmlType1CloseRe !== null) {
      const sanitized = stripCommentsAndInlineCode(rawLine, false, false, allowAbrupt).activeText;
      if (rawHtmlType1CloseRe.test(sanitized)) {
        rawHtmlType1CloseRe = null;
      }
      active.push('');
      idx++;
      continue;
    }
    let resumedAfterComment = false;
    if (inHtmlComment) {
      const close = findHtmlCommentClose(rawLine, 0, allowAbrupt);
      if (!close) {
        active.push('');
        idx++;
        continue;
      }
      inHtmlComment = false;
      workLines[idx] = rawLine.slice(close.index + close.len);
      resumedAfterComment = true;
    }
    const line = workLines[idx]!;
    if (!resumedAfterComment) {
      const openFence = isOpeningFence(line);
      if (openFence) {
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        fenceMinContentCol = openFence.minContentCol;
        fenceMaxCloseIndent = openFence.maxCloseIndent;
        active.push('');
        idx++;
        continue;
      }
      if (options.stripRawHtmlType1) {
        const type1 = RAW_HTML_TYPE1_OPEN_RE.exec(line);
        if (type1) {
          const closeRe = new RegExp(`</${type1[1]!}>`, 'i');
          const afterTag = line.slice(type1[0]!.length);
          if (!closeRe.test(afterTag)) {
            rawHtmlType1CloseRe = closeRe;
          }
          active.push('');
          idx++;
          continue;
        }
      }
      if (isQuoteOrIndent(line)) {
        active.push('');
        idx++;
        continue;
      }
      if (/^ {0,3}<!--/.test(line)) {
        const openIdx = line.indexOf('<!--');
        if (allowAbrupt && (line.startsWith('<!-->', openIdx) || line.startsWith('<!--->', openIdx))) {
          workLines[idx] = line.slice(openIdx + (line.startsWith('<!--->', openIdx) ? 6 : 5));
          resumedAfterComment = true;
        } else {
          inHtmlComment = true;
          workLines[idx] = line.slice(openIdx + 4);
          continue;
        }
      }
    }
    if (IS_BLANK_LINE(workLines[idx]!)) {
      active.push(workLines[idx]!);
      idx++;
      continue;
    }
    let end = idx + 1;
    while (end < workLines.length && !isBlockBoundary(workLines[end]!)) end++;
    const para = workLines.slice(idx, end).join('\n');
    let out = '';
    let p = 0;
    while (p < para.length) {
      if (para[p] === '`' && !isEscapedAt(para, p)) {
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
      if (para.startsWith('<!--', p) && !isEscapedAt(para, p)) {
        if (allowAbrupt && (para.startsWith('<!-->', p) || para.startsWith('<!--->', p))) {
          p += para.startsWith('<!--->', p) ? 6 : 5;
          continue;
        }
        const close = findHtmlCommentClose(para, p + 4, allowAbrupt);
        if (close !== null) {
          const commentSlice = para.slice(p, close.index + close.len);
          out += '\n'.repeat((commentSlice.match(/\n/g) ?? []).length);
          p = close.index + close.len;
          continue;
        }
        const restOfPara = para.slice(p);
        out += '\n'.repeat((restOfPara.match(/\n/g) ?? []).length);
        inHtmlComment = true;
        break;
      }
      if (para[p] === '<' && p + 1 < para.length && /[A-Za-z/]/.test(para[p + 1]!)) {
        const tagScan = scanHtmlTagEnd(para, p + 1, null);
        if (tagScan.endIndex !== -1) {
          out += para.slice(p, tagScan.endIndex + 1);
          p = tagScan.endIndex + 1;
          continue;
        }
      }
      out += para[p]!;
      p++;
    }
    if (options.stripHtmlContainers) {
      const outLines = out.split('\n');
      for (const outLine of outLines) {
        const wasOpen = hasOpenHtmlContainer(containerState);
        const sanitized = stripCommentsAndInlineCode(outLine, false, true, allowAbrupt).activeText;
        scanHtmlContainers(sanitized, containerState);
        const isOpen = hasOpenHtmlContainer(containerState);
        active.push(wasOpen || isOpen ? '' : outLine);
      }
    } else {
      active.push(...out.split('\n'));
    }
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
  const lines = activeMarkdownLines(normalized, {
    stripQuotesAndIndent: true,
    stripInlineCode: true,
    stripRawHtmlType1: true,
  });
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
  const rows = activeMarkdownLines(afterHeader, { stripRawHtmlType1: true }).filter((line) => /^\|[^|]*\*\*Code Review\*\*[^|]*\|/.test(line));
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
// 嚴格錨定第 0 欄，避免清單項目縮排或巢狀區塊內的範例收據被當作頂層收據。
const REVIEWLATCH_RECEIPT_LINE_RE = /^<!-- reviewlatch-review-state:v1 (\{[^\n]+\}) -->[ \t]*$/;
const VENDOR_MARKER_TEXT_RE = /\b(?:claude(?:[-_ ]code)?[-_ ]review|gemini(?:[-_ ]code[-_ ]assist)?|coderabbit(?:\.ai|ai)?|pr[-_ ]review[-_ ]summary|code[-_ ]review[-_ ]summary)|review[-_ ]state:/i;
const STRUCTURED_FAILURE_MARKER_RE = /\b(?:in[\s_-]+progress|still[\s_-]+running|incomplete|timed[\s_-]*out|timeout|rate[\s_-]+limit(?:ed)?|(?:paused|throttled|blocked|failed|skipped|aborted|delayed|stopped)\s+(?:due\s+to|by|because\s+of)\s+rate[\s_-]+limit(?:ed|ing)?|quota[\s_-]+(?:exceeded|exhausted|reached|limit)|quota\s+(?:has\s+been\s+|was\s+|is\s+)?(?:exceeded|exhausted|reached|hit)|(?:exceeded|exhausted|out\s+of|insufficient)\s+(?:your\s+|the\s+|api\s+)?quota|reached\s+your\s+(?:\S+\s+){0,3}usage\s+limits?|usage[\s_-]+limits?[\s_-]+(?:reached|exceeded|hit)|resource_exhausted|too\s+many\s+requests|review\s+(?:was\s+|has\s+been\s+|is\s+)?(?:failed|aborted|skipped)|(?:failed|aborted|skipped)\s+review|(?:could\s+not|failed\s+to|unable\s+to)\s+(?:be\s+)?(?:complete|completed|finish|finished|review|reviewed)|not\s+completed)\b/i;

function findRawCloseAfterComments(line: string, closeRe: RegExp): number {
  let i = 0;
  while (i < line.length) {
    if (line.startsWith('<!--', i)) {
      const end = line.indexOf('-->', i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const m = closeRe.exec(line.slice(i));
    if (!m) return -1;
    const matchStart = i + m.index;
    const commentBefore = line.indexOf('<!--', i);
    if (commentBefore !== -1 && commentBefore < matchStart) {
      i = commentBefore;
      continue;
    }
    return matchStart + m[0]!.length;
  }
  const tailMatch = closeRe.exec(line.slice(i));
  return tailMatch ? i + tailMatch.index + tailMatch[0]!.length : -1;
}

function hasVendorSummaryComment(text: string): boolean {
  let idx = 0;
  while (idx < text.length) {
    const start = text.indexOf('<!--', idx);
    if (start === -1) return false;
    const end = text.indexOf('-->', start + 4);
    const slice = end === -1 ? text.slice(start) : text.slice(start, end + 3);
    if (VENDOR_MARKER_TEXT_RE.test(slice)) return true;
    if (end === -1) return false;
    idx = end + 3;
  }
  return false;
}

function isValidReceiptLabel(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= MAX_RECEIPT_LABEL_LEN
    && !hasInvisibleChars(value)
    && !CONTROL_CHAR_RE.test(value)
  );
}

// 僅抽取落在有效頂層 Markdown 行（非圍欄、非引用、非縮排、非原始 HTML 區塊、非行內程式碼、非外層／巢狀 HTML 註解）內的單一收據行。
function extractSingleReviewLatchReceiptLine(body: string): { line: string; json: string } | null {
  const lines = body.split('\n');
  const candidates: Array<{ line: string; json: string }> = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceMinContentCol = 0;
  let fenceMaxCloseIndent = 3;
  let inHtmlComment = false;
  let rawHtmlBlock: RawHtmlBlockState | null = null;
  const containerState = createHtmlContainerScannerState();

  for (const rawLine of lines) {
    if (fenceChar !== null) {
      if (isClosingFence(rawLine, fenceChar, fenceLen, fenceMaxCloseIndent)) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        continue;
      }
      if (fenceMinContentCol > 0 && !IS_BLANK_LINE(rawLine) && leadingIndentColumns(rawLine).cols < fenceMinContentCol) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
      } else {
        continue;
      }
    }

    let cur = rawLine;
    let resumed = false;
    while (true) {
      if (rawHtmlBlock !== null) {
        if (rawHtmlBlock.kind === 'blank') {
          if (IS_BLANK_LINE(cur)) {
            rawHtmlBlock = null;
            break;
          }
          const commentResult = stripCommentsAndInlineCode(cur, inHtmlComment, false, false);
          inHtmlComment = commentResult.inComment;
          scanHtmlContainers(commentResult.activeText, containerState);
          break;
        }
        // 在 Type 1 區塊內先剔除同行 `<!-- ... -->` 註解，避免 `<!-- </pre> -->` 提前關閉 `<pre>`。
        const sanitizedForClose = rawHtmlBlock.kind === 'type1'
          ? stripCommentsAndInlineCode(cur, false, false, false).activeText
          : cur;
        const closeMatch = rawHtmlBlock.closeRe.exec(sanitizedForClose);
        if (!closeMatch) {
          scanHtmlContainers(sanitizedForClose, containerState);
          break;
        }
        const upToClose = sanitizedForClose.slice(0, closeMatch.index + closeMatch[0]!.length);
        scanHtmlContainers(upToClose, containerState);
        const closeEndInCur = rawHtmlBlock.kind === 'type1'
          ? findRawCloseAfterComments(cur, rawHtmlBlock.closeRe)
          : closeMatch.index + closeMatch[0]!.length;
        rawHtmlBlock = null;
        cur = closeEndInCur === -1 ? '' : cur.slice(closeEndInCur);
        if (!cur) break;
        resumed = true;
        continue;
      }

      if (inHtmlComment) {
        const closeIdx = cur.indexOf('-->');
        if (closeIdx === -1) break;
        inHtmlComment = false;
        cur = cur.slice(closeIdx + 3);
        if (!cur) break;
        resumed = true;
        continue;
      }

      if (!resumed) {
        const openFence = isOpeningFence(cur);
        if (openFence) {
          fenceChar = openFence.ch;
          fenceLen = openFence.len;
          fenceMinContentCol = openFence.minContentCol;
          fenceMaxCloseIndent = openFence.maxCloseIndent;
          break;
        }
        if (/^(?: {4}|\t)/.test(cur) || cur.trimStart().startsWith('>')) break;
        if (!hasOpenHtmlContainer(containerState)) {
          const match = REVIEWLATCH_RECEIPT_LINE_RE.exec(cur);
          if (match) {
            // 拒絕夾帶隱形字元或多重 HTML 註解邊界，避免透過 JSON 字串內含 `-->`／`<!--` 破壞註解解析邊界。
            if (hasInvisibleChars(cur)) return null;
            if (cur.split('<!--').length !== 2 || cur.split('-->').length !== 2) return null;
            candidates.push({ line: cur, json: match[1]! });
            break;
          }
        }
      }

      const startedRawHtml = detectRawHtmlBlockStart(cur);
      const commentResult = stripCommentsAndInlineCode(cur, false, true, false);
      inHtmlComment = commentResult.inComment;
      scanHtmlContainers(commentResult.activeText, containerState);
      if (startedRawHtml) {
        rawHtmlBlock = startedRawHtml;
      }
      break;
    }
  }
  return candidates.length === 1 ? candidates[0]! : null;
}

const UNRESOLVED_PROSE_NOUN = '(?:finding|issue|comment|thread|blocker|item)';
const POSITIVE_DECIMAL_RE = '(?:\\b[1-9]\\d*(?:[.,]\\d+)?|\\b0\\d*[1-9]\\d*(?:[.,]\\d+)?|\\b0+[.,]\\d*[1-9]\\d*)';

function stripInlineEmphasis(text: string): string {
  return text
    .replace(/\*+/g, '')
    .replace(/~~/g, '')
    .replace(/(^|[\s(\["'])_+|_+(?=$|[\s.,;:!?)\]"'])/g, '$1');
}

function isZeroValueToken(rawValue: string): boolean {
  const normalized = rawValue.replace(/[,.;:)}\]]+$/, '').toLowerCase();
  return normalized === '0' || normalized === 'none';
}

function hasUnresolvedProseMarker(text: string): boolean {
  if (new RegExp(`${POSITIVE_DECIMAL_RE}\\s+unresolved\\b`, 'i').test(text)) return true;
  if (new RegExp(`${POSITIVE_DECIMAL_RE}\\s+${UNRESOLVED_PROSE_NOUN}s?\\s+unresolved\\b`, 'i').test(text)) {
    return true;
  }
  const unresolvedFieldRe = /["']?\bunresolved_findings["']?\s*[:=]\s*([^\s}]+)/gi;
  let fieldMatch: RegExpExecArray | null;
  while ((fieldMatch = unresolvedFieldRe.exec(text)) !== null) {
    if (!isZeroValueToken(fieldMatch[1]!)) return true;
  }
  if (/["']?\bhas_unresolved_findings["']?\s*[:=]\s*["']?(?:true|yes|1)\b/i.test(text)) return true;
  if (/\bhas\s+unresolved\b/i.test(text)) return true;
  // 先擷取 `unresolved [noun] [:|=|｜]` 後的實際數值再判定，避免 `0,1`／`0.1`／`01` 混過且容許句尾 `0.`。
  const kvRe = new RegExp(`\\bunresolved(?:\\s+${UNRESOLVED_PROSE_NOUN}s?\\b)?[ \\t]*[:=|][ \\t]*(?:\\n[ \\t]*)?([^\\s|]+)`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = kvRe.exec(text)) !== null) {
    if (!isZeroValueToken(m[1]!)) return true;
  }
  const bareRe = new RegExp(`\\bunresolved\\s+${UNRESOLVED_PROSE_NOUN}s?\\b`, 'gi');
  while ((m = bareRe.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 16), m.index);
    const after = text.slice(m.index + m[0]!.length);
    const hasColonOrEquals = /^[ \t]*[:=]/.test(after);
    const hasNotZeroBefore = /\bnot[ \t]+(?:0|zero)[ \t]+$/i.test(before);
    if (!hasColonOrEquals && !hasNotZeroBefore && /(?:^|[^\w.,])(?:no|zero|(?<![\d.,])0|without)[ \t]+$/i.test(before)) continue;
    const afterKv = /^[ \t]*[:=|]\s*([^\s|]+)/i.exec(after);
    if (afterKv && isZeroValueToken(afterKv[1]!)) continue;
    return true;
  }
  return false;
}

function hasStructuredFailureMarkerSinglePass(text: string): boolean {
  return STRUCTURED_FAILURE_MARKER_RE.test(text) || hasUnresolvedProseMarker(text);
}

function hasStructuredFailureMarker(text: string): boolean {
  // 同時掃描「刪除隱形字元」與「隱形字元轉空白」兩種正規化版本，並先移除成對/行內強調符號再比對，避免 `**Unresolved findings:** 0` 誤判或 `**Rate** limit` 漏判。
  const collapsed = stripInvisible(text);
  const spaced = text.replace(INVISIBLE_RE, ' ');
  for (const variant of collapsed === spaced ? [collapsed] : [collapsed, spaced]) {
    if (hasStructuredFailureMarkerSinglePass(stripInlineEmphasis(variant))) return true;
  }
  return false;
}

function hasActiveProseFailure(body: string): boolean {
  const activeProse = activeMarkdownLines(body, { allowAbruptHtmlCommentClose: true }).join('\n');
  return hasStructuredFailureMarker(activeProse);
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
  if (hasUnresolvedCount && (typeof parsed.unresolved_findings !== 'number' || !Number.isSafeInteger(parsed.unresolved_findings) || parsed.unresolved_findings !== 0 || Object.is(parsed.unresolved_findings, -0))) {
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
  // 確認可見 commit 標記未藏於折疊容器（如 `<details>`/`<code>`/`<pre>`）內，並檢查該行無隱形字元。
  const visibleOutsideContainers = activeMarkdownLines(body.replace(/\r\n/g, '\n'), {
    stripQuotesAndIndent: true,
    stripInlineCode: true,
    stripRawHtmlType1: true,
    stripHtmlContainers: true,
  });
  let foundVisibleCommitLine = false;
  for (let i = 0; i < visibleOutsideContainers.length; i++) {
    if (/\*\*Reviewed commit:\*\*/i.test(visibleOutsideContainers[i]!)) {
      foundVisibleCommitLine = true;
      if (hasInvisibleChars(visibleOutsideContainers[i]!)) return null;
      if (visibleOutsideContainers[i + 1] && /`[0-9a-f]{7,40}`/i.test(visibleOutsideContainers[i + 1]!) && hasInvisibleChars(visibleOutsideContainers[i + 1]!)) {
        return null;
      }
    }
  }
  if (!foundVisibleCommitLine) return null;

  // 檢查有效正文（排除圍欄程式碼與 HTML 註解，保留引用區塊與一般文字）不含速率限制、額度耗盡、未完成或未解意見警示。
  if (hasActiveProseFailure(body)) return null;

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
  const collapsed = stripInvisible(body);
  const spaced = body.replace(INVISIBLE_RE, ' ');
  if (!hasVendorSummaryComment(collapsed) && !hasVendorSummaryComment(spaced)) return false;
  // 其他已知審查機器人摘要標記若夾帶未完成／額度／速率限制／未解意見或未知 review-state: 欄位，亦須視為異常結構化摘要（fail closed）。
  return /review[-_ ]state:/i.test(collapsed) || /review[-_ ]state:/i.test(spaced) || hasStructuredFailureMarker(body);
}

export function completedStructuredSummary(body: string): CompletedStructuredSummary | null {
  if (typeof body !== 'string') return null;
  if (isCodexSummary(body)) {
    if (isReviewLatchSummary(body)) return null;
    if (BIDI_CONTROL_RE.test(body)) return null;
    const codex = completedCodexSummary(body);
    if (!codex) return null;
    // 若 Security Review 表格列明示失敗、略過、中止或仍執行中，即便 JSON 欄位宣稱完成仍必須拒收。
    const securityRows = activeMarkdownLines(body.split('\n').slice(2).join('\n'), { stripRawHtmlType1: true })
      .filter((line) => /^\|[^|]*\*\*Security Review\*\*[^|]*\|/i.test(line));
    for (const row of securityRows) {
      const statusCell = row.split('|')[2] ?? '';
      if (/❌|⚠️|\b(?:failed|error|skipped|aborted|in[\s_-]+progress|pending|incomplete|timed[\s_-]*out)\b/i.test(statusCell)) {
        return null;
      }
    }
    if (hasActiveProseFailure(body)) return null;
    return { format: 'codex-v1', provider: 'codex', sha: codex.sha, at: codex.at };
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
