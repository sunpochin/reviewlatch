/*
檔案用途：依審查版本、討論與 CI 決定是否放行；所在層：不做 I/O 的核心。
主要關聯：model.ts、policy.ts、tests/unit/gate.test.ts；來源脈絡見 NOTICE.md。
*/
import { ASCII_LOGIN_RE, hasInvisibleChars, isPlainObject, parseIsoInstant, parseStrictJson, UNKNOWN_COMMIT_SHA } from './model.ts';
import type { Review, Snapshot } from './model.ts';
import type { Policy, ReviewKind } from './policy.ts';
import { inspectPrState, inspectThreads } from './readiness.ts';

export type ReasonCode = 'closed' | 'draft' | 'base' | 'release' | 'mergeable' | 'mergeState' |
  'checkMissing' | 'checkFailed' | 'reviewMissing' | 'changesRequested' | 'threads' | 'threadsIncomplete' | 'dependents';
export type Reason = { code: ReasonCode; detail?: string };
export type Decision = { ready: boolean; reasons: Reason[]; reviewers: string[] };

const INVISIBLE_RE = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
function stripInvisible(value: string): string {
  return value.replace(INVISIBLE_RE, '');
}

const IS_BLANK_LINE = (line: string) => /^[ \t]*$/.test(line);
const INLINE_BOT_MARKER_RE = /\*\*Reviewed commit:\*\*|\*\*Actionable comments posted:\s*\d+\*\*|Copilot reviewed \d+ out of \d+ changed files|Approval recommended|\*\*No open issues\*\*|<!--\s*(?:ccr-overview-v2|bhfs:|bhrv:|coderabbit-review-publication)|#{2,4}\s*(?:Claude Code Review|Pull request overview|Code Review|Summary of Findings|Merge Readiness)/i;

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

function isBlockquoteLine(line: string): boolean {
  return line.trimStart().startsWith('>');
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}|\t)/.test(line);
}

const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/;
// 依 CommonMark 0.31.2 §5.2，僅非空無序清單項或起始編號為 1（含前導零、總長不超過 9 位）的非空有序清單項可中斷段落。
const LIST_ITEM_RE = /^ {0,3}(?:[-+*]|0{0,8}1[.)])[ \t]+\S/;
// 涵蓋 CommonMark 0.31.2 §4.6 第 1 類原始 HTML 區塊（pre/script/style/textarea）的開頭與閉合條件。
// GFM §6.11 會轉義禁用標籤（script/style/textarea），故正向乾淨證據排除全部四者；
// 負向阻擋／重複檢查額外以 onlyPreHtmlBlock 僅排除 <pre>，且閉合條件仍嚴格維持 CommonMark §4.6 的四者任一閉合標籤。
const HTML_TYPE1_OPEN_RE = /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const HTML_PRE_OPEN_RE = /^ {0,3}<pre(?:[ \t>]|$)/i;
const HTML_TYPE1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_DISALLOWED_TYPE1_RE = /<(?:script|style|textarea)(?:[ \t>]|$)/im;
// 涵蓋 CommonMark 0.31.2 §4.6 第 1–6 類可中斷段落的 HTML 區塊開頭；第 1 類（pre/script/style/textarea）僅接受開頭標籤，不含閉合或自閉合標籤。
const HTML_BLOCK_OPENER_RE = /^ {0,3}<(?:!--|\?|![A-Z]|!\[CDATA\[|(?:pre|script|style|textarea)(?:[ \t>]|$)|\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$))/i;

function isNonParagraphBlock(line: string): boolean {
  return isOpeningFence(line) !== null
    || ATX_HEADING_RE.test(line)
    || THEMATIC_BREAK_RE.test(line)
    || HTML_BLOCK_OPENER_RE.test(line);
}

function isParagraphInterruptingBlock(line: string): boolean {
  return isNonParagraphBlock(line) || LIST_ITEM_RE.test(line);
}

// 依 CommonMark 0.31.2 §2.2 以 4 欄為 tab stop 展開前導空白與 Tab，確保引用內縮排依實際欄寬計算。
function expandLeadingIndent(line: string, startCol: number): string {
  let i = 0;
  let col = startCol;
  let spaces = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === ' ') {
      spaces += 1;
      col += 1;
      i += 1;
    } else if (ch === '\t') {
      const width = 4 - (col % 4);
      spaces += width;
      col += width;
      i += 1;
    } else {
      break;
    }
  }
  return spaces > 0 ? ' '.repeat(spaces) + line.slice(i) : line;
}

// 逐層剝除前導 `>` 引用標記並回傳層數與展開前導縮排後的內容；
// 每層追蹤欄寬並最多消耗 1 個空白欄，避免 Tab 展開不足 4 欄（如 `> \tfoo`）被誤判為縮排程式碼，或 4 空白縮排被當成巢狀引用。
function stripBlockquotePrefix(line: string): { content: string; depth: number } {
  let rest = expandLeadingIndent(line, 0);
  let col = 0;
  let depth = 0;
  while (true) {
    const m = /^( {0,3})>/.exec(rest);
    if (!m) return { content: rest, depth };
    col += m[1]!.length + 1;
    depth += 1;
    rest = expandLeadingIndent(rest.slice(m[0].length), col);
    // 原字元若為 Tab 已依 tab stop 展開成虛擬空白欄，此處僅消耗可選的單一空白欄。
    if (rest[0] === ' ') {
      rest = rest.slice(1);
      col += 1;
    }
  }
}

// 判斷引用列除去前導 `>` 標記後是否處於引用內段落：不可沿用含 LIST_ITEM_RE 的 isParagraphInterruptingBlock
// （引用內清單項本身可開啟段落形成 lazy continuation）；僅在開啟新段落時才排除縮排程式碼（CommonMark §4.4）。
function blockquoteStartsParagraph(afterMarkers: string, continuingParagraph = false): boolean {
  return !IS_BLANK_LINE(afterMarkers)
    && (continuingParagraph || !isIndentedCodeLine(afterMarkers))
    && !isNonParagraphBlock(afterMarkers);
}

// 預先建立反引號區段長度索引，使段落內 inline code span 配對維持線性攤銷時間，避免畸形輸入造成 O(N^2)。
function createBacktickMatcher(para: string): (openStart: number, tickLen: number) => number {
  const runsByLen = new Map<number, number[]>();
  let scan = 0;
  while (scan < para.length) {
    if (para[scan] !== '`') { scan++; continue; }
    let runEnd = scan;
    while (runEnd < para.length && para[runEnd] === '`') runEnd++;
    const len = runEnd - scan;
    let list = runsByLen.get(len);
    if (!list) {
      list = [];
      runsByLen.set(len, list);
    }
    list.push(scan);
    scan = runEnd;
  }
  const cursors = new Map<number, number>();
  return (openStart: number, tickLen: number): number => {
    const list = runsByLen.get(tickLen);
    if (!list) return -1;
    let cursor = cursors.get(tickLen) ?? 0;
    while (cursor < list.length && list[cursor]! <= openStart) cursor++;
    cursors.set(tickLen, cursor);
    return cursor < list.length ? list[cursor]! : -1;
  };
}

// 依 CommonMark 順序先追蹤程式碼圍欄、引用（含 §5.1 lazy continuation）與縮排區塊，再於有效段落內左至右同步解析 inline code span 與 HTML 註解：
// 既避免圍欄或行內反引號中的字面 `<!--` 吞掉後續合法標記，也擋下註解、引用與程式碼區段內的假標記。
function activeMarkdownLines(body: string, options: { stripQuotesAndIndent?: boolean; stripInlineCode?: boolean; onlyPreHtmlBlock?: boolean } = {}): string[] {
  const workLines = body.split('\n');
  const active: string[] = [];
  const stripQuotes = Boolean(options.stripQuotesAndIndent);
  const openHtmlRe = options.onlyPreHtmlBlock ? HTML_PRE_OPEN_RE : HTML_TYPE1_OPEN_RE;
  // CommonMark §4.6 第 1 類區塊一律在任一 </pre>/</script>/</style>/</textarea> 處結束，即使僅排除 <pre> 亦不可縮窄閉合條件。
  const closeHtmlRe = HTML_TYPE1_CLOSE_RE;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inHtmlComment = false;
  let inHtmlCodeBlock = false;
  let inBlockquoteParagraph = false;
  let blockquoteDepth = 0;

  const isQuoteOrIndent = (line: string) =>
    stripQuotes && (isIndentedCodeLine(line) || isBlockquoteLine(line));

  const isBlockBoundary = (line: string) =>
    IS_BLANK_LINE(line) || isOpeningFence(line) !== null || openHtmlRe.test(line) || isQuoteOrIndent(line) || /^ {0,3}<!--/.test(line);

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
    if (inHtmlCodeBlock) {
      // CommonMark §4.6 第 1 類區塊在包含對應閉合標籤的那一整列結束；該列本身仍屬字面 HTML 不可放行。
      if (closeHtmlRe.test(rawLine)) {
        inHtmlCodeBlock = false;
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
      if (IS_BLANK_LINE(line)) {
        inBlockquoteParagraph = false;
        blockquoteDepth = 0;
        active.push(line);
        idx++;
        continue;
      }
      const openFence = isOpeningFence(line);
      if (openFence) {
        // 圍欄可中斷段落，先關閉引用段落狀態以免後續反引號圍欄配對反轉。
        inBlockquoteParagraph = false;
        blockquoteDepth = 0;
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        active.push('');
        idx++;
        continue;
      }
      if (openHtmlRe.test(line)) {
        // 依 CommonMark §4.6 第 1 類排除 pre/script/style/textarea 字面內容，避免範例程式碼滿足乾淨審查證據。
        inBlockquoteParagraph = false;
        blockquoteDepth = 0;
        if (!closeHtmlRe.test(line)) inHtmlCodeBlock = true;
        active.push('');
        idx++;
        continue;
      }
      if (stripQuotes) {
        if (isParagraphInterruptingBlock(line)) {
          // CommonMark 段落可被標題、分隔線、可中斷清單、圍欄或 HTML 區塊中斷，須先重置以免誤吞後續阻擋訊號或重複標記。
          inBlockquoteParagraph = false;
          blockquoteDepth = 0;
        }
        if (inBlockquoteParagraph) {
          if (!isIndentedCodeLine(line) && isBlockquoteLine(line)) {
            const stripped = stripBlockquotePrefix(line);
            // 僅在未進入更深層巢狀引用時沿用段落延續規則，否則內層縮排程式碼須中斷外層引用段落。
            const continuing = stripped.depth <= blockquoteDepth;
            if (blockquoteStartsParagraph(stripped.content, continuing)) {
              // 較淺層可中斷清單項依 CommonMark §5.1–§5.2 會關閉內層引用並於較淺層開啟新段落；非中斷列則保留原深度以維持 fail-closed。
              blockquoteDepth = stripped.depth < blockquoteDepth && LIST_ITEM_RE.test(stripped.content)
                ? stripped.depth
                : Math.max(blockquoteDepth, stripped.depth);
            } else {
              inBlockquoteParagraph = false;
              blockquoteDepth = 0;
            }
          }
          active.push('');
          idx++;
          continue;
        }
        if (isIndentedCodeLine(line)) {
          active.push('');
          idx++;
          continue;
        }
        if (isBlockquoteLine(line)) {
          const stripped = stripBlockquotePrefix(line);
          inBlockquoteParagraph = blockquoteStartsParagraph(stripped.content, false);
          blockquoteDepth = inBlockquoteParagraph ? stripped.depth : 0;
          active.push('');
          idx++;
          continue;
        }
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
    const findClosingBackticks = createBacktickMatcher(para);
    let out = '';
    let p = 0;
    while (p < para.length) {
      if (para[p] === '`') {
        let runEnd = p;
        while (runEnd < para.length && para[runEnd] === '`') runEnd++;
        const tickLen = runEnd - p;
        const closeStart = findClosingBackticks(p, tickLen);
        if (closeStart === -1) {
          out += para.slice(p, runEnd);
          p = runEnd;
          continue;
        }
        const spanContent = para.slice(runEnd, closeStart);
        const shouldReplaceSpan = spanContent.includes('\n')
          || (Boolean(options.stripInlineCode) && INLINE_BOT_MARKER_RE.test(spanContent))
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

// 依 CommonMark 順序擷取有效段落內完整閉合的 HTML 註解標記，略過圍欄、引用（含 lazy continuation）、縮排區塊與 inline code span 內的範例。
function activeHtmlCommentMarkers(body: string, options: { onlyPreHtmlBlock?: boolean } = {}): string[] | null {
  if (typeof body !== 'string') return null;
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) return null;
  const workLines = normalized.split('\n');
  const openHtmlRe = options.onlyPreHtmlBlock ? HTML_PRE_OPEN_RE : HTML_TYPE1_OPEN_RE;
  // CommonMark §4.6 第 1 類區塊一律在任一 </pre>/</script>/</style>/</textarea> 處結束。
  const closeHtmlRe = HTML_TYPE1_CLOSE_RE;
  const comments: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inHtmlComment = false;
  let inHtmlCodeBlock = false;
  let inBlockquoteParagraph = false;
  let blockquoteDepth = 0;
  let currentComment = '';

  const isQuoteOrIndent = (line: string) => isIndentedCodeLine(line) || isBlockquoteLine(line);
  const isBlockBoundary = (line: string) =>
    IS_BLANK_LINE(line) || isOpeningFence(line) !== null || openHtmlRe.test(line) || isQuoteOrIndent(line);

  let idx = 0;
  while (idx < workLines.length) {
    const rawLine = workLines[idx]!;
    if (fenceChar !== null) {
      if (isClosingFence(rawLine, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      idx++;
      continue;
    }
    if (inHtmlCodeBlock) {
      if (closeHtmlRe.test(rawLine)) {
        inHtmlCodeBlock = false;
      }
      idx++;
      continue;
    }
    let resumedAfterComment = false;
    if (inHtmlComment) {
      const closeIdx = rawLine.indexOf('-->');
      if (closeIdx === -1) {
        currentComment += `\n${rawLine}`;
        idx++;
        continue;
      }
      comments.push(`${currentComment}\n${rawLine.slice(0, closeIdx + 3)}`);
      currentComment = '';
      inHtmlComment = false;
      workLines[idx] = rawLine.slice(closeIdx + 3);
      resumedAfterComment = true;
    }
    const line = workLines[idx]!;
    if (!resumedAfterComment) {
      if (IS_BLANK_LINE(line)) {
        inBlockquoteParagraph = false;
        blockquoteDepth = 0;
        idx++;
        continue;
      }
      const openFence = isOpeningFence(line);
      if (openFence) {
        inBlockquoteParagraph = false;
        blockquoteDepth = 0;
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        idx++;
        continue;
      }
      if (openHtmlRe.test(line)) {
        // 與 activeMarkdownLines 同步：第 1 類原始 HTML 區塊內的字面註解標記不得視為有效收據或概述標記。
        inBlockquoteParagraph = false;
        blockquoteDepth = 0;
        if (!closeHtmlRe.test(line)) inHtmlCodeBlock = true;
        idx++;
        continue;
      }
      if (isParagraphInterruptingBlock(line)) {
        // 與 activeMarkdownLines 同步：可中斷段落的區塊會結束引用段落，避免漏抓後續重複或衝突 HTML 註解標記。
        inBlockquoteParagraph = false;
        blockquoteDepth = 0;
      }
      if (inBlockquoteParagraph) {
        if (!isIndentedCodeLine(line) && isBlockquoteLine(line)) {
          const stripped = stripBlockquotePrefix(line);
          const continuing = stripped.depth <= blockquoteDepth;
          if (blockquoteStartsParagraph(stripped.content, continuing)) {
            // 與 activeMarkdownLines 同步：較淺層可中斷清單項會關閉內層引用並重設深度為 stripped.depth。
            blockquoteDepth = stripped.depth < blockquoteDepth && LIST_ITEM_RE.test(stripped.content)
              ? stripped.depth
              : Math.max(blockquoteDepth, stripped.depth);
          } else {
            inBlockquoteParagraph = false;
            blockquoteDepth = 0;
          }
        }
        idx++;
        continue;
      }
      if (isIndentedCodeLine(line)) {
        idx++;
        continue;
      }
      if (isBlockquoteLine(line)) {
        const stripped = stripBlockquotePrefix(line);
        inBlockquoteParagraph = blockquoteStartsParagraph(stripped.content, false);
        blockquoteDepth = inBlockquoteParagraph ? stripped.depth : 0;
        idx++;
        continue;
      }
    } else if (IS_BLANK_LINE(line)) {
      // `-->` 之後的同行尾端在 CommonMark §4.6 屬原 HTML 區塊延續，不可當成縮排或引用丟棄（否則會漏抓重複或未完成標記）。
      idx++;
      continue;
    }
    let end = idx + 1;
    while (end < workLines.length && !isBlockBoundary(workLines[end]!)) end++;
    const para = workLines.slice(idx, end).join('\n');
    const findClosingBackticks = createBacktickMatcher(para);
    let p = 0;
    while (p < para.length) {
      if (para[p] === '`') {
        let runEnd = p;
        while (runEnd < para.length && para[runEnd] === '`') runEnd++;
        const tickLen = runEnd - p;
        const closeStart = findClosingBackticks(p, tickLen);
        p = closeStart === -1 ? runEnd : closeStart + tickLen;
        continue;
      }
      if (para.startsWith('<!--', p)) {
        const closeComment = para.indexOf('-->', p + 4);
        if (closeComment !== -1) {
          comments.push(para.slice(p, closeComment + 3));
          p = closeComment + 3;
          continue;
        }
        inHtmlComment = true;
        currentComment = para.slice(p);
        break;
      }
      p++;
    }
    idx = end;
  }
  return comments;
}

const REVIEWED_COMMIT_RE = /\*\*Reviewed commit:\*\*[ \t]*(?:\n[ \t]*)?`([0-9a-f]{7,40})`/gi;
// 僅在緊鄰 **Reviewed commit:** 前方的子句尾端出現否定審查完成之語句時才拒絕，
// 避免把 "No review findings."、"Didn't find any issues," 等描述無問題的良性摘要誤判為未完成審查。
const NEGATION_BEFORE_MARKER_RE = /\b(?:not(?:\s+(?:a|an|yet|actually|fully|valid|completed?))?|never(?:\s+(?:completed?|finished|ran|run|reviewed))?|(?:did\s+not|didn't)(?:\s+(?:complete|finish|run|perform|pass|validate|verify|review))?|no(?:\s+(?:review(?:ed)?|valid|completed?))?|without(?:\s+(?:a|any|valid|completing|completed?|finishing|running))?|failed(?:\s+to\s+(?:complete|finish|run|review|validate|verify))?|skip(?:ped)?|incomplete|pending|unreviewed)[\s,:;\-—]*$/i;

function parseReviewedCommit(normalized: string, onlyPreHtmlBlock = false): string | null {
  const lines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true, onlyPreHtmlBlock });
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

// 從原閘門抽出：只認明確且不在註解、引用、程式碼區塊、否定語句或多重衝突聲明中的 commit 證據。
export function reviewedCommit(body: string): string | null {
  if (typeof body !== 'string') return null;
  // GitHub 網頁表單與部分 API 回應會保留配對 CRLF，先正規化為 LF；仍拒絕任何孤立裸 CR（\r）與雙向控制字元以防行邊界或文字偽裝混淆。
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r') || BIDI_CONTROL_RE.test(normalized)) return null;
  return parseReviewedCommit(normalized, false);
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

export type GeminiReviewSummary = {
  statedCommit: string | null;
  hasSummaryOfFindings: boolean;
  hasBlockingSignal: boolean;
};

// 僅擷取已排除圍欄與註解之 GFM alert（CAUTION/WARNING/IMPORTANT）區塊內容，防止 alert 包裝的阻擋訊號被一般引用剝除吞掉。
function extractGfmAlertText(normalized: string, onlyPreHtmlBlock = false): string {
  const unquoted = activeMarkdownLines(normalized, { stripQuotesAndIndent: false, stripInlineCode: true, onlyPreHtmlBlock });
  const out: string[] = [];
  let inAlert = false;
  for (const line of unquoted) {
    if (isIndentedCodeLine(line) || !isBlockquoteLine(line)) {
      if (IS_BLANK_LINE(line) || isOpeningFence(line) !== null) inAlert = false;
      else if (inAlert) out.push(line);
      continue;
    }
    const content = line.replace(/^[ \t]*>(?:[ \t]?)/, '');
    if (/^\[!(?:CAUTION|WARNING|IMPORTANT)\][ \t]*$/i.test(content.trim())) {
      inAlert = true;
      continue;
    }
    if (inAlert) out.push(content);
  }
  return out.join('\n');
}

// 錨定 Gemini Code Assist 失敗／配額耗盡訊息，避免把 PR 摘要中正常的 "quota" 或 "Security Review did not run" 註記誤判為失敗。
const GEMINI_FAILURE_PATTERN =
  /(?:daily|review|api)\s+(?:quota|rate\s+limit)\s+(?:has\s+been\s+)?(?:exceeded|reached)|you have reached your (?:daily )?(?:quota|limit)|(?:maximum|daily)\s+(?:number\s+of\s+)?reviews?\s+(?:has\s+been\s+)?(?:exceeded|reached)|unable to (?:complete|perform|generate) (?:the |this )?(?:code )?review|could not (?:complete|perform|generate) (?:the |this )?(?:code )?review|failed to (?:complete|perform|generate) (?:the |this )?(?:code )?review|(?:unable|could not|failed) to review (?:this |the )?(?:pull request|pr)\b|(?:code )?review (?:was )?(?:skipped|aborted|cancelled|canceled|incomplete|timed out)|an error occurred while (?:generating|performing) (?:the |this )?(?:code )?review|too large to review|exceeds the (?:maximum|size) limit|gemini code assist is (?:currently |temporarily )?(?:unable|unavailable)/i;
const GEMINI_HEADING_RE = /^ {0,3}## Code Review(?:\n|$)/;
const GEMINI_SUMMARY_OF_FINDINGS_RE = /^ {0,3}#{2,4}[ \t]+Summary of Findings[ \t]*$/i;
const GEMINI_ANY_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const GEMINI_CLEAN_FINDINGS_RE = /^(?:none|no(?:ne)?\s+(?:findings|issues|comments|blocking\s+issues)(?:\s+(?:found|reported|identified))?|0\s+(?:findings|issues))[.!]?$/i;
const GEMINI_SEVERITY_BADGE_RE = /!\[(?:security[-_ ]?)?(?:critical|high|medium)(?:[-_ ]?priority)?\]\([^)]*\)|gstatic\.com\/codereviewagent\/(?:security[-_ ]?)?(?:critical|high|medium)/i;
const GEMINI_SEVERITY_LABEL_RE = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]*(?:critical|high|medium)(?:[ \t]+(?:severity|priority|risk))?(?:[ \t]*[-–—:]|$)|(?:[-*+]|\d+[.)])[ \t]+(?:\*\*|\[)(?:security[-_ ]?)?(?:critical|high|medium):?(?:\*\*|\])|\*\*(?:severity|risk(?:\s+level)?|priority):?\*\*:?[ \t]*(?:`?\[?[ \t]*)?(?:critical|high|medium)\b|\*\*(?:critical|high|medium|blocking|actionable|unresolved)\s+(?:findings?|issues?|comments?):?\*\*:?[ \t]*\**[1-9]\d*)/im;
const GEMINI_COUNT_FINDINGS_RE = /\b[1-9]\d*\s+(?:critical|high|medium|blocking|unresolved|actionable)\s+(?:findings?|issues?|comments?|suggestions?)\b/i;
const GEMINI_MERGE_BLOCKING_RE = /\bnot ready for merg(?:ing|e)\b|\bunable to approve\b|\bmust be (?:fixed|resolved|addressed) before merg(?:ing|e)\b|\bshould be addressed before merg(?:ing|e)\b|\bchanges (?:are )?requested\b|\bactionable (?:findings?|issues?|comments?) (?:were )?(?:found|identified|posted)\b/i;

function inspectGeminiText(text: string): { hasSummaryOfFindings: boolean; hasBlockingSignal: boolean } {
  const lines = text.split('\n');
  let hasSummaryOfFindings = false;
  let hasBlockingSignal =
    text.includes('🔴')
    || text.includes('🟠')
    || text.includes('🟡')
    || GEMINI_SEVERITY_BADGE_RE.test(text)
    || GEMINI_SEVERITY_LABEL_RE.test(text)
    || GEMINI_COUNT_FINDINGS_RE.test(text)
    || GEMINI_MERGE_BLOCKING_RE.test(text);

  for (let i = 0; i < lines.length; i++) {
    if (!GEMINI_SUMMARY_OF_FINDINGS_RE.test(lines[i]!)) continue;
    hasSummaryOfFindings = true;
    const sectionLines: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (GEMINI_ANY_HEADING_RE.test(lines[j]!)) break;
      const trimmed = lines[j]!.trim();
      if (trimmed.length > 0) sectionLines.push(trimmed);
    }
    const sectionText = sectionLines.join(' ').trim();
    // 只要出現 Summary of Findings 區段且非明確宣告無發現（None / No findings），即視為含待處理意見（fail closed）。
    if (sectionText.length === 0 || !GEMINI_CLEAN_FINDINGS_RE.test(sectionText)) {
      hasBlockingSignal = true;
    }
  }
  return { hasSummaryOfFindings, hasBlockingSignal };
}

export function parseGeminiReview(body: string): GeminiReviewSummary | null {
  if (typeof body !== 'string') return null;
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r') || BIDI_CONTROL_RE.test(normalized)) return null;
  const activeLines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true });
  const activeComments = activeHtmlCommentMarkers(normalized);
  if (activeComments === null) return null;
  const activeText = activeLines.join('\n');

  // 拒絕前置偽裝（引用、圍欄、縮排、<pre>）與標題內含隱形字元（如 `#\u200b# Code Review`），並要求標題後必須有實際有效審查內文。
  const trimmedLeading = normalized.replace(/^(?:[ \t]*\n)+/, '');
  if (!GEMINI_HEADING_RE.test(trimmedLeading)) return null;
  const headingIdx = activeLines.findIndex((line) => GEMINI_HEADING_RE.test(line));
  const afterHeading = headingIdx === -1 ? '' : activeLines.slice(headingIdx + 1).join('\n').trim();
  if (afterHeading.length === 0) return null;

  const hasDisallowedHtml = HTML_DISALLOWED_TYPE1_RE.test(normalized);
  const disallowedLines = hasDisallowedHtml
    ? activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true, onlyPreHtmlBlock: true })
    : null;
  if (hasDisallowedHtml && activeHtmlCommentMarkers(normalized, { onlyPreHtmlBlock: true }) === null) return null;
  const disallowedText = disallowedLines ? disallowedLines.join('\n') : '';

  let statedCommit: string | null = null;
  if (/\*\*Reviewed commit:\*\*/i.test(activeText)) {
    const parsedCommit = parseReviewedCommit(normalized, false);
    if (parsedCommit === null) return null;
    if (hasDisallowedHtml) {
      const negCommit = parseReviewedCommit(normalized, true);
      if (negCommit === null || negCommit !== parsedCommit) return null;
    }
    statedCommit = parsedCommit;
  } else if (hasDisallowedHtml && /\*\*Reviewed commit:\*\*/i.test(disallowedText)) {
    // 禁用標籤內另含 commit 宣告時必須 fail closed 檢驗，避免衝突或過期 SHA 被隱藏。
    const negCommit = parseReviewedCommit(normalized, true);
    if (negCommit === null) return null;
    statedCommit = negCommit;
  }

  const activeNegativeText = stripInvisible(activeText);
  const alertNegativeText = stripInvisible(extractGfmAlertText(normalized, false));
  const disallowedNegativeText = stripInvisible(disallowedText);
  const disallowedAlertNegativeText = hasDisallowedHtml ? stripInvisible(extractGfmAlertText(normalized, true)) : '';

  const activeInfo = inspectGeminiText(activeNegativeText);
  const alertInfo = alertNegativeText.length > 0 ? inspectGeminiText(alertNegativeText) : { hasSummaryOfFindings: false, hasBlockingSignal: false };
  const disallowedInfo = disallowedNegativeText.length > 0 ? inspectGeminiText(disallowedNegativeText) : { hasSummaryOfFindings: false, hasBlockingSignal: false };
  const disallowedAlertInfo = disallowedAlertNegativeText.length > 0 ? inspectGeminiText(disallowedAlertNegativeText) : { hasSummaryOfFindings: false, hasBlockingSignal: false };

  return {
    statedCommit,
    hasSummaryOfFindings:
      activeInfo.hasSummaryOfFindings
      || alertInfo.hasSummaryOfFindings
      || disallowedInfo.hasSummaryOfFindings
      || disallowedAlertInfo.hasSummaryOfFindings,
    hasBlockingSignal:
      activeInfo.hasBlockingSignal
      || alertInfo.hasBlockingSignal
      || disallowedInfo.hasBlockingSignal
      || disallowedAlertInfo.hasBlockingSignal,
  };
}

export function isGeminiReview(body: string): boolean {
  if (typeof body !== 'string') return false;
  if (parseGeminiReview(body) !== null) return true;
  const stripped = stripInvisible(body).replace(/\r\n/g, '\n');
  return /^ {0,3}## Code Review(?:\n|$)/i.test(stripped.replace(/^(?:[ \t]*\n)+/, ''))
    || /^ {0,3}#{2,4}\s*Summary of Findings(?:\n|$)/im.test(stripped)
    || /^ {0,3}#{2,4}\s*Merge Readiness(?:\n|$)/im.test(stripped);
}

// 檢查 Gemini 留言是否包含配額耗盡或審查失敗訊息；不論是否帶有 ## Code Review 標題皆須納入訊號以作廢舊證據。
export function isGeminiFailure(body: string): boolean {
  if (typeof body !== 'string') return false;
  return GEMINI_FAILURE_PATTERN.test(stripInvisible(body).replace(/\r\n/g, '\n'));
}

// 嚴格 fail closed：Gemini 審查必須是當前 HEAD 上帶有 0 則行內留言的有效 ## Code Review 摘要、無阻擋訊號且不含配額／失敗訊息；未記錄 inlineCommentCount 一律視為未驗證。
export function isCleanGeminiReview(review: Review): boolean {
  if (review.state !== 'COMMENTED' && review.state !== 'APPROVED') return false;
  if (review.commit === UNKNOWN_COMMIT_SHA) return false;
  if (isGeminiFailure(review.body)) return false;
  const parsed = parseGeminiReview(review.body);
  if (!parsed || parsed.hasBlockingSignal) return false;
  if (parsed.statedCommit !== null && !review.commit.toLowerCase().startsWith(parsed.statedCommit)) return false;
  return review.inlineCommentCount === 0;
}

export type CodeRabbitReviewSummary = {
  actionableCount: number;
  statedCommit: string | null;
  outsideDiffCount: number;
  batchIncomplete: boolean;
};

const CODERABBIT_FAILURE_RE =
  /<!--\s*This is an auto-generated comment:\s*(?:rate limited|skip review|review in progress) by coderabbit\.ai\s*-->|^ {0,3}#{1,3}\s*Review limit reached\b|Review skipped\b|Automatic review is disabled|review paused|incremental review skipped|(?:rate|review)\s+limit\s+(?:exceeded|reached)|(?:unable|could not|failed) to (?:complete|perform|generate) (?:the |this )?(?:code )?review/im;
const CODERABBIT_PUBLICATION_OPEN_RE = /^<!--\s*coderabbit-review-publication\b/i;
const CODERABBIT_ACTIONABLE_RE = /\*\*Actionable comments posted:\s*(\d+)\*\*/gi;
const CODERABBIT_OUTSIDE_DIFF_RE = /Outside diff range comments\s*\((\d+)\)/gi;
const CODERABBIT_BETWEEN_RE = /\bbetween\s+([0-9a-f]{40})\s+and\s+([0-9a-f]{40})\b/gi;
const CODERABBIT_COMMIT_LINE_RE = /(?:^|\n)[ \t]*(?:-\s*)?\*\*(?:Reviewed\s+)?Commit:?\*\*:?[ \t]*`?([0-9a-f]{40})`?(?=[ \t]*(?:\n|$))/gi;

// 容許 batch=x/y 後附帶其他屬性（如 partial=true），且任何格式異常、缺漏 batch 或 partial=true 的 publication 標記皆 fail closed。
function isCodeRabbitPublicationIncomplete(comment: string): boolean {
  const match = /^<!--\s*coderabbit-review-publication\s+v1\b([^>]*?)-->$/i.exec(comment);
  if (!match) return true;
  const attrs = match[1]!;
  const batchMatches = [...attrs.matchAll(/\bbatch=(\d+)\/(\d+)(?=\s|$)/gi)];
  if (batchMatches.length !== 1) return true;
  const cur = Number(batchMatches[0]![1]);
  const total = Number(batchMatches[0]![2]);
  if (!Number.isSafeInteger(cur) || !Number.isSafeInteger(total) || total < 1 || cur !== total) return true;
  return /\bpartial=true\b/i.test(attrs);
}

// 以單次線性掃描取代含 [^>]* 的全域正規表示式，防止重複未閉合前綴造成二次方耗時。
function hasIncompleteCodeRabbitPublication(text: string): boolean {
  let pos = 0;
  while ((pos = text.indexOf('<!--', pos)) !== -1) {
    const closeIdx = text.indexOf('-->', pos + 4);
    if (closeIdx === -1) {
      return CODERABBIT_PUBLICATION_OPEN_RE.test(text.slice(pos));
    }
    const comment = text.slice(pos, closeIdx + 3);
    if (CODERABBIT_PUBLICATION_OPEN_RE.test(comment) && isCodeRabbitPublicationIncomplete(comment)) {
      return true;
    }
    pos = closeIdx + 3;
  }
  return false;
}

export function isCodeRabbitFailure(body: string): boolean {
  if (typeof body !== 'string') return false;
  const stripped = stripInvisible(body).replace(/\r\n/g, '\n');
  if (CODERABBIT_FAILURE_RE.test(stripped)) return true;
  return hasIncompleteCodeRabbitPublication(stripped);
}

export function parseCodeRabbitReview(body: string): CodeRabbitReviewSummary | null {
  if (typeof body !== 'string') return null;
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r') || BIDI_CONTROL_RE.test(normalized)) return null;
  const activeLines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true });
  const activeComments = activeHtmlCommentMarkers(normalized);
  if (activeComments === null) return null;

  const actionableMatches: Array<{ count: number; prefix: string }> = [];
  for (const line of activeLines) {
    CODERABBIT_ACTIONABLE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CODERABBIT_ACTIONABLE_RE.exec(line)) !== null) {
      actionableMatches.push({ count: Number(m[1]), prefix: line.slice(0, m.index) });
    }
  }
  if (actionableMatches.length !== 1) return null;
  if (NEGATION_BEFORE_MARKER_RE.test(stripInvisible(actionableMatches[0]!.prefix))) return null;

  // 正向乾淨標記維持嚴格比對；負向計數、衝突 SHA 與未完成 batch 取預設與 onlyPreHtmlBlock 雙重掃描之聯集，絕不以寬鬆集合覆蓋預設結果。
  const hasDisallowedHtml = HTML_DISALLOWED_TYPE1_RE.test(normalized);
  const negTextSources = [stripInvisible(activeLines.join('\n'))];
  if (hasDisallowedHtml) {
    negTextSources.push(stripInvisible(activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true, onlyPreHtmlBlock: true }).join('\n')));
  }
  let outsideDiffCount = 0;
  const foundCommits = new Set<string>();
  for (const src of negTextSources) {
    let srcOutside = 0;
    CODERABBIT_OUTSIDE_DIFF_RE.lastIndex = 0;
    let outMatch: RegExpExecArray | null;
    while ((outMatch = CODERABBIT_OUTSIDE_DIFF_RE.exec(src)) !== null) {
      srcOutside += Number(outMatch[1]);
    }
    outsideDiffCount = Math.max(outsideDiffCount, srcOutside);

    CODERABBIT_BETWEEN_RE.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = CODERABBIT_BETWEEN_RE.exec(src)) !== null) {
      foundCommits.add(bm[2]!.toLowerCase());
    }
    CODERABBIT_COMMIT_LINE_RE.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = CODERABBIT_COMMIT_LINE_RE.exec(src)) !== null) {
      foundCommits.add(cm[1]!.toLowerCase());
    }
  }
  if (foundCommits.size > 1) return null;
  const statedCommit = foundCommits.size === 1 ? [...foundCommits][0]! : null;

  let batchIncomplete = false;
  const commentSets: string[][] = [activeComments];
  if (hasDisallowedHtml) {
    const negComments = activeHtmlCommentMarkers(normalized, { onlyPreHtmlBlock: true });
    if (negComments === null) {
      batchIncomplete = true;
    } else {
      commentSets.push(negComments);
    }
  }
  for (const comments of commentSets) {
    for (const comment of comments) {
      if (CODERABBIT_PUBLICATION_OPEN_RE.test(comment) && isCodeRabbitPublicationIncomplete(comment)) {
        batchIncomplete = true;
      }
    }
  }

  return {
    actionableCount: actionableMatches[0]!.count,
    statedCommit,
    outsideDiffCount,
    batchIncomplete,
  };
}

export function isCodeRabbitReview(body: string): boolean {
  if (typeof body !== 'string') return false;
  if (parseCodeRabbitReview(body) !== null) return true;
  const lowered = stripInvisible(body).toLowerCase();
  return lowered.includes('actionable comments posted:')
    || lowered.includes('auto-generated comment by coderabbit for review status')
    || lowered.includes('coderabbit-ai-generated:')
    || lowered.includes('coderabbit-review-publication');
}

export function isCleanCodeRabbitReview(review: Review): boolean {
  if (review.state !== 'COMMENTED' && review.state !== 'APPROVED') return false;
  if (review.commit === UNKNOWN_COMMIT_SHA) return false;
  if (isCodeRabbitFailure(review.body)) return false;
  const parsed = parseCodeRabbitReview(review.body);
  if (!parsed) return false;
  if (parsed.actionableCount !== 0 || parsed.outsideDiffCount !== 0 || parsed.batchIncomplete) return false;
  if (parsed.statedCommit !== null && parsed.statedCommit !== review.commit.toLowerCase()) return false;
  return review.inlineCommentCount === 0;
}

export type ClaudeReviewSummary = {
  format: 'app-markers' | 'heading';
  statedCommit: string | null;
  hasBlockingSignal: boolean;
  hasAdditionalFindings: boolean;
  nothingBlockingDeclared: boolean;
};

const CLAUDE_FAILURE_RE =
  /<!--\s*code-review-skipped-automatic\s*-->|Code review skipped|no extra usage available|automated review is disabled|No review was started|(?:unable|could not|failed) to (?:complete|perform|generate) (?:the |this )?(?:code )?review|(?:usage|spend|rate)\s+limit\s+(?:was\s+)?(?:reached|exceeded)|review (?:was )?(?:skipped|aborted|cancelled|canceled|timed out|incomplete)|an error occurred while (?:generating|performing) (?:the |this )?(?:code )?review/i;
const CLAUDE_BHFS_RE = /^<!--\s*bhfs:[0-9a-f]{16,64}\s*-->$/i;
const CLAUDE_BHRV_RE = /^<!--\s*bhrv:[0-9a-f]{8,64}\s*-->$/i;
const CLAUDE_HEADING_RE = /^ {0,3}#{2,3} Claude Code Review(?:\n|$)/;

export function isClaudeFailure(body: string): boolean {
  if (typeof body !== 'string') return false;
  return CLAUDE_FAILURE_RE.test(stripInvisible(body).replace(/\r\n/g, '\n'));
}

const CLAUDE_BLOCKING_COUNT_RE = /[*_]{0,2}(?:blocking|critical)\s+(?:issue|bug|finding)s?[*_]{0,2}\s*:[*_]{0,2}\s*[*_]{0,2}[1-9]\d*/i;
const CLAUDE_ACTIONABLE_COUNT_RE = /[*_]{0,2}(?:actionable|unresolved)\s+(?:findings?|issues?|comments?)[*_]{0,2}\s*:[*_]{0,2}\s*[*_]{0,2}[1-9]\d*/i;
const CLAUDE_HEADING_BLOCKING_RE = /(?:^|\n)[ \t]*(?:#{1,3}\s*)?(?:❌|🔴)\s*(?:changes requested|blocking)/i;

// 檢查 Claude 阻擋訊號之純文字比對 helper，抽離重複邏輯。
function hasClaudeBlockingText(text: string, nothingBlockingDeclared: boolean): boolean {
  return text.includes('🔴')
    || CLAUDE_BLOCKING_COUNT_RE.test(text)
    || CLAUDE_ACTIONABLE_COUNT_RE.test(text)
    || CLAUDE_HEADING_BLOCKING_RE.test(text)
    || (/Findings marked 🟡 are optional suggestions/i.test(text) && !nothingBlockingDeclared);
}

export function parseClaudeReview(body: string): ClaudeReviewSummary | null {
  if (typeof body !== 'string') return null;
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r') || BIDI_CONTROL_RE.test(normalized)) return null;
  const activeLines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true });
  const activeComments = activeHtmlCommentMarkers(normalized);
  if (activeComments === null) return null;
  const activeText = activeLines.join('\n');

  const bhfsCount = activeComments.filter((c) => CLAUDE_BHFS_RE.test(c)).length;
  const bhrvCount = activeComments.filter((c) => CLAUDE_BHRV_RE.test(c)).length;
  const trimmedLeading = normalized.replace(/^(?:[ \t]*\n)+/, '');
  const hasHeading = CLAUDE_HEADING_RE.test(trimmedLeading);

  let format: 'app-markers' | 'heading' | null = null;
  if (bhfsCount === 1 && bhrvCount === 1 && activeText.trim().length > 0) {
    format = 'app-markers';
  } else if (hasHeading) {
    // 僅接受標題列之後仍有實際審查內文的回應，防止只有標題或前置空行的空殼評論通過。
    const headingIdx = activeLines.findIndex((line) => CLAUDE_HEADING_RE.test(line));
    const afterHeading = headingIdx === -1 ? '' : activeLines.slice(headingIdx + 1).join('\n').trim();
    if (afterHeading.length > 0 && !trimmedLeading.startsWith('## Claude Code Review\n\nNo review was started')) {
      format = 'heading';
    }
  }
  if (format === null) return null;

  const hasDisallowedHtml = HTML_DISALLOWED_TYPE1_RE.test(normalized);
  const disallowedLines = hasDisallowedHtml
    ? activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true, onlyPreHtmlBlock: true })
    : null;
  const disallowedText = disallowedLines ? disallowedLines.join('\n') : '';
  const disallowedNegativeText = stripInvisible(disallowedText);
  if (hasDisallowedHtml) {
    // 避免未閉合的 GFM §6.11 禁用標籤（script/style/textarea）藏匿重複的 bhfs/bhrv 收據標記。
    const negComments = activeHtmlCommentMarkers(normalized, { onlyPreHtmlBlock: true });
    if (negComments === null) return null;
    if (negComments.filter((c) => CLAUDE_BHFS_RE.test(c)).length > 1) return null;
    if (negComments.filter((c) => CLAUDE_BHRV_RE.test(c)).length > 1) return null;
  }

  let statedCommit: string | null = null;
  if (/\*\*Reviewed commit:\*\*/i.test(activeText)) {
    const parsedCommit = parseReviewedCommit(normalized, false);
    if (parsedCommit === null) return null;
    if (hasDisallowedHtml) {
      const negCommit = parseReviewedCommit(normalized, true);
      if (negCommit === null || negCommit !== parsedCommit) return null;
    }
    statedCommit = parsedCommit;
  } else if (hasDisallowedHtml && /\*\*Reviewed commit:\*\*/i.test(disallowedText)) {
    // 禁用標籤內另含 commit 宣告時必須 fail closed 檢驗，避免衝突或過期 SHA 被隱藏。
    const negCommit = parseReviewedCommit(normalized, true);
    if (negCommit === null) return null;
    statedCommit = negCommit;
  }

  // 正向宣告 **Nothing blocking.** 維持嚴格比對；阻擋與額外發現訊號先剝除隱形字元並涵蓋 GFM alert 與禁用標籤內文。
  const nothingBlockingDeclared = /(?:^|\n)[ \t]*\*\*Nothing blocking\.\*\*/i.test(activeText);
  const activeNegativeText = stripInvisible(activeText);
  const hasAdditionalFindings = /\*\*Additional findings\*\*/i.test(activeNegativeText)
    || /\*\*Additional findings\*\*/i.test(disallowedNegativeText);
  const alertNegativeText = stripInvisible(extractGfmAlertText(normalized, false));
  const disallowedAlertNegativeText = hasDisallowedHtml ? stripInvisible(extractGfmAlertText(normalized, true)) : '';
  const hasBlockingSignal = hasClaudeBlockingText(activeNegativeText, nothingBlockingDeclared)
    || (alertNegativeText.length > 0 && hasClaudeBlockingText(alertNegativeText, nothingBlockingDeclared))
    || (disallowedNegativeText.length > 0 && hasClaudeBlockingText(disallowedNegativeText, nothingBlockingDeclared))
    || (disallowedAlertNegativeText.length > 0 && hasClaudeBlockingText(disallowedAlertNegativeText, nothingBlockingDeclared));

  return {
    format,
    statedCommit,
    hasBlockingSignal,
    hasAdditionalFindings,
    nothingBlockingDeclared,
  };
}

export function isClaudeReview(body: string): boolean {
  if (typeof body !== 'string') return false;
  if (parseClaudeReview(body) !== null) return true;
  const stripped = stripInvisible(body).replace(/\r\n/g, '\n');
  // 與 CLAUDE_BHFS_RE/CLAUDE_BHRV_RE 一致允許 `<!--` 後接任意空白（含零空白、Tab、換行），避免無效收據保留舊乾淨審查。
  return /<!--\s*bhfs:/i.test(stripped)
    || /<!--\s*bhrv:/i.test(stripped)
    || /^ {0,3}#{2,3} claude code review(?:\n|$)/i.test(stripped.replace(/^(?:[ \t]*\n)+/, ''));
}

export function isCleanClaudeReview(review: Review): boolean {
  if (review.state !== 'COMMENTED' && review.state !== 'APPROVED') return false;
  if (review.commit === UNKNOWN_COMMIT_SHA) return false;
  if (isClaudeFailure(review.body)) return false;
  const parsed = parseClaudeReview(review.body);
  if (!parsed) return false;
  if (parsed.hasBlockingSignal) return false;
  if (parsed.hasAdditionalFindings && !parsed.nothingBlockingDeclared) return false;
  if (parsed.statedCommit !== null && !review.commit.toLowerCase().startsWith(parsed.statedCommit)) return false;
  return review.inlineCommentCount === 0;
}

export type CopilotReviewSummary = {
  format: 'v2' | 'v1';
  cleanSignal: boolean;
  openIssueCount: number;
  reviewedFiles: number | null;
  totalFiles: number | null;
};

const COPILOT_FAILURE_RE =
  /Copilot (?:was )?unable to (?:complete |perform |generate )?review|Copilot (?:could not|failed to) (?:complete|perform|generate) (?:the |this )?(?:code )?review|(?:unable|could not|failed) to (?:complete|perform|generate) (?:the |this )?(?:code )?review|reached (?:their|your|its) (?:monthly |daily )?(?:quota|usage|rate) limit|Copilot reviewed 0 out of \d+ changed files|review (?:was )?(?:skipped|aborted|cancelled|canceled|incomplete)|no reviewable files/i;
const COPILOT_V2_MARKER_RE = /^<!--\s*ccr-overview-v2\s*-->$/i;
const COPILOT_V2_OPEN_ISSUES_RE = /(?:<strong>|\*\*)(\d+)\s+open\s+issues?(?:<\/strong>|\*\*)/gi;
const COPILOT_V1_HEADING_RE = /^ {0,3}## Pull request overview(?:\n|$)/;
const COPILOT_V1_REVIEWED_RE = /Copilot reviewed (\d+) out of (\d+) changed files in this pull request and generated (no comments|(\d+) comments?)\./gi;

export function isCopilotFailure(body: string): boolean {
  if (typeof body !== 'string') return false;
  return COPILOT_FAILURE_RE.test(stripInvisible(body).replace(/\r\n/g, '\n'));
}

export function parseCopilotReview(body: string): CopilotReviewSummary | null {
  if (typeof body !== 'string') return null;
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.includes('\r') || BIDI_CONTROL_RE.test(normalized)) return null;
  const activeLines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true });
  const activeComments = activeHtmlCommentMarkers(normalized);
  if (activeComments === null) return null;
  const activeText = activeLines.join('\n');

  const v2Markers = activeComments.filter((c) => COPILOT_V2_MARKER_RE.test(c));
  if (v2Markers.length === 1) {
    const hasDisallowedHtml = HTML_DISALLOWED_TYPE1_RE.test(normalized);
    let negLines: string[] | null = null;
    // 若存在 GFM §6.11 禁用標籤（如未閉合 <textarea>），須同時檢查重複標記、Changes recommended 與 open issues。
    if (hasDisallowedHtml) {
      const negComments = activeHtmlCommentMarkers(normalized, { onlyPreHtmlBlock: true });
      if (negComments === null || negComments.filter((c) => COPILOT_V2_MARKER_RE.test(c)).length > 1) return null;
      negLines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true, onlyPreHtmlBlock: true });
    }
    const hasApprovalRecommended = activeLines.some((l) => /^###\s*🟢\s*Approval recommended\s*$/.test(l.trim()));
    const hasNoOpenIssues = activeLines.some((l) => /^\*\*No open issues\*\*(?:\s*🎉)?\s*$/.test(l.trim()));
    const checkChangesRecommended = (lines: string[]) =>
      lines.some((l) => /^###\s*(?:🟡|🔴)\s*Changes recommended/i.test(stripInvisible(l).trim()));
    const hasChangesRecommended = checkChangesRecommended(activeLines)
      || (negLines !== null && checkChangesRecommended(negLines));
    const countOpenIssues = (text: string) => {
      const neg = stripInvisible(text);
      let count = 0;
      COPILOT_V2_OPEN_ISSUES_RE.lastIndex = 0;
      let om: RegExpExecArray | null;
      while ((om = COPILOT_V2_OPEN_ISSUES_RE.exec(neg)) !== null) {
        count += Number(om[1]);
      }
      return count;
    };
    const openIssueCount = Math.max(
      countOpenIssues(activeText),
      negLines !== null ? countOpenIssues(negLines.join('\n')) : 0,
    );
    const cleanSignal = hasApprovalRecommended && hasNoOpenIssues && !hasChangesRecommended && openIssueCount === 0;
    return {
      format: 'v2',
      cleanSignal,
      openIssueCount,
      reviewedFiles: null,
      totalFiles: null,
    };
  }
  if (v2Markers.length > 1) return null;

  if (COPILOT_V1_HEADING_RE.test(normalized.replace(/^(?:[ \t]*\n)+/, ''))) {
    const matches: Array<{ reviewed: number; total: number; comments: number; prefix: string }> = [];
    for (const line of activeLines) {
      COPILOT_V1_REVIEWED_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = COPILOT_V1_REVIEWED_RE.exec(line)) !== null) {
        const comments = m[3]!.toLowerCase() === 'no comments' ? 0 : Number(m[4]);
        matches.push({
          reviewed: Number(m[1]),
          total: Number(m[2]),
          comments,
          prefix: line.slice(0, m.index),
        });
      }
    }
    if (matches.length !== 1) return null;
    const only = matches[0]!;
    if (NEGATION_BEFORE_MARKER_RE.test(stripInvisible(only.prefix))) return null;
    // Copilot v1 若僅涵蓋部分檔案（reviewed < total）代表覆蓋不全，必須 fail closed。
    const cleanSignal = only.comments === 0 && only.total >= 1 && only.reviewed === only.total;
    return {
      format: 'v1',
      cleanSignal,
      openIssueCount: only.comments,
      reviewedFiles: only.reviewed,
      totalFiles: only.total,
    };
  }

  return null;
}

export function isCopilotReview(body: string): boolean {
  if (typeof body !== 'string') return false;
  if (parseCopilotReview(body) !== null) return true;
  const stripped = stripInvisible(body).replace(/\r\n/g, '\n');
  const lowered = stripped.toLowerCase();
  return lowered.includes('ccr-overview-v2')
    || /^ {0,3}## pull request overview(?:\n|$)/i.test(stripped.replace(/^(?:[ \t]*\n)+/, ''))
    || /copilot reviewed \d+ out of \d+ changed files/i.test(stripped);
}

export function isCleanCopilotReview(review: Review): boolean {
  if (review.state !== 'COMMENTED' && review.state !== 'APPROVED') return false;
  if (review.commit === UNKNOWN_COMMIT_SHA) return false;
  if (isCopilotFailure(review.body)) return false;
  const parsed = parseCopilotReview(review.body);
  if (!parsed || !parsed.cleanSignal) return false;
  return review.inlineCommentCount === 0;
}

export function isInlineCountReviewKind(kind: ReviewKind): boolean {
  return kind === 'gemini' || kind === 'coderabbit' || kind === 'claude' || kind === 'copilot';
}

export function isBotFailureForKind(kind: ReviewKind, body: string): boolean {
  if (kind === 'gemini') return isGeminiFailure(body);
  if (kind === 'coderabbit') return isCodeRabbitFailure(body);
  if (kind === 'claude') return isClaudeFailure(body);
  if (kind === 'copilot') return isCopilotFailure(body);
  return false;
}

export function isCleanBotReviewForKind(kind: ReviewKind, review: Review): boolean {
  if (kind === 'gemini') return isCleanGeminiReview(review);
  if (kind === 'coderabbit') return isCleanCodeRabbitReview(review);
  if (kind === 'claude') return isCleanClaudeReview(review);
  if (kind === 'copilot') return isCleanCopilotReview(review);
  return false;
}

function isBotReviewMarkerForKind(kind: ReviewKind, body: string): boolean {
  if (kind === 'gemini') return isGeminiReview(body);
  if (kind === 'coderabbit') return isCodeRabbitReview(body);
  if (kind === 'claude') return isClaudeReview(body);
  if (kind === 'copilot') return isCopilotReview(body);
  return false;
}

export function reviewTimeInstant(value: string): number {
  const parsed = parseIsoInstant(value, { allowSubMsNonZero: true });
  return parsed === null ? Number.NaN : parsed;
}
export function reviewTiePriority(state: string, isInvalidBotReview: boolean): number {
  // 同時刻衝突必須 fail closed：CHANGES_REQUESTED > DISMISSED > 無效 Bot 摘要／含行內意見審查 > APPROVED。
  if (state === 'CHANGES_REQUESTED') return 4;
  if (state === 'DISMISSED') return 3;
  if (isInvalidBotReview) return 2;
  if (state === 'APPROVED') return 1;
  return 0;
}

export type LatestTrustedReview = {
  review: Review;
  instant: number;
  priority: number;
  isInvalidCodex: boolean;
  isInvalidGemini: boolean;
};

// 由 gate.ts 與 history.ts 共用同一份信任審查排序與過濾邏輯，避免線上門閂與歷史審計對新舊訊號判定漂移。
export function latestTrustedReviews(snapshot: Snapshot, policy: Policy): Map<string, LatestTrustedReview> {
  const trusted = new Set(policy.review.logins);
  const authorNorm = hasInvisibleChars(snapshot.author) ? null : snapshot.author.trim().toLowerCase();
  const latest = new Map<string, LatestTrustedReview>();
  for (const r of snapshot.reviews) {
    // 非 ASCII 帳號（如 Kelvin 符號）不可折疊成 ASCII 政策帳號。
    if (!ASCII_LOGIN_RE.test(r.login)) continue;
    const login = r.login.toLowerCase();
    if (!trusted.has(login) || authorNorm === null || login === authorNorm) continue;
    const instant = reviewTimeInstant(r.at);
    if (!Number.isFinite(instant)) continue;
    const isCodexSum = policy.review.kind === 'codex' && isCodexSummary(r.body);
    const isInvalidCodex = isCodexSum && !completedCodexSummary(r.body);
    const isInlineBotKind = isInlineCountReviewKind(policy.review.kind);
    const isBotSignal =
      isInlineBotKind &&
      (isBotReviewMarkerForKind(policy.review.kind, r.body) ||
        isBotFailureForKind(policy.review.kind, r.body) ||
        (typeof r.inlineCommentCount === 'number' && r.inlineCommentCount > 0));
    const isInvalidBot = isBotSignal && !isCleanBotReviewForKind(policy.review.kind, r);
    const isInvalidGemini = policy.review.kind === 'gemini' && isInvalidBot;
    // 一般 COMMENTED 不撤銷人工 approval；在 codex 與行內意見型 AI 審查模式下，未攜帶對應 bot 審查訊號的單純回覆留言不覆寫既有審查紀錄，但無效／含行內意見／無標題的失敗或配額錯誤 bot 審查必須覆寫。
    if (
      r.state === 'COMMENTED' &&
      (policy.review.kind === 'approval' ||
        (policy.review.kind === 'codex' && !isInvalidCodex && !codexReviewedCommit(r.body)) ||
        (isInlineBotKind && !isBotSignal))
    ) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(r.state)) continue;
    const priority = reviewTiePriority(r.state, isInvalidCodex || isInvalidBot);
    const prev = latest.get(login);
    if (!prev || instant > prev.instant || (instant === prev.instant && priority >= prev.priority)) {
      latest.set(login, { review: r, instant, priority, isInvalidCodex, isInvalidGemini });
    }
  }
  return latest;
}

export function currentReviewers(snapshot: Snapshot, policy: Policy): string[] {
  const baseChangeInstant = snapshot.lastBaseChange ? reviewTimeInstant(snapshot.lastBaseChange) : null;
  return [...latestTrustedReviews(snapshot, policy).entries()].filter(([, entry]) => {
    const r = entry.review;
    if (r.commit !== snapshot.head) return false;
    if (baseChangeInstant !== null && (!Number.isFinite(baseChangeInstant) || entry.instant <= baseChangeInstant)) return false;
    if (policy.review.kind === 'approval') return r.state === 'APPROVED';
    if (isInlineCountReviewKind(policy.review.kind)) return isCleanBotReviewForKind(policy.review.kind, r);
    const stated = codexReviewedCommit(r.body);
    return ['APPROVED', 'COMMENTED'].includes(r.state) && Boolean(stated && snapshot.head.startsWith(stated));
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

export type EvidenceStatus = 'complete' | 'incomplete' | 'stale' | 'unknown' | 'invalid_input';
export type SafeNextAction =
  | 'proceed'
  | 'retry_with_backoff'
  | 'refresh_and_recheck'
  | 'inspect_remote_before_retry'
  | 'fix_input_or_policy'
  | 'fix_pr_or_checks'
  | 'obtain_review'
  | 'resolve_threads'
  | 'request_release_authorization'
  | 'handle_dependents'
  | 'escalate_to_human';
export type RemediationEnvelope = {
  code: string;
  retryable: boolean;
  evidenceStatus: EvidenceStatus;
  safeNextAction: SafeNextAction;
};

type ClassifiedReason = {
  code: string;
  retryable: boolean;
  evidenceStatus: EvidenceStatus;
  safeNextAction: SafeNextAction;
};

function classifyGateReason(
  reason: Reason,
  options?: { purpose?: 'merge' | 'review'; mergeable?: string; mergeState?: string },
): ClassifiedReason {
  switch (reason.code) {
    case 'threadsIncomplete':
      return { code: 'threadsIncomplete', retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'retry_with_backoff' };
    case 'mergeable':
      if ((reason.detail ?? options?.mergeable) === 'UNKNOWN') {
        return { code: 'mergeable', retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'retry_with_backoff' };
      }
      return { code: 'mergeable', retryable: false, evidenceStatus: 'complete', safeNextAction: 'fix_pr_or_checks' };
    case 'mergeState':
      if ((reason.detail ?? options?.mergeState) === 'UNKNOWN') {
        return { code: 'mergeState', retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'retry_with_backoff' };
      }
      return { code: 'mergeState', retryable: false, evidenceStatus: 'complete', safeNextAction: 'fix_pr_or_checks' };
    case 'release':
      return { code: 'release', retryable: false, evidenceStatus: 'complete', safeNextAction: 'request_release_authorization' };
    case 'reviewMissing':
      return { code: 'reviewMissing', retryable: false, evidenceStatus: 'complete', safeNextAction: 'obtain_review' };
    case 'changesRequested':
      return { code: 'changesRequested', retryable: false, evidenceStatus: 'complete', safeNextAction: 'escalate_to_human' };
    case 'threads':
      return { code: 'threads', retryable: false, evidenceStatus: 'complete', safeNextAction: 'resolve_threads' };
    case 'dependents':
      return { code: 'dependents', retryable: false, evidenceStatus: 'complete', safeNextAction: 'handle_dependents' };
    case 'checkMissing':
    case 'checkFailed':
    case 'closed':
    case 'draft':
    case 'base':
      return { code: reason.code, retryable: false, evidenceStatus: 'complete', safeNextAction: 'fix_pr_or_checks' };
    default:
      return { code: 'unknown_blocked', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'escalate_to_human' };
  }
}

// 僅在所有阻擋原因皆屬暫時性計算中或不完整證據時才標記 retryable: true；只要含任一不可自動重試的阻擋因素即 fail-closed。
export function buildGateRemediation(
  decision: Decision,
  options?: { purpose?: 'merge' | 'review'; mergeable?: string; mergeState?: string },
): RemediationEnvelope {
  if (decision.ready && decision.reasons.length === 0) {
    return { code: 'ready', retryable: false, evidenceStatus: 'complete', safeNextAction: 'proceed' };
  }
  if (!decision.reasons.length) {
    return { code: 'unknown_blocked', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'escalate_to_human' };
  }
  const classified = decision.reasons.map((reason) => classifyGateReason(reason, options));
  const retryable = classified.every((item) => item.retryable);
  const evidenceStatus: EvidenceStatus = classified.some((item) => item.evidenceStatus === 'unknown')
    ? 'unknown'
    : classified.some((item) => item.evidenceStatus === 'incomplete')
      ? 'incomplete'
      : 'complete';
  // 混合可重試與不可重試原因時，優先回報第一個不可重試原因，避免代理端誤以為僅靠退避重試即可通過。
  const primary = classified.find((item) => !item.retryable) ?? classified[0]!;
  return {
    code: primary.code,
    retryable,
    evidenceStatus,
    safeNextAction: primary.safeNextAction,
  };
}

// 對未知錯誤或不明寫入結果一律 fail-closed，特別禁止對 publicationUnknown 或已送出寫入指令的 github 錯誤自動重試。
export function buildErrorRemediation(input: {
  errorCode: string;
  detail?: string;
  field?: string;
  mutating?: boolean;
}): RemediationEnvelope {
  if (input.mutating === true && input.errorCode === 'github') {
    return { code: 'write_outcome_unknown', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'inspect_remote_before_retry' };
  }
  switch (input.errorCode) {
    case 'publicationUnknown':
      return { code: 'publication_unknown', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'inspect_remote_before_retry' };
    case 'changed':
      return { code: 'head_changed', retryable: true, evidenceStatus: 'stale', safeNextAction: 'refresh_and_recheck' };
    case 'expectedHead':
      return { code: 'missing_expected_head', retryable: false, evidenceStatus: 'invalid_input', safeNextAction: 'fix_input_or_policy' };
    case 'invalid':
      return { code: 'invalid_input', retryable: false, evidenceStatus: 'invalid_input', safeNextAction: 'fix_input_or_policy' };
    case 'blocked':
      return { code: 'policy_blocked', retryable: false, evidenceStatus: 'complete', safeNextAction: 'fix_pr_or_checks' };
    case 'github':
      switch (input.detail) {
        case 'rate_limit':
          return { code: 'github_rate_limit', retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'retry_with_backoff' };
        case 'transient_network':
          return { code: 'github_transient_error', retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'retry_with_backoff' };
        case 'incomplete_evidence':
          return { code: 'github_incomplete_evidence', retryable: true, evidenceStatus: 'incomplete', safeNextAction: 'retry_with_backoff' };
        case 'auth_or_permission':
          return { code: 'github_auth_error', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'escalate_to_human' };
        case 'not_found':
          return { code: 'github_not_found', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'fix_input_or_policy' };
        case 'malformed_response':
          return { code: 'github_malformed_response', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'escalate_to_human' };
        default:
          return { code: 'github_error', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'escalate_to_human' };
      }
    default:
      return { code: 'internal_error', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'escalate_to_human' };
  }
}
