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

type ListColEntry = { col: number; emptyFirstLine: boolean };

// 依 CommonMark § 5.2 維護巢狀清單項內容欄堆疊，並追蹤首列空白之空清單項（`-`、`1.`）：
// 空清單項緊接空白列即結束，避免 5 空白縮排程式碼誤觸清單圍欄吞噬後續失敗橫幅。
function popDedentedListCols(rawLine: string, listContentCols: ListColEntry[]): void {
  if (IS_BLANK_LINE(rawLine)) {
    while (listContentCols.length > 0 && listContentCols[listContentCols.length - 1]!.emptyFirstLine) {
      listContentCols.pop();
    }
    return;
  }
  const cols = leadingIndentColumns(rawLine).cols;
  while (listContentCols.length > 0 && cols < listContentCols[listContentCols.length - 1]!.col) {
    listContentCols.pop();
  }
  for (const entry of listContentCols) {
    entry.emptyFirstLine = false;
  }
}

function pushListItemCols(rawLine: string, listContentCols: ListColEntry[]): void {
  if (IS_BLANK_LINE(rawLine)) return;
  let rest = rawLine;
  let baseCol = listContentCols.length > 0 ? listContentCols[listContentCols.length - 1]!.col : 0;
  let first = true;
  while (true) {
    const ind = leadingIndentColumns(rest, first ? 0 : baseCol);
    if (ind.cols < baseCol || ind.cols - baseCol > 3) break;
    const afterInd = rest.slice(ind.contentIndex);
    if (THEMATIC_BREAK_RE.test(afterInd)) break;
    const markerMatch = /^([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/.exec(afterInd);
    if (!markerMatch) break;
    const markerEndCol = ind.cols + markerMatch[1]!.length;
    const ws = markerMatch[2] ?? '';
    const remainder = markerMatch[3] ?? '';
    if (ws.length === 0) {
      baseCol = markerEndCol + 1;
      listContentCols.push({ col: baseCol, emptyFirstLine: true });
      break;
    }
    const afterWsCol = advanceColumns(ws, markerEndCol);
    const wsCols = afterWsCol - markerEndCol;
    const isEmptyFirstLine = IS_BLANK_LINE(remainder);
    // 依 CommonMark § 5.2：標記後 1–4 欄空白以實際內容欄為準；5 欄以上屬於清單內縮排程式碼，內容欄為標記結尾 + 1。
    baseCol = wsCols <= 4 && !isEmptyFirstLine ? afterWsCol : markerEndCol + 1;
    listContentCols.push({ col: baseCol, emptyFirstLine: isEmptyFirstLine });
    if (wsCols > 4 || isEmptyFirstLine) break;
    rest = remainder;
    first = false;
  }
}

function isOpeningFence(
  rawLine: string,
  baseMinCol = 0,
  inParagraph = false,
): { ch: '`' | '~'; len: number; minContentCol: number; maxCloseIndent: number } | null {
  const top = leadingIndentColumns(rawLine);
  if (top.cols >= baseMinCol && top.cols - baseMinCol <= 3) {
    const m = /^(`{3,}|~{3,})(.*)$/.exec(rawLine.slice(top.contentIndex));
    if (m) {
      const marker = m[1]!;
      const rest = m[2]!;
      const ch: '`' | '~' = marker[0] === '~' ? '~' : '`';
      // 依 CommonMark § 4.5：反引號圍欄的 info string 不可含反引號（否則屬於同行的多反引號 inline code span）。
      if (ch === '`' && rest.includes('`')) return null;
      return { ch, len: marker.length, minContentCol: baseMinCol, maxCloseIndent: baseMinCol + 3 };
    }
  }
  // 依 CommonMark § 5.2：清單標記後僅 1–4 欄空白內可啟動圍欄；處於進行中段落時僅無序清單或起始為 1 的有序清單可中斷段落（禁止 `2. ``` ` 截斷段落）。
  let rest = rawLine;
  let baseCol = baseMinCol;
  let first = true;
  const listPrefixRe = inParagraph
    ? /^([-+*]|0{0,8}1[.)])([ \t]+)(.*)$/
    : /^([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/;
  while (true) {
    const ind = leadingIndentColumns(rest, first ? 0 : baseCol);
    if (ind.cols < baseCol || ind.cols - baseCol > 3) break;
    const afterInd = rest.slice(ind.contentIndex);
    const markerMatch = listPrefixRe.exec(afterInd);
    if (!markerMatch) break;
    const markerEndCol = ind.cols + markerMatch[1]!.length;
    const afterWsCol = advanceColumns(markerMatch[2]!, markerEndCol);
    const wsCols = afterWsCol - markerEndCol;
    if (wsCols < 1 || wsCols > 4) break;
    baseCol = afterWsCol;
    rest = markerMatch[3]!;
    first = false;
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(rest);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2]!;
      const ch: '`' | '~' = marker[0] === '~' ? '~' : '`';
      if (ch === '`' && info.includes('`')) return null;
      return { ch, len: marker.length, minContentCol: baseCol, maxCloseIndent: baseCol + 3 };
    }
  }
  return null;
}

function isClosingFence(
  rawLine: string,
  fenceChar: '`' | '~',
  fenceLen: number,
  minCloseIndent = 0,
  maxCloseIndent = 3,
): boolean {
  const { cols, contentIndex } = leadingIndentColumns(rawLine);
  // 必須同時滿足 minCloseIndent（清單圍欄內容欄下界）與 maxCloseIndent，避免第 0 欄新圍欄被誤判成關閉清單內圍欄而產生相位反轉。
  if (cols < minCloseIndent || cols > maxCloseIndent) return false;
  const m = /^(`{3,}|~{3,})[ \t]*$/.exec(rawLine.slice(contentIndex));
  if (!m) return false;
  const marker = m[1]!;
  return marker[0] === fenceChar && marker.length >= fenceLen;
}

const RAW_HTML_TYPE1_OPEN_RE = /^ {0,3}<(pre|script|style|textarea|xmp|plaintext)(?=[\t\f >]|$)/i;
const RAW_HTML_TYPE6_OPEN_RE = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|listing|main|menu|menuitem|nav|noembed|noframes|noscript|ol|optgroup|option|p|param|plaintext|search|section|summary|table|tbody|td|template|tfoot|th|thead|title|tr|track|ul|xmp)(?:[\t\f />]|$)/i;
const RAW_HTML_TYPE7_OPEN_RE = /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
// 依 HTML5 § 13.2.5.8 納入 \f（U+000C）作為標籤名稱後合法分隔空白字元，並使用 sticky regex 避免 `text.slice(i)` 在長單行大量標籤上退化成 O(N^2)。
const HTML_TAG_START_Y_RE = /<(\/?)([A-Za-z][A-Za-z0-9-]*)(?=[\t\n\f />]|$)/y;

function matchHtmlTagStartAt(text: string, index: number): RegExpExecArray | null {
  HTML_TAG_START_Y_RE.lastIndex = index;
  return HTML_TAG_START_Y_RE.exec(text);
}
const BLOCK_HTML_TAG_RE = /^(?:address|article|aside|blockquote|br|caption|colgroup|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|legend|li|main|menu|nav|noscript|ol|p|pre|search|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/i;

type RawHtmlBlockState =
  | { kind: 'marker'; closeRe: RegExp; closedOnSameLine: boolean }
  | { kind: 'blank' };

type HtmlTagAttrState =
  | 'beforeAttrName'
  | 'attrName'
  | 'afterAttrName'
  | 'beforeAttrValue'
  | 'unquotedValue'
  | 'doubleQuoted'
  | 'singleQuoted';

// 納入 GitHub GFM 允許的隱藏／引用／程式碼語意容器，以及 HTML5 非渲染／原始文字／異質命名空間元素，防止於容器內偷渡正向收據。
const HTML_CONTAINER_TAGS = [
  'pre',
  'code',
  'details',
  'script',
  'style',
  'textarea',
  'blockquote',
  'rp',
  'samp',
  'kbd',
  'tt',
  'template',
  'noscript',
  'xmp',
  'listing',
  'plaintext',
  'noembed',
  'noframes',
  'iframe',
  'title',
  'svg',
  'math',
] as const;
type HtmlContainerTag = (typeof HTML_CONTAINER_TAGS)[number];

// HTML5 § 13.2.4.2 表格／外部作用域邊界：容器閉合標籤不可跨過未閉合的表格或異質作用域關閉外層容器（如 `<details><table><tr><td></details>`）。
// `__md_table` 為 Markdown GFM 表格列推入的暫態作用域標記，不與任何使用者 HTML 標籤重名。
const HTML_TABLE_SCOPE_TAGS = new Set([
  'applet',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'template',
  'object',
  'marquee',
  'svg',
  'math',
  '__md_table',
]);

// HTML5 § 13.2.4.2 非空特殊類別元素：位於 `<rp>`／`<samp>`／`<kbd>` 上方時，閉合標籤依 "any other end tag" 規則會被忽略。
// `__md_p` 為 Markdown 段落／單列區塊推入的暫態隱含 `<p>` 邊界；刻意排除 void 元素（如 `<br>`、`<img>`），避免永不閉合。
const HTML_SPECIAL_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'body',
  'button',
  'center',
  'colgroup',
  'dd',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hgroup',
  'html',
  'iframe',
  'li',
  'listing',
  'main',
  'menu',
  'nav',
  'noembed',
  'noframes',
  'noscript',
  'ol',
  'p',
  'plaintext',
  'search',
  'section',
  'select',
  'summary',
  'title',
  'ul',
  'xmp',
  '__md_p',
  '__md_li',
]);

// HTML5 會在開啟時自動關閉未閉合 `<p>` 的區塊標籤集合。
const HTML_CLOSES_P_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hgroup', 'hr', 'listing', 'main', 'menu', 'nav', 'ol', 'p', 'plaintext', 'pre',
  'search', 'section', 'table', 'ul', 'xmp',
]);

type PendingHtmlTag =
  | { kind: 'open'; tag: string; attrState: HtmlTagAttrState }
  | { kind: 'close'; tag: string; attrState: HtmlTagAttrState; inlineOnly: boolean }
  | { kind: 'other'; tag: string; isClose: boolean; attrState: HtmlTagAttrState };

type HtmlContainerScannerState = {
  openStack: string[];
  // 增量追蹤堆疊內開啟中的容器與 `<p>` 數量，使 hasOpenHtmlContainer() 與 `HTML_CLOSES_P_TAGS` 在大量 `<div>` 上維持真正 O(1)／O(N)。
  openContainerCount: number;
  openPCount: number;
  // 依 HTML5 §13.2.5.41 跨行持續追蹤原始 HTML 區塊中的未閉合 bogus comment（`</!\n...`、`<?\n...`、`<!\n...`），避免內部 `</details>` 或 `<!--` 造成解析分歧。
  inBogusComment: boolean;
  pendingTag: PendingHtmlTag | null;
};

// 透過 switch 縮窄 HTML 容器標籤名稱，避免使用非 const 的 `as` 型別斷言。
function parseHtmlContainerTag(name: string): HtmlContainerTag | null {
  switch (name.toLowerCase()) {
    case 'pre': return 'pre';
    case 'code': return 'code';
    case 'details': return 'details';
    case 'script': return 'script';
    case 'style': return 'style';
    case 'textarea': return 'textarea';
    case 'blockquote': return 'blockquote';
    case 'rp': return 'rp';
    case 'samp': return 'samp';
    case 'kbd': return 'kbd';
    case 'tt': return 'tt';
    case 'template': return 'template';
    case 'noscript': return 'noscript';
    case 'xmp': return 'xmp';
    case 'listing': return 'listing';
    case 'plaintext': return 'plaintext';
    case 'noembed': return 'noembed';
    case 'noframes': return 'noframes';
    case 'iframe': return 'iframe';
    case 'title': return 'title';
    case 'svg': return 'svg';
    case 'math': return 'math';
    default: return null;
  }
}

function isTrackedStackTag(tag: string): boolean {
  return parseHtmlContainerTag(tag) !== null || HTML_TABLE_SCOPE_TAGS.has(tag) || HTML_SPECIAL_BLOCK_TAGS.has(tag);
}

function createHtmlContainerScannerState(): HtmlContainerScannerState {
  return {
    openStack: [],
    openContainerCount: 0,
    openPCount: 0,
    inBogusComment: false,
    pendingTag: null,
  };
}

function pushOpenStackTag(state: HtmlContainerScannerState, tag: string): void {
  state.openStack.push(tag);
  if (parseHtmlContainerTag(tag) !== null) state.openContainerCount++;
  if (tag === 'p') state.openPCount++;
}

function spliceOpenStack(
  state: HtmlContainerScannerState,
  start: number,
  deleteCount: number,
  ...insert: string[]
): void {
  const removed = state.openStack.splice(start, deleteCount, ...insert);
  for (const tag of removed) {
    if (parseHtmlContainerTag(tag) !== null) state.openContainerCount--;
    if (tag === 'p') state.openPCount--;
  }
  for (const tag of insert) {
    if (parseHtmlContainerTag(tag) !== null) state.openContainerCount++;
    if (tag === 'p') state.openPCount++;
  }
}

function openHtmlTagOnStack(state: HtmlContainerScannerState, rawTagName: string, isSelfClosing: boolean): void {
  const tag = rawTagName.toLowerCase();
  // 外來命名空間（svg/math）支援自閉合斜線；HTML5 容器與區塊元素一律忽略 `/>`。
  if (isSelfClosing && (tag === 'svg' || tag === 'math')) return;
  if (state.openPCount > 0 && HTML_CLOSES_P_TAGS.has(tag)) {
    for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
      const open = state.openStack[idx]!;
      if (open === 'p') {
        spliceOpenStack(state, idx, 1);
        break;
      }
      if (HTML_TABLE_SCOPE_TAGS.has(open) || parseHtmlContainerTag(open) !== null) break;
    }
  }
  if (tag === 'td' || tag === 'th') {
    for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
      const open = state.openStack[idx]!;
      if (open === 'td' || open === 'th') {
        spliceOpenStack(state, idx, 1);
        break;
      }
      if (open === 'tr' || open === 'table' || parseHtmlContainerTag(open) !== null) break;
    }
  } else if (tag === 'tr') {
    for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
      const open = state.openStack[idx]!;
      if (open === 'tr') {
        const tail = state.openStack.slice(idx + 1).filter((t) => parseHtmlContainerTag(t) !== null);
        spliceOpenStack(state, idx, state.openStack.length - idx, ...tail);
        break;
      }
      if (open === 'table' || open === 'tbody' || open === 'thead' || open === 'tfoot') break;
    }
  }
  if (isTrackedStackTag(tag)) {
    pushOpenStackTag(state, tag);
  }
}

function pushTransientMarker(
  state: HtmlContainerScannerState,
  marker: '__md_table' | '__md_p' | '__md_li' | '__md_bq',
): void {
  pushOpenStackTag(state, marker);
}

// 僅彈出最頂端對應的暫態 Markdown 作用域標記，保留在其內部開啟而未閉合的任何 HTML 容器（fail closed）。
function popTransientMarker(
  state: HtmlContainerScannerState,
  marker: '__md_table' | '__md_p' | '__md_li' | '__md_bq',
): void {
  for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
    if (state.openStack[idx] === marker) {
      spliceOpenStack(state, idx, 1);
      return;
    }
  }
}

// 依 HTML5 `</blockquote>` 關閉規則結束 Markdown 引用容器作用域：
// 若上方未跨越表格／異質作用域（如 `<table>`、`<td>`），則一併釋放引用內未閉合之非表格容器；若跨過表格作用域（如 `> <table><tr><td><details>`），則 `</blockquote>` 無效而保留內層容器開啟。
function closeBlockquoteContainerScope(state: HtmlContainerScannerState): void {
  for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
    const open = state.openStack[idx]!;
    if (open === '__md_bq') {
      spliceOpenStack(state, idx, state.openStack.length - idx);
      return;
    }
    if (HTML_TABLE_SCOPE_TAGS.has(open) || open === 'plaintext') return;
  }
}

function syncListSpecialMarkers(state: HtmlContainerScannerState, prevCount: number, nextCount: number): void {
  for (let i = prevCount; i < nextCount; i++) pushTransientMarker(state, '__md_li');
  for (let i = nextCount; i < prevCount; i++) popTransientMarker(state, '__md_li');
}

function clearNonQuotedPendingTag(state: HtmlContainerScannerState): void {
  if (
    state.pendingTag !== null
    && state.pendingTag.attrState !== 'doubleQuoted'
    && state.pendingTag.attrState !== 'singleQuoted'
  ) {
    state.pendingTag = null;
  }
}

function closeHtmlTagOnStack(state: HtmlContainerScannerState, rawTagName: string): void {
  const tag = rawTagName.toLowerCase();
  const containerTag = parseHtmlContainerTag(tag);
  if (containerTag !== null) {
    // HTML5 `<plaintext>` 進入後直達 EOF，任何 `</plaintext>` 皆不可關閉。
    if (containerTag === 'plaintext') return;
    for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
      const open = state.openStack[idx]!;
      if (open === containerTag) {
        // 目標容器上方皆為可隨容器一併結束的非容器、非表格邊界特殊元素，整段彈出避免殘留元素干擾後續判定。
        spliceOpenStack(state, idx, state.openStack.length - idx);
        return;
      }
      if (HTML_TABLE_SCOPE_TAGS.has(open)) return;
      if (
        (containerTag === 'rp' || containerTag === 'samp' || containerTag === 'kbd')
        && HTML_SPECIAL_BLOCK_TAGS.has(open)
      ) return;
      // 目標容器上方若有另一未閉合容器，採 fail-closed 保留外層容器狀態。
      if (parseHtmlContainerTag(open) !== null) return;
    }
    return;
  }
  if (HTML_TABLE_SCOPE_TAGS.has(tag)) {
    for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
      const open = state.openStack[idx]!;
      if (open === tag) {
        const tail = state.openStack.slice(idx + 1).filter((t) => parseHtmlContainerTag(t) !== null);
        spliceOpenStack(state, idx, state.openStack.length - idx, ...tail);
        return;
      }
      if (open === 'table' && tag !== 'table') return;
    }
    return;
  }
  if (HTML_SPECIAL_BLOCK_TAGS.has(tag)) {
    for (let idx = state.openStack.length - 1; idx >= 0; idx--) {
      const open = state.openStack[idx]!;
      if (open === tag) {
        spliceOpenStack(state, idx, 1);
        return;
      }
      if (HTML_TABLE_SCOPE_TAGS.has(open)) return;
    }
  }
}

function findHtmlCommentClose(text: string, fromIndex: number, allowAbruptClose: boolean): { index: number; len: number } | null {
  const stdIdx = text.indexOf('-->', fromIndex);
  if (!allowAbruptClose) return stdIdx === -1 ? null : { index: stdIdx, len: 3 };
  const bangIdx = text.indexOf('--!>', fromIndex);
  if (stdIdx === -1 && bangIdx === -1) return null;
  if (stdIdx !== -1 && (bangIdx === -1 || stdIdx <= bangIdx)) return { index: stdIdx, len: 3 };
  return { index: bangIdx, len: 4 };
}

// 依 HTML5 §13.2.5 屬性狀態機掃描標籤結尾 `>`：區分雙引號、單引號與無引號屬性值，
// 並嚴格依 §13.2.5.40 僅於屬性值外部緊鄰 `>` 的 `/` 回報 selfClosing=true（防止 `<svg id=x/>` 誤判為自閉合）。
function scanHtmlTagEnd(
  text: string,
  startIndex: number,
  initialAttrState: HtmlTagAttrState = 'beforeAttrName',
): { endIndex: number; attrState: HtmlTagAttrState; selfClosing: boolean } {
  let state: HtmlTagAttrState = initialAttrState;
  let sawSelfClosingSlash = false;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i]!;
    const isWs = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
    if (sawSelfClosingSlash) {
      if (ch === '>') return { endIndex: i, attrState: 'beforeAttrName', selfClosing: true };
      // 非 `>` 時依 HTML5 §13.2.5.40 退回 beforeAttrName 重新消費該字元。
      sawSelfClosingSlash = false;
      state = 'beforeAttrName';
    }
    switch (state) {
      case 'beforeAttrName':
        if (isWs) continue;
        if (ch === '/') { sawSelfClosingSlash = true; continue; }
        if (ch === '>') return { endIndex: i, attrState: 'beforeAttrName', selfClosing: false };
        state = 'attrName';
        break;
      case 'attrName':
        if (isWs) state = 'afterAttrName';
        else if (ch === '=') state = 'beforeAttrValue';
        else if (ch === '/') { sawSelfClosingSlash = true; state = 'beforeAttrName'; }
        else if (ch === '>') return { endIndex: i, attrState: 'beforeAttrName', selfClosing: false };
        break;
      case 'afterAttrName':
        if (isWs) continue;
        if (ch === '=') state = 'beforeAttrValue';
        else if (ch === '/') { sawSelfClosingSlash = true; state = 'beforeAttrName'; }
        else if (ch === '>') return { endIndex: i, attrState: 'beforeAttrName', selfClosing: false };
        else state = 'attrName';
        break;
      case 'beforeAttrValue':
        if (isWs) continue;
        if (ch === '"') state = 'doubleQuoted';
        else if (ch === "'") state = 'singleQuoted';
        else if (ch === '>') return { endIndex: i, attrState: 'beforeAttrName', selfClosing: false };
        else state = 'unquotedValue';
        break;
      case 'unquotedValue':
        if (isWs) state = 'beforeAttrName';
        else if (ch === '>') return { endIndex: i, attrState: 'beforeAttrName', selfClosing: false };
        break;
      case 'doubleQuoted':
        if (ch === '"') state = 'beforeAttrName';
        break;
      case 'singleQuoted':
        if (ch === "'") state = 'beforeAttrName';
        break;
    }
  }
  return { endIndex: -1, attrState: state, selfClosing: false };
}

// 僅偵測 CommonMark § 4.6 第 3–7 類原始 HTML 區塊；第 1 類（pre/script/style/textarea）由外層 Layer 1 獨立以 HTML_TYPE1_CLOSE_RE 控制閉合，
// 避免 CommonMark 區塊邊界與 Layer 2 HTML5 引號／註解容器掃描混用。第 3–5 類單行亦標記 closedOnSameLine，避免被當成一般 Markdown 正文放行；
// 依 § 4.6，第 7 類不可中斷進行中段落，須以 allowType7 控管。
function detectRawHtmlBlockStart(line: string, allowType7 = true): RawHtmlBlockState | null {
  if (/^ {0,3}<\?/.test(line)) return { kind: 'marker', closeRe: /\?>/, closedOnSameLine: /\?>/.test(line) };
  if (/^ {0,3}<![A-Z]/.test(line)) return { kind: 'marker', closeRe: />/, closedOnSameLine: />/.test(line) };
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return { kind: 'marker', closeRe: /\]\]>/, closedOnSameLine: /\]\]>/.test(line) };
  if (RAW_HTML_TYPE6_OPEN_RE.test(line) || (allowType7 && RAW_HTML_TYPE7_OPEN_RE.test(line))) {
    return { kind: 'blank' };
  }
  return null;
}

// 供 stripHtmlContainers=false 之 Type 6/7 原始 HTML 區塊移除完整標籤屬性並保留裸標籤（`<tag>`／`</tag>`），
// 防止 `<div title="**Reviewed commit:** \`sha\`">` 透過屬性夾帶假標記，同時保留 `<details>` 內部失敗正文不被遮蔽。
function stripRawHtmlTagAttrs(
  text: string,
  pendingRef: { pending: { tag: string; isClose: boolean; attrState: HtmlTagAttrState } | null },
): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (pendingRef.pending !== null) {
      const p = pendingRef.pending;
      const scan = scanHtmlTagEnd(text, i, p.attrState);
      if (scan.endIndex === -1) {
        pendingRef.pending = { ...p, attrState: scan.attrState };
        return out;
      }
      const isSelfClosing = !p.isClose && scan.selfClosing;
      out += p.isClose ? `</${p.tag}>` : (isSelfClosing ? `<${p.tag}/>` : `<${p.tag}>`);
      pendingRef.pending = null;
      i = scan.endIndex + 1;
      continue;
    }
    if (text[i] === '<') {
      const tagMatch = matchHtmlTagStartAt(text, i);
      if (tagMatch) {
        const isClose = tagMatch[1] === '/';
        const tagLower = tagMatch[2]!.toLowerCase();
        const afterName = i + tagMatch[0]!.length;
        const scan = scanHtmlTagEnd(text, afterName, 'beforeAttrName');
        if (scan.endIndex === -1) {
          pendingRef.pending = { tag: tagLower, isClose, attrState: scan.attrState };
          return out;
        }
        const isSelfClosing = !isClose && scan.selfClosing;
        out += isClose ? `</${tagLower}>` : (isSelfClosing ? `<${tagLower}/>` : `<${tagLower}>`);
        i = scan.endIndex + 1;
        continue;
      }
    }
    out += text[i]!;
    i++;
  }
  return out;
}

function stripCommentsAndInlineCode(
  line: string,
  initiallyInComment: boolean,
  isMarkdownContext: boolean,
  allowAbruptClose: boolean,
  initialTagAttrState: HtmlTagAttrState | null = null,
  initiallyInBogusComment = false,
): { activeText: string; inComment: boolean; inBogusComment: boolean } {
  let out = '';
  let inComment = initiallyInComment;
  let inBogusComment = initiallyInBogusComment;
  let i = 0;
  // 若前一行留有未閉合的跨行 HTML 標籤（如 `<span\n  title="<!--">`），必須先完成該標籤掃描以免屬性內的 `<!--` 誤啟註解。
  if (!inComment && !inBogusComment && initialTagAttrState !== null) {
    const pendingScan = scanHtmlTagEnd(line, 0, initialTagAttrState);
    if (pendingScan.endIndex === -1) {
      return { activeText: line, inComment: false, inBogusComment: false };
    }
    out += line.slice(0, pendingScan.endIndex + 1);
    i = pendingScan.endIndex + 1;
  }
  while (i < line.length) {
    if (inBogusComment) {
      const gtIdx = line.indexOf('>', i);
      if (gtIdx === -1) return { activeText: out, inComment: false, inBogusComment: true };
      inBogusComment = false;
      i = gtIdx + 1;
      continue;
    }
    if (inComment) {
      const close = findHtmlCommentClose(line, i, allowAbruptClose);
      if (!close) return { activeText: out, inComment: true, inBogusComment: false };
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
      if (!close) return { activeText: out, inComment: true, inBogusComment: false };
      i = close.index + close.len;
      continue;
    }
    // HTML5 bogus comment（`<?...>`、非註解 `<!...>`、`</!...>`／非字母閉合標籤）：在原始 HTML 區塊中依 §13.2.5.41 跨行持續吞噬至第一個 `>`，
    // 防止 `</!\n</details>` 關閉容器或 `</!\n<!--\n>` 誤開幽靈 Layer 2 註解。
    if (
      line[i] === '<'
      && (
        line[i + 1] === '?'
        || (line[i + 1] === '!' && !line.startsWith('<!--', i))
        || (line[i + 1] === '/' && i + 2 < line.length && !/[A-Za-z>]/.test(line[i + 2]!))
      )
      && (!isMarkdownContext || !isEscapedAt(line, i))
    ) {
      const gtIdx = line.indexOf('>', i + 2);
      if (gtIdx === -1) return { activeText: out, inComment: false, inBogusComment: !isMarkdownContext };
      i = gtIdx + 1;
      continue;
    }
    // 跳過一般 HTML 標籤內的引號屬性值（如 `<span title="<!--">`），避免屬性中的 `<!--` 誤啟註解狀態。
    if (line[i] === '<') {
      const tagStart = matchHtmlTagStartAt(line, i);
      if (tagStart) {
        const afterName = i + tagStart[0]!.length;
        const tagScan = scanHtmlTagEnd(line, afterName, 'beforeAttrName');
        if (tagScan.endIndex !== -1) {
          out += line.slice(i, tagScan.endIndex + 1);
          i = tagScan.endIndex + 1;
          continue;
        }
        // 跨行未閉合標籤延伸至行尾，保留原字元供容器掃描器接手跨行屬性狀態。
        out += line.slice(i);
        return { activeText: out, inComment: false, inBogusComment: false };
      }
    }
    out += line[i]!;
    i++;
  }
  return { activeText: out, inComment, inBogusComment };
}

function hasOpenHtmlContainer(state: HtmlContainerScannerState): boolean {
  if (state.openContainerCount > 0) return true;
  if (state.pendingTag !== null) {
    if (state.pendingTag.kind === 'open' && parseHtmlContainerTag(state.pendingTag.tag) !== null) return true;
    // 無論 open/close/other，只要跨行停留在引號屬性值內（如 `<div title="\n<receipt>\n">` 或 `<span title="\n<receipt>\n">`），皆視為容器內部；
    // 一般無引號誤觸（如良性文字 `Verified i <n in loop.`）不應阻擋後續收據。
    if (state.pendingTag.attrState === 'doubleQuoted' || state.pendingTag.attrState === 'singleQuoted') {
      return true;
    }
  }
  return false;
}

function formatBareHtmlTag(tag: string, isClose: boolean, isSelfClosing = false): string {
  return isClose ? `</${tag}>` : (isSelfClosing ? `<${tag}/>` : `<${tag}>`);
}

// 追蹤 HTML 容器與 HTML5 作用域／特殊元素堆疊，並依是否處於原始 HTML 區塊區分 CommonMark § 6.6 行內閉合與 HTML5 閉合語意；
// 當 collectOutside 為 true 時，同步回傳僅保留容器外部的有效字元，且對非容器完整標籤一律輸出無屬性裸標籤（`<tag>`／`</tag>`），
// 既防範 `**Revie<div></div>wed commit:**` 拼接偽造，亦阻斷 `<span title="**Reviewed commit:** \`sha\`">` 屬性偷渡。
function scanHtmlContainers(
  text: string,
  state: HtmlContainerScannerState,
  collectOutside = false,
  inRawHtmlBlock = true,
): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (state.inBogusComment) {
      const gtIdx = text.indexOf('>', i);
      if (gtIdx === -1) return out;
      state.inBogusComment = false;
      i = gtIdx + 1;
      continue;
    }
    if (state.pendingTag !== null) {
      const pending = state.pendingTag;
      if (pending.kind === 'close' && pending.inlineOnly) {
        // CommonMark § 6.6 行內閉合標籤僅容許空白與 `>`；遇到任何屬性字元或斜線即失效且不關閉容器。
        let j = i;
        while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
        if (j === text.length) return out;
        if (text[j] === '>') {
          const wasOpen = hasOpenHtmlContainer(state);
          closeHtmlTagOnStack(state, pending.tag);
          state.pendingTag = null;
          if (collectOutside) {
            if (wasOpen && !hasOpenHtmlContainer(state)) {
              out += '\ufffd';
            } else if (!wasOpen && parseHtmlContainerTag(pending.tag) === null) {
              out += formatBareHtmlTag(pending.tag, true);
            }
          }
          i = j + 1;
          continue;
        }
        state.pendingTag = null;
        continue;
      }
      // 若在非引號狀態下於下一行遇到新 `<`（如良性 `Check x <p` 或 `i <n` 後緊接 `<details>`），
      // 該 `<` 不屬 CommonMark 屬性字元，先結束偽 pendingTag 並從該 `<` 重新掃描以免吞掉真正容器。
      if (
        (pending.kind === 'other' || !inRawHtmlBlock)
        && pending.attrState !== 'doubleQuoted'
        && pending.attrState !== 'singleQuoted'
        && pending.attrState !== 'unquotedValue'
      ) {
        const ltIdx = text.indexOf('<', i);
        const gtIdx = text.indexOf('>', i);
        const dqIdx = text.indexOf('"', i);
        const sqIdx = text.indexOf("'", i);
        const firstQuote = dqIdx === -1 ? sqIdx : (sqIdx === -1 ? dqIdx : Math.min(dqIdx, sqIdx));
        if (ltIdx !== -1 && (gtIdx === -1 || ltIdx < gtIdx) && (firstQuote === -1 || ltIdx < firstQuote)) {
          state.pendingTag = null;
          i = ltIdx;
          continue;
        }
      }
      const scan = scanHtmlTagEnd(text, i, pending.attrState);
      if (scan.endIndex === -1) {
        state.pendingTag = { ...pending, attrState: scan.attrState };
        return out;
      }
      if (pending.kind === 'open') {
        const wasOpen = hasOpenHtmlContainer(state);
        const isSelfClosing = scan.selfClosing;
        openHtmlTagOnStack(state, pending.tag, isSelfClosing);
        state.pendingTag = null;
        if (collectOutside && !wasOpen && parseHtmlContainerTag(pending.tag) === null) {
          out += formatBareHtmlTag(pending.tag, false, isSelfClosing);
        }
      } else if (pending.kind === 'close') {
        const wasOpen = hasOpenHtmlContainer(state);
        closeHtmlTagOnStack(state, pending.tag);
        state.pendingTag = null;
        // 跨行閉合標籤歸零退出容器時，比照單行閉合插入置換字元，防止以跨行容器切割文字拼接成假標記。
        if (collectOutside) {
          if (wasOpen && !hasOpenHtmlContainer(state)) {
            out += '\ufffd';
          } else if (!wasOpen && parseHtmlContainerTag(pending.tag) === null) {
            out += formatBareHtmlTag(pending.tag, true);
          }
        }
      } else {
        const wasOpen = hasOpenHtmlContainer(state);
        const isSelfClosing = !pending.isClose && scan.selfClosing;
        state.pendingTag = null;
        if (collectOutside && !wasOpen) {
          out += formatBareHtmlTag(pending.tag, pending.isClose, isSelfClosing);
        }
      }
      i = scan.endIndex + 1;
      continue;
    }

    const insideContainer = hasOpenHtmlContainer(state);
    if (collectOutside && !insideContainer && text[i] === '`' && !isEscapedAt(text, i)) {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === '`') runEnd++;
      const tickLen = runEnd - i;
      let search = runEnd;
      let closeStart = -1;
      while (search < text.length) {
        if (text[search] !== '`') { search++; continue; }
        let closeEnd = search;
        while (closeEnd < text.length && text[closeEnd] === '`') closeEnd++;
        if (closeEnd - search === tickLen) { closeStart = search; break; }
        search = closeEnd;
      }
      if (closeStart !== -1) {
        out += text.slice(i, closeStart + tickLen);
        i = closeStart + tickLen;
        continue;
      }
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }

    if (text[i] === '<') {
      // 在原始 HTML 語境中吞噬 HTML5 bogus comment（`<?...>`、`<!...>`、`</!...>`），防止其內部的 `</details>` 關閉外層容器。
      if (
        inRawHtmlBlock
        && (
          text[i + 1] === '?'
          || (text[i + 1] === '!' && !text.startsWith('<!--', i))
          || (text[i + 1] === '/' && i + 2 < text.length && !/[A-Za-z>]/.test(text[i + 2]!))
        )
      ) {
        const gtIdx = text.indexOf('>', i + 2);
        if (gtIdx === -1) {
          state.inBogusComment = true;
          return out;
        }
        i = gtIdx + 1;
        continue;
      }
      const tagMatch = matchHtmlTagStartAt(text, i);
      if (tagMatch) {
        const isClose = tagMatch[1] === '/';
        const tagLower = tagMatch[2]!.toLowerCase();
        const trackedTag = isTrackedStackTag(tagLower) ? tagLower : null;
        const afterName = i + tagMatch[0]!.length;

        // 非原始 HTML 區塊內的行內閉合標籤必須嚴格符合 CommonMark § 6.6 (`</tag[ \t]*>`)，
        // 禁止 `Hidden </details x>` 或 `Hidden </details/>` 提前關閉仍在摺疊中的 `<details>`。
        if (isClose && trackedTag !== null && !inRawHtmlBlock) {
          let j = afterName;
          while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
          if (j === text.length) {
            state.pendingTag = { kind: 'close', tag: trackedTag, attrState: 'beforeAttrName', inlineOnly: true };
            return out;
          }
          if (text[j] === '>') {
            const wasOpen = hasOpenHtmlContainer(state);
            closeHtmlTagOnStack(state, trackedTag);
            if (collectOutside) {
              if (wasOpen && !hasOpenHtmlContainer(state)) {
                out += '\ufffd';
              } else if (!wasOpen && parseHtmlContainerTag(trackedTag) === null) {
                out += formatBareHtmlTag(trackedTag, true);
              }
            }
            i = j + 1;
            continue;
          }
          if (collectOutside && !insideContainer) out += '<';
          i++;
          continue;
        }

        const scan = scanHtmlTagEnd(text, afterName, 'beforeAttrName');
        if (scan.endIndex === -1) {
          if (trackedTag !== null) {
            state.pendingTag = isClose
              ? { kind: 'close', tag: trackedTag, attrState: scan.attrState, inlineOnly: false }
              : { kind: 'open', tag: trackedTag, attrState: scan.attrState };
            return out;
          }
          // 行內 Markdown 語境中未帶引號且無結尾 `>` 的 `<n` 不構成合法 HTML 標籤，維持字面 `<` 避免吃掉後續行。
          if (!inRawHtmlBlock && scan.attrState !== 'doubleQuoted' && scan.attrState !== 'singleQuoted') {
            if (collectOutside && !insideContainer) out += '<';
            i++;
            continue;
          }
          state.pendingTag = { kind: 'other', tag: tagLower, isClose, attrState: scan.attrState };
          return out;
        }
        if (trackedTag !== null) {
          const wasOpen = hasOpenHtmlContainer(state);
          if (isClose) {
            closeHtmlTagOnStack(state, trackedTag);
            // 容器歸零退出時插入置換字元，防止以容器分割文字再拼接成假標記；非容器追蹤標籤輸出裸標籤防範 `<div></div>` 拼接。
            if (collectOutside) {
              if (wasOpen && !hasOpenHtmlContainer(state)) {
                out += '\ufffd';
              } else if (!wasOpen && parseHtmlContainerTag(trackedTag) === null) {
                out += formatBareHtmlTag(trackedTag, true);
              }
            }
          } else {
            const isSelfClosing = scan.selfClosing;
            openHtmlTagOnStack(state, trackedTag, isSelfClosing);
            if (collectOutside && !wasOpen && parseHtmlContainerTag(trackedTag) === null) {
              out += formatBareHtmlTag(trackedTag, false, isSelfClosing);
            }
          }
        } else if (collectOutside && !insideContainer) {
          const isSelfClosing = !isClose && scan.selfClosing;
          out += formatBareHtmlTag(tagLower, isClose, isSelfClosing);
        }
        i = scan.endIndex + 1;
        continue;
      }
    }

    if (collectOutside && !insideContainer) {
      out += text[i]!;
    }
    i++;
  }
  return out;
}

function isBlockquoteLine(line: string): boolean {
  const ind = leadingIndentColumns(line);
  return ind.cols <= 3 && line[ind.contentIndex] === '>';
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}|\t)/.test(line);
}

// 依 CommonMark § 5.2：清單標記後緊接 >= 5 欄空白與非空字元時，該內容屬於清單內的縮排程式碼區塊（`<pre><code>`），不可當成有效正文。
function isListIndentedCodeLine(line: string, baseMinCol = 0): boolean {
  if (IS_BLANK_LINE(line)) return false;
  let rest = line;
  let baseCol = baseMinCol;
  let first = true;
  while (true) {
    const ind = leadingIndentColumns(rest, first ? 0 : baseCol);
    if (ind.cols < baseCol || ind.cols - baseCol > 3) return false;
    const afterInd = rest.slice(ind.contentIndex);
    if (THEMATIC_BREAK_RE.test(afterInd)) return false;
    const markerMatch = /^([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(afterInd);
    if (!markerMatch) return false;
    const markerEndCol = ind.cols + markerMatch[1]!.length;
    const afterWsCol = advanceColumns(markerMatch[2]!, markerEndCol);
    const wsCols = afterWsCol - markerEndCol;
    const remainder = markerMatch[3]!;
    if (IS_BLANK_LINE(remainder)) return false;
    if (wsCols >= 5) return true;
    baseCol = afterWsCol;
    rest = remainder;
    first = false;
  }
}

function hasAnyListItemAt(line: string, baseMinCol = 0): boolean {
  const ind = leadingIndentColumns(line);
  if (ind.cols < baseMinCol || ind.cols - baseMinCol > 3) return false;
  const afterInd = line.slice(ind.contentIndex);
  if (THEMATIC_BREAK_RE.test(afterInd)) return false;
  return ANY_LIST_ITEM_RE.test(afterInd);
}

const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_RE = /^ {0,3}(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const ANY_LIST_ITEM_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const EMPTY_LIST_ITEM_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]*$/;
const GFM_TABLE_DELIM_RE = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const LEADING_PIPE_LINE_RE = /^ {0,3}\|/;
// 依 CommonMark 0.31.2 §5.2，僅非空無序清單項或起始編號為 1（含前導零、總長不超過 9 位）的非空有序清單項可中斷段落。
const LIST_ITEM_RE = /^ {0,3}(?:[-+*]|0{0,8}1[.)])[ \t]+\S/;
// 涵蓋 CommonMark 0.31.2 §4.6 第 1 類原始 HTML 區塊（pre/script/style/textarea）與 HTML5 原始文字容器（xmp/plaintext）。
// GFM §6.11 會轉義禁用標籤（script/style/textarea），故正向乾淨證據排除全部；
// 負向阻擋／重複檢查額外以 onlyPreHtmlBlock 僅排除 <pre>，且閉合條件對 pre/script/style/textarea 維持 CommonMark §4.6、對 xmp 要求 </xmp>、對 plaintext 永不閉合。
const HTML_TYPE1_OPEN_RE = /^ {0,3}<(?:pre|script|style|textarea|xmp|plaintext)(?:[\t\f >]|$)/i;
const HTML_PRE_OPEN_RE = /^ {0,3}<pre(?:[\t\f >]|$)/i;
const HTML_TYPE1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_XMP_OPEN_RE = /^ {0,3}<xmp(?:[\t\f >]|$)/i;
const HTML_XMP_CLOSE_RE = /<\/xmp>/i;
const HTML_PLAINTEXT_OPEN_RE = /^ {0,3}<plaintext(?:[\t\f >]|$)/i;
const HTML_DISALLOWED_TYPE1_RE = /<(?:script|style|textarea|xmp|plaintext)(?:[\t\f >]|$)/im;

function type1CloseReForOpenLine(line: string): RegExp | null {
  if (HTML_PLAINTEXT_OPEN_RE.test(line)) return null;
  if (HTML_XMP_OPEN_RE.test(line)) return HTML_XMP_CLOSE_RE;
  return HTML_TYPE1_CLOSE_RE;
}

// 涵蓋 CommonMark 0.31.2 §4.6 第 1–6 類可中斷段落的 HTML 區塊開頭；第 1 類僅接受開頭標籤，不含閉合或自閉合標籤。
const HTML_BLOCK_OPENER_RE = /^ {0,3}<(?:!--|\?|![A-Z]|!\[CDATA\[|(?:pre|script|style|textarea|xmp|plaintext)(?:[\t\f >]|$)|\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|listing|main|menu|menuitem|nav|noembed|noframes|noscript|ol|optgroup|option|p|param|plaintext|search|section|summary|table|tbody|td|template|tfoot|th|thead|title|tr|track|ul|xmp)(?:[\s/>]|$))/i;

function isNonParagraphBlock(line: string, baseMinCol = 0, inParagraph = false): boolean {
  return isOpeningFence(line, baseMinCol, inParagraph) !== null
    || ATX_HEADING_RE.test(line)
    || THEMATIC_BREAK_RE.test(line)
    || HTML_BLOCK_OPENER_RE.test(line);
}

function isParagraphInterruptingBlock(line: string, baseMinCol = 0): boolean {
  return isNonParagraphBlock(line, baseMinCol, true) || LIST_ITEM_RE.test(line);
}

// 依 GFM § 4.10 切分表格列儲存格：支援 0–3 空白前導縮排、可選外框管線與 `\|` 跳脫管線（還原為字面 `|`）。
function splitGfmTableRowCells(line: string, requireOuterOrPipe = false): string[] | null {
  if (!/^ {0,3}\S/.test(line)) return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (requireOuterOrPipe && !trimmed.includes('|')) return null;
  const parts: string[] = [];
  let cur = '';
  let sawUnescapedPipe = false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '|' && !isEscapedAt(trimmed, i)) {
      sawUnescapedPipe = true;
      parts.push(cur);
      cur = '';
    } else {
      cur += trimmed[i]!;
    }
  }
  parts.push(cur);
  if (requireOuterOrPipe && !sawUnescapedPipe) return null;
  if (parts.length > 1 && parts[0]!.trim() === '' && trimmed.startsWith('|')) parts.shift();
  if (
    parts.length > 1
    && parts[parts.length - 1]!.trim() === ''
    && trimmed.endsWith('|')
    && !isEscapedAt(trimmed, trimmed.length - 1)
  ) {
    parts.pop();
  }
  return parts.map((cell) => cell.replace(/\\\|/g, '|').trim());
}

// 依 GFM § 4.10 計算表格欄位數：僅以未跳脫之 `|` 切分，並略過首尾可選外框管線。
function countGfmTableCells(line: string): number {
  const cells = splitGfmTableRowCells(line, false);
  return cells === null ? 0 : cells.length;
}

function isGfmTableDelimiterRow(line: string): boolean {
  if (!GFM_TABLE_DELIM_RE.test(line)) return false;
  // 純 `---` 不含 `|` 或 `:` 屬於 Setext 標題底線而非 GFM 表格分隔列。
  return line.includes('|') || line.includes(':');
}

// 偵測 GFM § 4.10 表格起點（含清單項內表格如 `- | Note |\n  | --- |` 與縮排清單內容欄 `activeListCol()`）。
function isGfmTableStart(
  headerLine: string,
  delimLine: string | undefined,
  baseMinCol = 0,
  inParagraph = false,
): { tableMinCol: number; headerRest: string } | null {
  if (delimLine === undefined || IS_BLANK_LINE(headerLine) || IS_BLANK_LINE(delimLine)) return null;
  let tableMinCol = baseMinCol;
  let headerRest = headerLine;
  let first = true;
  while (true) {
    const ind = leadingIndentColumns(headerRest, first ? 0 : tableMinCol);
    if (ind.cols < tableMinCol || ind.cols - tableMinCol > 3) return null;
    const afterInd = headerRest.slice(ind.contentIndex);
    if (THEMATIC_BREAK_RE.test(afterInd)) return null;
    const listRe = inParagraph ? /^(?:[-+*]|0{0,8}1[.)])([ \t]+)(.+)$/ : /^([-+*]|\d{1,9}[.)])([ \t]+)(.+)$/;
    const lm = listRe.exec(afterInd);
    if (!lm) {
      headerRest = afterInd;
      break;
    }
    const markerLen = inParagraph ? afterInd.length - lm[1]!.length - lm[2]!.length : lm[1]!.length;
    const ws = inParagraph ? lm[1]! : lm[2]!;
    const rem = inParagraph ? lm[2]! : lm[3]!;
    const markerEndCol = ind.cols + markerLen;
    const afterWsCol = advanceColumns(ws, markerEndCol);
    const wsCols = afterWsCol - markerEndCol;
    if (wsCols < 1 || wsCols > 4 || IS_BLANK_LINE(rem)) return null;
    tableMinCol = afterWsCol;
    headerRest = rem;
    first = false;
  }
  if (
    IS_BLANK_LINE(headerRest)
    || isBlockquoteLine(headerRest)
    || isNonParagraphBlock(headerRest, 0)
    || EMPTY_LIST_ITEM_RE.test(headerRest)
  ) {
    return null;
  }
  const delimInd = leadingIndentColumns(delimLine);
  if (delimInd.cols < tableMinCol || delimInd.cols - tableMinCol > 3) return null;
  const delimRest = delimLine.slice(delimInd.contentIndex);
  if (!isGfmTableDelimiterRow(delimRest)) return null;
  const headerCells = countGfmTableCells(headerRest);
  const delimCells = countGfmTableCells(delimRest);
  return headerCells >= 1 && headerCells === delimCells ? { tableMinCol, headerRest } : null;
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
function blockquoteStartsParagraph(afterMarkers: string, continuingParagraph = false, baseMinCol = 0): boolean {
  return !IS_BLANK_LINE(afterMarkers)
    && (continuingParagraph || !isIndentedCodeLine(afterMarkers))
    && !isNonParagraphBlock(afterMarkers, baseMinCol);
}

// 統一追蹤引用區塊內的段落、深度、清單內容欄、程式碼圍欄與原始 HTML 區塊狀態，確保兩列清單圍欄、Setext 標題、原始 HTML 與 5 空白清單程式碼能正確重置 lazy continuation。
type BlockquoteTracker = {
  inParagraph: boolean;
  depth: number;
  listCols: ListColEntry[];
  fence: { ch: '`' | '~'; len: number; minContentCol: number; maxCloseIndent: number; depth: number } | null;
  inType1Html: boolean;
  type1CloseRe: RegExp | null;
  rawHtml: RawHtmlBlockState | null;
  htmlDepth: number;
};

function createBlockquoteTracker(): BlockquoteTracker {
  return { inParagraph: false, depth: 0, listCols: [], fence: null, inType1Html: false, type1CloseRe: null, rawHtml: null, htmlDepth: 0 };
}

function resetBlockquoteTracker(bq: BlockquoteTracker): void {
  bq.inParagraph = false;
  bq.depth = 0;
  bq.listCols.length = 0;
  bq.fence = null;
  bq.inType1Html = false;
  bq.type1CloseRe = null;
  bq.rawHtml = null;
  bq.htmlDepth = 0;
}

function processBlockquoteLine(bq: BlockquoteTracker, line: string, emptyListStartsParagraph = true): void {
  const stripped = stripBlockquotePrefix(line);
  if (bq.fence !== null) {
    if (stripped.depth < bq.fence.depth) {
      bq.fence = null;
    } else {
      const fence = bq.fence;
      if (fence.minContentCol > 0 && !IS_BLANK_LINE(stripped.content) && leadingIndentColumns(stripped.content).cols < fence.minContentCol) {
        bq.fence = null;
      } else if (isClosingFence(stripped.content, fence.ch, fence.len, fence.minContentCol, fence.maxCloseIndent)) {
        bq.fence = null;
        bq.inParagraph = false;
        bq.depth = stripped.depth;
        return;
      } else {
        bq.inParagraph = false;
        return;
      }
    }
  }
  if (bq.inType1Html) {
    if (stripped.depth < bq.htmlDepth) {
      bq.inType1Html = false;
      bq.type1CloseRe = null;
    } else {
      bq.inParagraph = false;
      if (bq.type1CloseRe !== null && bq.type1CloseRe.test(stripped.content)) {
        bq.inType1Html = false;
        bq.type1CloseRe = null;
      }
      return;
    }
  }
  if (bq.rawHtml !== null) {
    if (stripped.depth < bq.htmlDepth) {
      bq.rawHtml = null;
    } else {
      bq.inParagraph = false;
      if (bq.rawHtml.kind === 'blank') {
        if (IS_BLANK_LINE(stripped.content)) bq.rawHtml = null;
      } else if (bq.rawHtml.closeRe.test(stripped.content)) {
        bq.rawHtml = null;
      }
      return;
    }
  }
  if (IS_BLANK_LINE(stripped.content)) {
    bq.inParagraph = false;
    bq.depth = 0;
    bq.listCols.length = 0;
    return;
  }
  if (stripped.depth !== bq.depth) {
    bq.listCols.length = 0;
  }
  const continuing = bq.inParagraph && stripped.depth <= bq.depth;
  popDedentedListCols(stripped.content, bq.listCols);
  const activeBqCol = bq.listCols.length > 0 ? bq.listCols[bq.listCols.length - 1]!.col : 0;
  const openFence = isOpeningFence(stripped.content, activeBqCol, continuing);
  if (openFence) {
    pushListItemCols(stripped.content, bq.listCols);
    bq.fence = { ...openFence, depth: stripped.depth };
    bq.inParagraph = false;
    bq.depth = stripped.depth;
    return;
  }
  if (RAW_HTML_TYPE1_OPEN_RE.test(stripped.content)) {
    const closeRe = type1CloseReForOpenLine(stripped.content);
    if (closeRe === null || !closeRe.test(stripped.content)) {
      bq.inType1Html = true;
      bq.type1CloseRe = closeRe;
      bq.htmlDepth = stripped.depth;
    }
    bq.inParagraph = false;
    bq.depth = stripped.depth;
    return;
  }
  const bqRawHtml = detectRawHtmlBlockStart(stripped.content, !continuing);
  if (bqRawHtml) {
    if (bqRawHtml.kind === 'blank' || !bqRawHtml.closedOnSameLine) {
      bq.rawHtml = bqRawHtml;
      bq.htmlDepth = stripped.depth;
    }
    bq.inParagraph = false;
    bq.depth = stripped.depth;
    return;
  }
  // Setext 標題底線（如 `> Title\n> ===`）會結束進行中段落，後續無引用列不再屬 lazy continuation。
  if (continuing) {
    const ind = leadingIndentColumns(stripped.content);
    if (ind.cols >= activeBqCol && ind.cols - activeBqCol <= 3 && SETEXT_UNDERLINE_RE.test(stripped.content.slice(ind.contentIndex))) {
      bq.inParagraph = false;
      bq.depth = stripped.depth;
      return;
    }
  }
  if (!continuing) {
    const ind = leadingIndentColumns(stripped.content);
    if (ind.cols >= activeBqCol + 4 || isListIndentedCodeLine(stripped.content, activeBqCol)) {
      bq.inParagraph = false;
      bq.depth = stripped.depth;
      return;
    }
    if (!emptyListStartsParagraph && ind.cols >= activeBqCol && ind.cols - activeBqCol <= 3 && EMPTY_LIST_ITEM_RE.test(stripped.content.slice(ind.contentIndex))) {
      pushListItemCols(stripped.content, bq.listCols);
      bq.inParagraph = false;
      bq.depth = stripped.depth;
      return;
    }
  }
  if (blockquoteStartsParagraph(stripped.content, continuing, activeBqCol)) {
    pushListItemCols(stripped.content, bq.listCols);
    // 較淺層可中斷清單項依 CommonMark §5.1–§5.2 會關閉內層引用並於較淺層開啟新段落；非中斷列則保留原深度以維持 fail-closed。
    bq.depth = bq.inParagraph && stripped.depth < bq.depth && LIST_ITEM_RE.test(stripped.content)
      ? stripped.depth
      : (bq.inParagraph ? Math.max(bq.depth, stripped.depth) : stripped.depth);
    bq.inParagraph = true;
  } else {
    bq.inParagraph = false;
    bq.depth = 0;
    bq.listCols.length = 0;
  }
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

// 依 CommonMark 順序先追蹤程式碼圍欄、引用（含 §5.1 lazy continuation）、GFM §4.10 表格與縮排區塊，再於有效段落內左至右同步解析 inline code span 與單一統一 HTML 註解狀態：
// 既避免圍欄或行內反引號中的字面 `<!--` 吞掉後續合法標記，也擋下註解、引用與程式碼區段內的假標記。
function activeMarkdownLines(
  body: string,
  options: {
    stripQuotesAndIndent?: boolean;
    stripInlineCode?: boolean;
    maskAllInlineCode?: boolean;
    onlyPreHtmlBlock?: boolean;
    stripRawHtmlType1?: boolean;
    stripHtmlContainers?: boolean;
    allowAbruptHtmlCommentClose?: boolean;
    splitLeadingPipeLines?: boolean;
    emptyListStartsBqParagraph?: boolean;
  } = {},
): string[] {
  const workLines = body.split('\n');
  const active: string[] = [];
  const stripQuotes = Boolean(options.stripQuotesAndIndent);
  const stripType1 = options.stripRawHtmlType1 !== false;
  const openHtmlRe = options.onlyPreHtmlBlock ? HTML_PRE_OPEN_RE : HTML_TYPE1_OPEN_RE;
  // CommonMark §4.6 第 1 類區塊一律在任一 </pre>/</script>/</style>/</textarea> 處結束，即使僅排除 <pre> 亦不可縮窄閉合條件。
  const closeHtmlRe = HTML_TYPE1_CLOSE_RE;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceMinContentCol = 0;
  let fenceMaxCloseIndent = 3;
  const listContentCols: ListColEntry[] = [];
  const activeListCol = () => (listContentCols.length > 0 ? listContentCols[listContentCols.length - 1]!.col : 0);
  // 分離 Layer 1（CommonMark §4.6 Type 2 頂層 `<!--` 註解區塊，任意列 `-->` 皆為原始 HTML）與
  // Layer 2（由 Type 1/6/7 原始 HTML 區塊外溢的 HTML5 註解：一般 Markdown 段落的 `-->` 會被轉義為 `--&gt;`，絕不可關閉 Layer 2 註解）。
  let inType2CommentBlock = false;
  let inHtml5Comment = false;
  let inBogusComment = false;
  let inHtmlCodeBlock = false;
  let inHtmlCodeBlockCloseRe: RegExp | null = null;
  let inGfmTable = false;
  let gfmTableMinCol = 0;
  let rawHtmlBlock: RawHtmlBlockState | null = null;
  const bq = createBlockquoteTracker();
  let bqScopeOpen = false;
  const containerState = createHtmlContainerScannerState();
  const rawAttrPending: { pending: { tag: string; isClose: boolean; attrState: HtmlTagAttrState } | null } = { pending: null };
  const allowAbrupt = Boolean(options.allowAbruptHtmlCommentClose);
  const stripTagAttrs = Boolean(options.stripInlineCode || options.stripHtmlContainers || options.maskAllInlineCode);
  const splitLeadingPipe = Boolean(options.splitLeadingPipeLines);
  const emptyListStartsBq = options.emptyListStartsBqParagraph !== false;

  const leaveBqScope = () => {
    if (bqScopeOpen) {
      if (options.stripHtmlContainers) closeBlockquoteContainerScope(containerState);
      bqScopeOpen = false;
    }
  };

  // 僅於 stripHtmlContainers 嚴格 HTML5 模式（結構化收據驗證）追蹤被剝除引用區塊內外溢的原始 HTML5 註解（如 `> <!--`）
  // 與跨表格作用域容器（如 `> <table><tr><td><details>`）；同時排除引用內圍欄、4/5 空白縮排程式碼與 Type 3–5 bogus comment，
  // 並支援引用段落的 lazy continuation 列，保留既有 legacy reviewedCommit（[R3-19]）語意不變。
  const scanSkippedBlockquoteLine = (
    rawBqLine: string,
    prevState: {
      inFence: boolean;
      inType1: boolean;
      rawHtml: RawHtmlBlockState | null;
      inParagraph: boolean;
      listCol: number;
    },
    isLazyContinuation = false,
  ) => {
    if (!options.stripHtmlContainers || prevState.inFence || bq.fence !== null) return;
    const content = isLazyContinuation ? rawBqLine : stripBlockquotePrefix(rawBqLine).content;
    if (IS_BLANK_LINE(content)) {
      clearNonQuotedPendingTag(containerState);
      return;
    }
    if (!isLazyContinuation) {
      // 引用內 Type 3–5 marker 區塊（`<?...?>`、`<!X...>`、`<![CDATA[...]]>`）在 HTML5 屬 bogus comment，不可餵入容器掃描器。
      if (
        prevState.rawHtml?.kind === 'marker'
        || bq.rawHtml?.kind === 'marker'
        || detectRawHtmlBlockStart(content, !prevState.inParagraph)?.kind === 'marker'
      ) {
        return;
      }
      const inRawOrType1 = prevState.inType1 || prevState.rawHtml !== null || bq.inType1Html || bq.rawHtml !== null;
      // 引用內 4 空白或 5 空白清單縮排程式碼在 CommonMark 屬字面轉義程式碼（如 `>     </details>`），不可關閉或開啟 HTML 容器。
      if (
        !prevState.inParagraph
        && !inRawOrType1
        && (isIndentedCodeLine(content) || isListIndentedCodeLine(content, prevState.listCol))
      ) {
        return;
      }
    }
    if (!bqScopeOpen) {
      pushTransientMarker(containerState, '__md_bq');
      bqScopeOpen = true;
    }
    const isRawLine = !isLazyContinuation && (
      prevState.inType1
      || prevState.rawHtml !== null
      || bq.inType1Html
      || bq.rawHtml !== null
      || /^ {0,3}<!--/.test(content)
      || RAW_HTML_TYPE1_OPEN_RE.test(content)
      || detectRawHtmlBlockStart(content, !prevState.inParagraph) !== null
    );
    const commentRes = stripCommentsAndInlineCode(
      content,
      inHtml5Comment,
      !isRawLine,
      allowAbrupt,
      containerState.pendingTag?.attrState ?? null,
      inBogusComment,
    );
    if (isRawLine || inHtml5Comment || inBogusComment) {
      inHtml5Comment = commentRes.inComment;
      inBogusComment = commentRes.inBogusComment;
    }
    scanHtmlContainers(commentRes.activeText, containerState, false, isRawLine);
  };

  const updateListCols = (raw: string) => {
    const prev = listContentCols.length;
    popDedentedListCols(raw, listContentCols);
    if (options.stripHtmlContainers) syncListSpecialMarkers(containerState, prev, listContentCols.length);
  };
  const pushListCols = (raw: string) => {
    const prev = listContentCols.length;
    pushListItemCols(raw, listContentCols);
    if (options.stripHtmlContainers) syncListSpecialMarkers(containerState, prev, listContentCols.length);
  };

  // 涵蓋 CommonMark 單列區塊邊界（不再對任意含 `|` 的行硬切，改由狀態式 GFM §4.10 表格追蹤）。
  const isSingleLineBlock = (line: string) =>
    ATX_HEADING_RE.test(line)
    || THEMATIC_BREAK_RE.test(line)
    || SETEXT_UNDERLINE_RE.test(line)
    || EMPTY_LIST_ITEM_RE.test(line)
    || (splitLeadingPipe && LEADING_PIPE_LINE_RE.test(line))
    || (!stripQuotes && isBlockquoteLine(line));

  // 僅涵蓋依 CommonMark §4.4/§4.6/§5.2 可中斷「進行中段落」的區塊邊界：刻意排除 Type 7、非 1. 清單項（含 `2. ``` `）、</pre> 與 4 空白段落延續列。
  const isBlockBoundaryAt = (lineIdx: number) => {
    const line = workLines[lineIdx]!;
    return IS_BLANK_LINE(line)
      || isOpeningFence(line, activeListCol(), true) !== null
      || isBlockquoteLine(line)
      || isParagraphInterruptingBlock(line, activeListCol())
      || SETEXT_UNDERLINE_RE.test(line)
      || (splitLeadingPipe && LEADING_PIPE_LINE_RE.test(line))
      || isGfmTableStart(line, workLines[lineIdx + 1], activeListCol(), true) !== null;
  };

  let idx = 0;
  while (idx < workLines.length) {
    const rawLine = workLines[idx]!;
    if (fenceChar !== null) {
      // 必須先檢查清單內圍欄 dedent，再檢查 isClosingFence：防止 `- ```\n```` 在第 0 欄誤判為閉合圍欄而造成後續反相。
      if (fenceMinContentCol > 0 && !IS_BLANK_LINE(rawLine) && leadingIndentColumns(rawLine).cols < fenceMinContentCol) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
      } else if (isClosingFence(rawLine, fenceChar, fenceLen, fenceMinContentCol, fenceMaxCloseIndent)) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        active.push('');
        idx++;
        continue;
      } else {
        active.push('');
        idx++;
        continue;
      }
    }
    if (inHtmlCodeBlock) {
      // Layer 2（HTML5 註解與容器）與 Layer 1（CommonMark §4.6 closeHtmlRe）分離：統一更新 inHtml5Comment、inBogusComment 與容器堆疊。
      const commentRes = stripCommentsAndInlineCode(
        rawLine,
        inHtml5Comment,
        false,
        allowAbrupt,
        options.stripHtmlContainers ? (containerState.pendingTag?.attrState ?? null) : (rawAttrPending.pending?.attrState ?? null),
        inBogusComment,
      );
      inHtml5Comment = commentRes.inComment;
      inBogusComment = commentRes.inBogusComment;
      if (options.stripHtmlContainers) {
        scanHtmlContainers(commentRes.activeText, containerState, false, true);
      }
      // CommonMark §4.6 第 1 類區塊在包含對應閉合標籤的那一整列結束；`<plaintext>` 則永不閉合直達 EOF。
      if (inHtmlCodeBlockCloseRe !== null && inHtmlCodeBlockCloseRe.test(rawLine)) {
        inHtmlCodeBlock = false;
        inHtmlCodeBlockCloseRe = null;
      }
      active.push('');
      idx++;
      continue;
    }
    if (rawHtmlBlock !== null) {
      if (rawHtmlBlock.kind === 'blank') {
        if (IS_BLANK_LINE(rawLine)) {
          rawHtmlBlock = null;
          rawAttrPending.pending = null;
          if (options.stripHtmlContainers) clearNonQuotedPendingTag(containerState);
          active.push(rawLine);
          idx++;
          continue;
        }
        const commentRes = stripCommentsAndInlineCode(
          rawLine,
          inHtml5Comment,
          false,
          allowAbrupt,
          options.stripHtmlContainers ? (containerState.pendingTag?.attrState ?? null) : (rawAttrPending.pending?.attrState ?? null),
          inBogusComment,
        );
        inHtml5Comment = commentRes.inComment;
        inBogusComment = commentRes.inBogusComment;
        if (options.stripHtmlContainers) {
          active.push(scanHtmlContainers(commentRes.activeText, containerState, true, true));
        } else if (stripTagAttrs) {
          active.push(stripRawHtmlTagAttrs(commentRes.activeText, rawAttrPending));
        } else {
          active.push(commentRes.activeText);
        }
        idx++;
        continue;
      }
      if (rawHtmlBlock.kind === 'marker') {
        const closeMatch = rawHtmlBlock.closeRe.exec(rawLine);
        if (!closeMatch) {
          active.push('');
          idx++;
          continue;
        }
        rawHtmlBlock = null;
        const remainder = rawLine.slice(closeMatch.index + closeMatch[0]!.length);
        if (!remainder) {
          active.push('');
        } else if (options.stripHtmlContainers) {
          const commentRes = stripCommentsAndInlineCode(remainder, inHtml5Comment, false, allowAbrupt, containerState.pendingTag?.attrState ?? null, inBogusComment);
          inHtml5Comment = commentRes.inComment;
          inBogusComment = commentRes.inBogusComment;
          active.push(scanHtmlContainers(commentRes.activeText, containerState, true, true));
        } else if (stripTagAttrs) {
          const commentRes = stripCommentsAndInlineCode(remainder, inHtml5Comment, false, allowAbrupt, rawAttrPending.pending?.attrState ?? null, inBogusComment);
          inHtml5Comment = commentRes.inComment;
          inBogusComment = commentRes.inBogusComment;
          active.push(stripRawHtmlTagAttrs(commentRes.activeText, rawAttrPending));
        } else {
          active.push(remainder);
        }
        idx++;
        continue;
      }
    }
    let resumedAfterComment = false;
    if (inType2CommentBlock) {
      const close = findHtmlCommentClose(rawLine, 0, allowAbrupt);
      if (!close) {
        active.push('');
        idx++;
        continue;
      }
      inType2CommentBlock = false;
      inHtml5Comment = false;
      workLines[idx] = rawLine.slice(close.index + close.len);
      resumedAfterComment = true;
    }
    const line = workLines[idx]!;
    if (!resumedAfterComment) {
      if (IS_BLANK_LINE(line)) {
        resetBlockquoteTracker(bq);
        leaveBqScope();
        updateListCols(line);
        inGfmTable = false;
        rawAttrPending.pending = null;
        if (options.stripHtmlContainers) clearNonQuotedPendingTag(containerState);
        active.push(line);
        idx++;
        continue;
      }
      updateListCols(line);
      const prevListCol = activeListCol();
      const openFence = isOpeningFence(line, prevListCol);
      // 必須在進入 openFence 前先推入同一列清單標記的內容欄，避免 `- ```\n  ```\n  ```` 結束首個圍欄後遺失清單內容欄。
      const tableStartBeforePush = !inGfmTable ? isGfmTableStart(line, workLines[idx + 1], prevListCol, false) : null;
      pushListCols(line);
      if (openFence) {
        // 圍欄可中斷段落，先關閉引用段落、GFM 表格與行內未閉合容器標籤狀態。
        resetBlockquoteTracker(bq);
        leaveBqScope();
        inGfmTable = false;
        if (options.stripHtmlContainers) clearNonQuotedPendingTag(containerState);
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        fenceMinContentCol = openFence.minContentCol;
        fenceMaxCloseIndent = openFence.maxCloseIndent;
        active.push('');
        idx++;
        continue;
      }
      if (stripType1 && openHtmlRe.test(line)) {
        // 依 CommonMark §4.6 第 1 類排除 pre/script/style/textarea/xmp/plaintext 字面內容，避免範例程式碼滿足乾淨審查證據。
        resetBlockquoteTracker(bq);
        leaveBqScope();
        inGfmTable = false;
        if (options.stripHtmlContainers) clearNonQuotedPendingTag(containerState);
        const commentRes = stripCommentsAndInlineCode(
          line,
          inHtml5Comment,
          false,
          allowAbrupt,
          options.stripHtmlContainers ? (containerState.pendingTag?.attrState ?? null) : (rawAttrPending.pending?.attrState ?? null),
          inBogusComment,
        );
        inHtml5Comment = commentRes.inComment;
        inBogusComment = commentRes.inBogusComment;
        if (options.stripHtmlContainers) {
          scanHtmlContainers(commentRes.activeText, containerState, false, true);
        }
        const blockCloseRe = options.onlyPreHtmlBlock ? closeHtmlRe : type1CloseReForOpenLine(line);
        if (blockCloseRe === null || !blockCloseRe.test(line)) {
          inHtmlCodeBlock = true;
          inHtmlCodeBlockCloseRe = blockCloseRe;
        }
        active.push('');
        idx++;
        continue;
      }
      const startedRawHtml = detectRawHtmlBlockStart(line, !(stripQuotes && bq.inParagraph));
      if (startedRawHtml) {
        resetBlockquoteTracker(bq);
        leaveBqScope();
        inGfmTable = false;
        if (options.stripHtmlContainers) clearNonQuotedPendingTag(containerState);
        if (startedRawHtml.kind === 'marker') {
          if (!startedRawHtml.closedOnSameLine) {
            rawHtmlBlock = startedRawHtml;
            active.push('');
          } else {
            const closeMatch = startedRawHtml.closeRe.exec(line);
            const remainder = closeMatch ? line.slice(closeMatch.index + closeMatch[0]!.length) : '';
            if (!remainder) {
              active.push('');
            } else if (options.stripHtmlContainers) {
              const commentRes = stripCommentsAndInlineCode(remainder, inHtml5Comment, false, allowAbrupt, containerState.pendingTag?.attrState ?? null, inBogusComment);
              inHtml5Comment = commentRes.inComment;
              inBogusComment = commentRes.inBogusComment;
              active.push(scanHtmlContainers(commentRes.activeText, containerState, true, true));
            } else if (stripTagAttrs) {
              const commentRes = stripCommentsAndInlineCode(remainder, inHtml5Comment, false, allowAbrupt, rawAttrPending.pending?.attrState ?? null, inBogusComment);
              inHtml5Comment = commentRes.inComment;
              inBogusComment = commentRes.inBogusComment;
              active.push(stripRawHtmlTagAttrs(commentRes.activeText, rawAttrPending));
            } else {
              active.push(remainder);
            }
          }
          idx++;
          continue;
        }
        rawHtmlBlock = startedRawHtml;
        const commentRes = stripCommentsAndInlineCode(
          line,
          inHtml5Comment,
          false,
          allowAbrupt,
          options.stripHtmlContainers ? (containerState.pendingTag?.attrState ?? null) : (rawAttrPending.pending?.attrState ?? null),
          inBogusComment,
        );
        inHtml5Comment = commentRes.inComment;
        inBogusComment = commentRes.inBogusComment;
        if (options.stripHtmlContainers) {
          active.push(scanHtmlContainers(commentRes.activeText, containerState, true, true));
        } else if (stripTagAttrs) {
          active.push(stripRawHtmlTagAttrs(commentRes.activeText, rawAttrPending));
        } else {
          active.push(commentRes.activeText);
        }
        idx++;
        continue;
      }
      if (options.stripHtmlContainers) {
        // CommonMark § 4.4 + § 6.6：4 空白縮排列不可中斷進行中段落，可延續行內跨行閉合標籤（如 `<code>sample\n</code\n    >`）；
        // 引用列（0–3 空白後接 `>`）與段落中斷區塊（如 `# >`）則會中斷段落並使未完成的行內閉合標籤失效。
        if (containerState.pendingTag?.kind === 'close' && containerState.pendingTag.inlineOnly) {
          if (isIndentedCodeLine(line)) {
            if (inHtml5Comment) {
              active.push('');
            } else {
              const commentRes = stripCommentsAndInlineCode(
                line,
                false,
                false,
                allowAbrupt,
                containerState.pendingTag.attrState,
              );
              active.push(scanHtmlContainers(commentRes.activeText, containerState, true, false));
            }
            idx++;
            continue;
          }
          if (isBlockquoteLine(line) || isParagraphInterruptingBlock(line, activeListCol()) || SETEXT_UNDERLINE_RE.test(line) || EMPTY_LIST_ITEM_RE.test(line)) {
            containerState.pendingTag = null;
          }
        }
      }
      if (stripQuotes) {
        if (isParagraphInterruptingBlock(line, activeListCol())) {
          // CommonMark 段落可被標題、分隔線、可中斷清單、圍欄或 HTML 區塊中斷，須先重置以免誤吞後續阻擋訊號或重複標記。
          resetBlockquoteTracker(bq);
          leaveBqScope();
        }
        if (bq.inParagraph) {
          const prevBq = {
            inFence: bq.fence !== null,
            inType1: bq.inType1Html,
            rawHtml: bq.rawHtml,
            inParagraph: bq.inParagraph,
            listCol: bq.listCols.length > 0 ? bq.listCols[bq.listCols.length - 1]!.col : 0,
          };
          if (!isIndentedCodeLine(line) && isBlockquoteLine(line)) {
            processBlockquoteLine(bq, line, emptyListStartsBq);
            scanSkippedBlockquoteLine(line, prevBq, false);
          } else {
            // 引用段落的 lazy continuation 列（不含 `>`）仍屬引用內段落，必須同步掃描 HTML 容器（如 `x <table><tr><td><details>`）。
            scanSkippedBlockquoteLine(line, prevBq, true);
          }
          inGfmTable = false;
          active.push('');
          idx++;
          continue;
        }
        if (isIndentedCodeLine(line) || isListIndentedCodeLine(line, prevListCol)) {
          resetBlockquoteTracker(bq);
          leaveBqScope();
          inGfmTable = false;
          active.push('');
          idx++;
          continue;
        }
        if (isBlockquoteLine(line)) {
          inGfmTable = false;
          const prevBq = {
            inFence: bq.fence !== null,
            inType1: bq.inType1Html,
            rawHtml: bq.rawHtml,
            inParagraph: bq.inParagraph,
            listCol: bq.listCols.length > 0 ? bq.listCols[bq.listCols.length - 1]!.col : 0,
          };
          processBlockquoteLine(bq, line, emptyListStartsBq);
          scanSkippedBlockquoteLine(line, prevBq, false);
          active.push('');
          idx++;
          continue;
        }
        // 已離開引用區塊時重置殘餘的引用圍欄／清單欄狀態，並依 HTML5 規則關閉引用作用域。
        if (bqScopeOpen || bq.fence !== null || bq.listCols.length > 0 || bq.depth !== 0 || bq.inType1Html || bq.rawHtml !== null) {
          resetBlockquoteTracker(bq);
          leaveBqScope();
        }
      }
      if (/^ {0,3}<!--/.test(line)) {
        inGfmTable = false;
        const openIdx = line.indexOf('<!--');
        if (allowAbrupt && (line.startsWith('<!-->', openIdx) || line.startsWith('<!--->', openIdx))) {
          inHtml5Comment = false;
          workLines[idx] = line.slice(openIdx + (line.startsWith('<!--->', openIdx) ? 6 : 5));
          resumedAfterComment = true;
        } else {
          inType2CommentBlock = true;
          workLines[idx] = line.slice(openIdx + 4);
          continue;
        }
      }
      // 追蹤 GFM §4.10 表格：遇合法標題＋分隔列（含清單內表格）即進入表格狀態；
      // 遇區塊中斷列、任意清單項（含 `2. `）或縮排超界才退出，不因 pipeless `==` 誤觸 Setext 而提前退出。
      if (inGfmTable) {
        const lineCols = leadingIndentColumns(line).cols;
        if (
          isBlockquoteLine(line)
          || isParagraphInterruptingBlock(line, prevListCol)
          || hasAnyListItemAt(line, prevListCol)
          || lineCols < gfmTableMinCol
          || lineCols >= gfmTableMinCol + 4
        ) {
          inGfmTable = false;
        }
      } else if (tableStartBeforePush !== null) {
        inGfmTable = true;
        gfmTableMinCol = tableStartBeforePush.tableMinCol;
      }
    }
    if (IS_BLANK_LINE(workLines[idx]!)) {
      active.push(workLines[idx]!);
      idx++;
      continue;
    }
    const firstLine = workLines[idx]!;
    const isRowInTable = inGfmTable;
    const singleLine = isRowInTable || isSingleLineBlock(firstLine);
    let end = idx + 1;
    if (!singleLine) {
      while (end < workLines.length && !isBlockBoundaryAt(end)) {
        // 段落中緊接著出現清單項（如 `**Reviewed commit:** ...\n- Example:\n  ````）時，須即時更新清單內容欄以便下一列圍欄邊界判斷正確。
        updateListCols(workLines[end]!);
        pushListCols(workLines[end]!);
        end++;
      }
    }
    const para = workLines.slice(idx, end).join('\n');
    const findClosingBackticks = createBacktickMatcher(para);
    let out = '';
    let p = 0;
    while (p < para.length) {
      if (inBogusComment) {
        const gtIdx = para.indexOf('>', p);
        if (gtIdx === -1) {
          const restSlice = para.slice(p);
          out += '\n'.repeat((restSlice.match(/\n/g) ?? []).length);
          break;
        }
        const skipped = para.slice(p, gtIdx + 1);
        out += '\n'.repeat((skipped.match(/\n/g) ?? []).length);
        inBogusComment = false;
        p = gtIdx + 1;
        continue;
      }
      if (para[p] === '`' && !isEscapedAt(para, p)) {
        let runEnd = p;
        while (runEnd < para.length && para[runEnd] === '`') runEnd++;
        const tickLen = runEnd - p;
        const closeStart = findClosingBackticks(p, tickLen);
        if (closeStart === -1) {
          if (!inHtml5Comment) out += para.slice(p, runEnd);
          p = runEnd;
          continue;
        }
        const spanContent = para.slice(runEnd, closeStart);
        const nlCount = (spanContent.match(/\n/g) ?? []).length;
        if (inHtml5Comment) {
          out += '\n'.repeat(nlCount);
        } else {
          const shouldReplaceSpan = Boolean(options.maskAllInlineCode)
            || spanContent.includes('\n')
            || (Boolean(options.stripInlineCode) && INLINE_BOT_MARKER_RE.test(spanContent))
            || /\*\*Code Review\*\*/i.test(spanContent);
          if (shouldReplaceSpan) {
            // 以置換字元保留非空白佔位與原換行數，防止剝除後把前後殘留文字與獨立 SHA 反引號拼接成假標記。
            out += '\ufffd' + '\n'.repeat(nlCount);
          } else {
            out += para.slice(p, closeStart + tickLen);
          }
        }
        p = closeStart + tickLen;
        continue;
      }
      if (para.startsWith('<!--', p) && !isEscapedAt(para, p)) {
        if (allowAbrupt && (para.startsWith('<!-->', p) || para.startsWith('<!--->', p))) {
          inHtml5Comment = false;
          p += para.startsWith('<!--->', p) ? 6 : 5;
          continue;
        }
        const close = findHtmlCommentClose(para, p + 4, allowAbrupt);
        if (close !== null) {
          // CommonMark §6.6 合法行內註解 `<!--...-->` 輸出原始 `-->`，可關閉由前續 Type 6/7 遺留的 HTML5 註解。
          inHtml5Comment = false;
          const commentSlice = para.slice(p, close.index + close.len);
          out += '\n'.repeat((commentSlice.match(/\n/g) ?? []).length);
          p = close.index + close.len;
          continue;
        }
        // 依 CommonMark § 4.6：若此列來自 Type 2 註解閉合後的同行原始 HTML 續尾（`<!-- ok --> <!--`），
        // 該尾端仍屬原始 HTML 輸出，未閉合 `<!--` 必須持續開啟 Layer 2 HTML5 註解（跨空行維持開啟）；
        // 一般 Markdown 段落行中未閉合的 `<!--` 則會被轉義為 `&lt;!--`，絕不可誤開註解吞掉後續失敗橫幅。
        if (resumedAfterComment && p < firstLine.length) {
          inHtml5Comment = true;
          p += 4;
          continue;
        }
        if (!inHtml5Comment) out += '<!--';
        p += 4;
        continue;
      }
      if (para[p] === '<') {
        // CommonMark §6.6 行內 PI (`<?...?>`)、Declaration (`<!X...>`) 與 CDATA (`<![CDATA[...]]>`) 在 GitHub HTML5 屬不可見 bogus comment。
        const rawConstruct = matchCommonMarkInlineRawConstruct(para, p);
        if (rawConstruct !== null) {
          const nlCount = (para.slice(p, rawConstruct.endIndex + 1).match(/\n/g) ?? []).length;
          if (inHtml5Comment) {
            out += '\n'.repeat(nlCount);
          } else if (options.maskAllInlineCode) {
            out += '\n'.repeat(nlCount);
          } else if (stripTagAttrs) {
            out += '\ufffd' + '\n'.repeat(nlCount);
          } else {
            out += para.slice(p, rawConstruct.endIndex + 1);
          }
          p = rawConstruct.endIndex + 1;
          continue;
        }
        // 改用嚴格 CommonMark § 6.6 線性標籤解析，同時避免 `<span data-x=a\`b>` 反引號優先級落差與重複 `<a ` 的 O(N^2) 重掃；
        // 啟用屬性剝除時將完整行內標籤化為裸標籤（保留換行數），杜絕單行／跨行屬性偷渡假標記。
        const inlineTag = matchCommonMarkInlineTag(para, p);
        if (inlineTag !== null) {
          const nlCount = (para.slice(p, inlineTag.endIndex + 1).match(/\n/g) ?? []).length;
          if (inHtml5Comment) {
            out += '\n'.repeat(nlCount);
          } else if (stripTagAttrs) {
            out += formatBareHtmlTag(inlineTag.tagName.toLowerCase(), inlineTag.isClose, inlineTag.isSelfClosing)
              + '\n'.repeat(nlCount);
          } else {
            out += para.slice(p, inlineTag.endIndex + 1);
          }
          p = inlineTag.endIndex + 1;
          continue;
        }
      }
      if (!inHtml5Comment || para[p] === '\n') out += para[p]!;
      p++;
    }
    if (options.stripHtmlContainers) {
      const outLines = out.split('\n');
      const scopeMarker: '__md_table' | '__md_p' = isRowInTable ? '__md_table' : '__md_p';
      pushTransientMarker(containerState, scopeMarker);
      for (const outLine of outLines) {
        // 逐字元保留 HTML 容器外部的有效內容（含同行 `<code>...</code>`／`<details>...</details>` 剝除），避免同行容器內隱藏標記。
        active.push(scanHtmlContainers(outLine, containerState, true, false));
      }
      popTransientMarker(containerState, scopeMarker);
      // 單列區塊（如 `## </details`、空的 `*` 清單項、GFM 表格列）不可將未完成的行內閉合標籤洩漏到後續 4 空白縮排列。
      if (singleLine) {
        clearNonQuotedPendingTag(containerState);
      }
    } else {
      active.push(...out.split('\n'));
    }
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
  let fenceMinContentCol = 0;
  let fenceMaxCloseIndent = 3;
  const listContentCols: ListColEntry[] = [];
  const activeListCol = () => (listContentCols.length > 0 ? listContentCols[listContentCols.length - 1]!.col : 0);
  let inHtmlComment = false;
  let inHtmlCodeBlock = false;
  let inHtmlCodeBlockCloseRe: RegExp | null = null;
  const bq = createBlockquoteTracker();
  let currentComment = '';

  const isQuoteOrIndent = (line: string) => isIndentedCodeLine(line) || isBlockquoteLine(line);
  const isBlockBoundary = (line: string) =>
    IS_BLANK_LINE(line) || isOpeningFence(line, activeListCol(), true) !== null || openHtmlRe.test(line) || isQuoteOrIndent(line);

  let idx = 0;
  while (idx < workLines.length) {
    const rawLine = workLines[idx]!;
    if (fenceChar !== null) {
      if (fenceMinContentCol > 0 && !IS_BLANK_LINE(rawLine) && leadingIndentColumns(rawLine).cols < fenceMinContentCol) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
      } else if (isClosingFence(rawLine, fenceChar, fenceLen, fenceMinContentCol, fenceMaxCloseIndent)) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        idx++;
        continue;
      } else {
        idx++;
        continue;
      }
    }
    if (inHtmlCodeBlock) {
      if (inHtmlCodeBlockCloseRe !== null && inHtmlCodeBlockCloseRe.test(rawLine)) {
        inHtmlCodeBlock = false;
        inHtmlCodeBlockCloseRe = null;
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
        resetBlockquoteTracker(bq);
        popDedentedListCols(line, listContentCols);
        idx++;
        continue;
      }
      popDedentedListCols(line, listContentCols);
      const prevListCol = activeListCol();
      const openFence = isOpeningFence(line, prevListCol);
      pushListItemCols(line, listContentCols);
      if (openFence) {
        resetBlockquoteTracker(bq);
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        fenceMinContentCol = openFence.minContentCol;
        fenceMaxCloseIndent = openFence.maxCloseIndent;
        idx++;
        continue;
      }
      if (openHtmlRe.test(line)) {
        // 與 activeMarkdownLines 同步：第 1 類原始 HTML 區塊內的字面註解標記不得視為有效收據或概述標記。
        resetBlockquoteTracker(bq);
        const blockCloseRe = options.onlyPreHtmlBlock ? closeHtmlRe : type1CloseReForOpenLine(line);
        if (blockCloseRe === null || !blockCloseRe.test(line)) {
          inHtmlCodeBlock = true;
          inHtmlCodeBlockCloseRe = blockCloseRe;
        }
        idx++;
        continue;
      }
      if (isParagraphInterruptingBlock(line)) {
        // 與 activeMarkdownLines 同步：可中斷段落的區塊會結束引用段落，避免漏抓後續重複或衝突 HTML 註解標記。
        resetBlockquoteTracker(bq);
      }
      if (bq.inParagraph) {
        if (!isIndentedCodeLine(line) && isBlockquoteLine(line)) {
          processBlockquoteLine(bq, line);
        }
        idx++;
        continue;
      }
      if (isIndentedCodeLine(line) || isListIndentedCodeLine(line, prevListCol)) {
        resetBlockquoteTracker(bq);
        idx++;
        continue;
      }
      if (isBlockquoteLine(line)) {
        processBlockquoteLine(bq, line);
        idx++;
        continue;
      }
      if (bq.fence !== null || bq.listCols.length > 0 || bq.depth !== 0 || bq.inType1Html || bq.rawHtml !== null) {
        resetBlockquoteTracker(bq);
      }
    } else if (IS_BLANK_LINE(line)) {
      // `-->` 之後的同行尾端在 CommonMark §4.6 屬原 HTML 區塊延續，不可當成縮排或引用丟棄（否則會漏抓重複或未完成標記）。
      idx++;
      continue;
    }
    let end = idx + 1;
    while (end < workLines.length && !isBlockBoundary(workLines[end]!)) {
      popDedentedListCols(workLines[end]!, listContentCols);
      pushListItemCols(workLines[end]!, listContentCols);
      end++;
    }
    const para = workLines.slice(idx, end).join('\n');
    const findClosingBackticks = createBacktickMatcher(para);
    let p = 0;
    while (p < para.length) {
      // 跳過反斜線跳脫的反引號與註解開頭，避免 `\`` 與後續反引號誤配對並隱藏重複的 Claude／Copilot 收據標記。
      if (para[p] === '`' && !isEscapedAt(para, p)) {
        let runEnd = p;
        while (runEnd < para.length && para[runEnd] === '`') runEnd++;
        const tickLen = runEnd - p;
        const closeStart = findClosingBackticks(p, tickLen);
        p = closeStart === -1 ? runEnd : closeStart + tickLen;
        continue;
      }
      if (para.startsWith('<!--', p) && !isEscapedAt(para, p)) {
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
      // 跳過行內 HTML 標籤（含屬性內反引號如 `<span title="\`">`），避免屬性中的反引號被當成 Markdown code span 隱藏重複收據標記。
      if (para[p] === '<') {
        const inlineTag = matchCommonMarkInlineTag(para, p);
        if (inlineTag !== null) {
          p = inlineTag.endIndex + 1;
          continue;
        }
      }
      p++;
    }
    idx = end;
  }
  return comments;
}

// 軟換行後的續行僅容許 0–3 空白前導縮排（不接受 4 空白以上縮排），維持 [R3-18] 規範同時允許段落延續偵測衝突 commit。
const REVIEWED_COMMIT_RE = /\*\*Reviewed commit:\*\*[ \t]*(?:\n {0,3})?`([0-9a-f]{7,40})`/gi;
// 僅在緊鄰 **Reviewed commit:** 前方的子句尾端出現否定審查完成之語句時才拒絕，
// 避免把 "No review findings."、"Didn't find any issues," 等描述無問題的良性摘要誤判為未完成審查。
const NEGATION_BEFORE_MARKER_RE = /\b(?:not(?:\s+(?:a|an|yet|actually|fully|valid|completed?))?|never(?:\s+(?:completed?|finished|ran|run|reviewed))?|(?:did\s+not|didn't)(?:\s+(?:complete|finish|run|perform|pass|validate|verify|review))?|no(?:\s+(?:review(?:ed)?|valid|completed?))?|without(?:\s+(?:a|any|valid|completing|completed?|finishing|running))?|failed(?:\s+to\s+(?:complete|finish|run|review|validate|verify))?|skip(?:ped)?|incomplete|pending|unreviewed)[\s,:;\-—]*$/i;

function extractReviewedCommitFromLines(lines: string[], requireNoInvisibleOnMatch = false): string | null {
  const matches: Array<{ sha: string; prefix: string; matchedLines: string }> = [];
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
      const matchEnd = m.index + m[0]!.length;
      const nextNl = para.indexOf('\n', matchEnd);
      const lineEnd = nextNl === -1 ? para.length : nextNl;
      matches.push({
        sha: m[1]!.toLowerCase(),
        prefix: para.slice(lineStart, m.index),
        matchedLines: para.slice(lineStart, lineEnd),
      });
    }
    start = end;
  }
  if (matches.length !== 1) return null;
  const rawPrefix = matches[0]!.prefix;
  // 先剝除行內 HTML 標籤（`<br>` 等區塊標籤改為空白）、解碼字元實體並正規化隱形字元與強調符號，
  // 防止 `Not <span>**Reviewed commit:** ...</span>` 或 `Not<br>**Reviewed commit:** ...` 繞過否定前綴守衛。
  const prefixVariants = [stripInvisible(rawPrefix), rawPrefix.replace(INVISIBLE_RE, ' ')];
  for (const variant of prefixVariants) {
    const normalizedPrefix = stripInlineEmphasis(stripInvisible(decodeHtmlCharRefs(stripInlineHtmlTags(variant))));
    if (NEGATION_BEFORE_MARKER_RE.test(normalizedPrefix)) return null;
    const spacedPrefix = stripInlineEmphasis(decodeHtmlCharRefs(stripInlineHtmlTags(variant)).replace(INVISIBLE_RE, ' '));
    if (NEGATION_BEFORE_MARKER_RE.test(spacedPrefix)) return null;
  }
  if (requireNoInvisibleOnMatch && hasInvisibleChars(matches[0]!.matchedLines)) return null;
  return matches[0]!.sha;
}

function parseReviewedCommit(normalized: string, onlyPreHtmlBlock = false): string | null {
  const lines = activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true, onlyPreHtmlBlock });
  const primary = extractReviewedCommitFromLines(lines, false);
  if (primary === null) return null;
  // 衝突複檢：以嚴格 CommonMark 空清單項不開啟引用段落（`> *` 不吞後續列）再掃一次，確保隱藏於 `> *` 後的衝突 Reviewed commit 必被攔截。
  const strictLines = activeMarkdownLines(normalized, {
    stripQuotesAndIndent: true,
    stripInlineCode: true,
    onlyPreHtmlBlock,
    emptyListStartsBqParagraph: false,
  });
  const strict = extractReviewedCommitFromLines(strictLines, false);
  return strict === primary ? primary : null;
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

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_RECEIPT_LABEL_LEN = 128;
const ALLOWED_REVIEWLATCH_RECEIPT_KEYS = new Set<string>([
  'schemaVersion',
  'provider',
  'reviewer',
  'status',
  'commit_sha',
  'unresolved_findings',
  'has_unresolved_findings',
  'has_any_findings',
  'reviewed_at',
]);
// 嚴格錨定第 0 欄，避免清單項目縮排或巢狀區塊內的範例收據被當作頂層收據。
const REVIEWLATCH_RECEIPT_LINE_RE = /^<!-- reviewlatch-review-state:v1 (\{[^\n]+\}) -->[ \t]*$/;
const VENDOR_MARKER_TEXT_RE = /\b(?:claude(?:[-_ ]code)?[-_ ]review|gemini(?:[-_ ]code[-_ ]assist)?|coderabbit(?:\.ai|ai)?|pr[-_ ]review[-_ ]summary|code[-_ ]review[-_ ]summary|ccr-overview-v2|code-review-skipped(?:-automatic)?)|(?:bhfs|bhrv):[0-9a-f]{8,64}|review[-_ ]state:/i;
const STRUCTURED_FAILURE_MARKER_RE = /\b(?:in[\s_-]+progress|still[\s_-]+running|incomplete|timed[\s_-]*out|timeout|rate[\s_-]+limit(?:ed)?|(?:paused|throttled|blocked|failed|skipped|aborted|delayed|stopped)\s+(?:due\s+to|by|because\s+of)\s+rate[\s_-]+limit(?:ed|ing)?|quota[\s_-]+(?:exceeded|exhausted|reached|limit)|quota\s+(?:has\s+been\s+|was\s+|is\s+)?(?:exceeded|exhausted|reached|hit)|(?:exceeded|exhausted|out\s+of|insufficient)\s+(?:your\s+|the\s+|api\s+)?quota|reached\s+your\s+(?:\S+\s+){0,3}usage\s+limits?|(?:usage|review|spend)[\s_-]+limits?[\s_-]+(?:was[\s_-]+)?(?:reached|exceeded|hit)|resource_exhausted|too\s+many\s+requests|review(?:[\s_-]+(?:status|state))?\s*[:=]\s*(?:failed|error|errored|aborted|skipped|cancelled|canceled|incomplete|pending|in[\s_-]+progress|timed[\s_-]*out)|review\s+(?:was\s+|has\s+been\s+|is\s+)?(?:failed|aborted|skipped|cancelled|canceled|paused|errored)|(?:failed|aborted|skipped|cancelled|canceled)\s+review|code\s+review\s+skipped|incremental\s+review\s+skipped|automat(?:ic|ed)\s+review\s+is\s+disabled|no\s+extra\s+usage\s+available|no\s+review\s+was\s+started|no\s+reviewable\s+files|an\s+error\s+occurred\s+while\s+(?:generating|performing)\s+(?:the\s+|this\s+)?(?:code\s+)?review|copilot\s+(?:was\s+)?unable\s+to\s+(?:complete\s+|perform\s+|generate\s+)?review|copilot\s+reviewed\s+0\s+out\s+of\s+\d+\s+changed\s+files|(?:could\s+not|failed\s+to|unable\s+to)\s+(?:be\s+)?(?:complete|completed|finish|finished|perform|generate|review|reviewed)|not\s+completed)\b/i;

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
  const listContentCols: ListColEntry[] = [];
  const activeListCol = () => (listContentCols.length > 0 ? listContentCols[listContentCols.length - 1]!.col : 0);
  // 分離 Layer 1 Type 2 頂層註解區塊與 Layer 2 原始 HTML 外溢之 HTML5 註解，防止一般 Markdown `-->`（被轉義為 `--&gt;`）誤關 HTML5 註解。
  let inType2CommentBlock = false;
  let inHtml5Comment = false;
  let inBogusComment = false;
  let inHtmlCodeBlock = false;
  let inHtmlCodeBlockCloseRe: RegExp | null = null;
  let inParagraph = false;
  let inGfmTable = false;
  let gfmTableMinCol = 0;
  let hasMdP = false;
  let rawHtmlBlock: RawHtmlBlockState | null = null;
  const bq = createBlockquoteTracker();
  let bqScopeOpen = false;
  const containerState = createHtmlContainerScannerState();

  const leaveBqScope = () => {
    if (bqScopeOpen) {
      closeBlockquoteContainerScope(containerState);
      bqScopeOpen = false;
    }
    if (bq.fence !== null || bq.listCols.length > 0 || bq.depth !== 0 || bq.inType1Html || bq.rawHtml !== null) {
      resetBlockquoteTracker(bq);
    }
  };

  const scanSkippedBlockquoteLine = (
    rawBqLine: string,
    prevState: {
      inFence: boolean;
      inType1: boolean;
      rawHtml: RawHtmlBlockState | null;
      inParagraph: boolean;
      listCol: number;
    },
    isLazyContinuation = false,
  ) => {
    if (prevState.inFence || bq.fence !== null) return;
    const content = isLazyContinuation ? rawBqLine : stripBlockquotePrefix(rawBqLine).content;
    if (IS_BLANK_LINE(content)) {
      clearNonQuotedPendingTag(containerState);
      return;
    }
    if (!isLazyContinuation) {
      if (
        prevState.rawHtml?.kind === 'marker'
        || bq.rawHtml?.kind === 'marker'
        || detectRawHtmlBlockStart(content, !prevState.inParagraph)?.kind === 'marker'
      ) {
        return;
      }
      const inRawOrType1 = prevState.inType1 || prevState.rawHtml !== null || bq.inType1Html || bq.rawHtml !== null;
      if (
        !prevState.inParagraph
        && !inRawOrType1
        && (isIndentedCodeLine(content) || isListIndentedCodeLine(content, prevState.listCol))
      ) {
        return;
      }
    }
    if (!bqScopeOpen) {
      pushTransientMarker(containerState, '__md_bq');
      bqScopeOpen = true;
    }
    const isRawLine = !isLazyContinuation && (
      prevState.inType1
      || prevState.rawHtml !== null
      || bq.inType1Html
      || bq.rawHtml !== null
      || /^ {0,3}<!--/.test(content)
      || RAW_HTML_TYPE1_OPEN_RE.test(content)
      || detectRawHtmlBlockStart(content, !prevState.inParagraph) !== null
    );
    const commentRes = stripCommentsAndInlineCode(
      content,
      inHtml5Comment,
      !isRawLine,
      false,
      containerState.pendingTag?.attrState ?? null,
      inBogusComment,
    );
    if (isRawLine || inHtml5Comment || inBogusComment) {
      inHtml5Comment = commentRes.inComment;
      inBogusComment = commentRes.inBogusComment;
    }
    scanHtmlContainers(commentRes.activeText, containerState, false, isRawLine);
  };

  const updateListCols = (raw: string) => {
    const prev = listContentCols.length;
    popDedentedListCols(raw, listContentCols);
    syncListSpecialMarkers(containerState, prev, listContentCols.length);
  };
  const pushListCols = (raw: string) => {
    const prev = listContentCols.length;
    pushListItemCols(raw, listContentCols);
    syncListSpecialMarkers(containerState, prev, listContentCols.length);
  };

  const leaveParagraph = () => {
    inParagraph = false;
    clearNonQuotedPendingTag(containerState);
    if (hasMdP) {
      popTransientMarker(containerState, '__md_p');
      hasMdP = false;
    }
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx]!;
    if (fenceChar !== null) {
      if (fenceMinContentCol > 0 && !IS_BLANK_LINE(rawLine) && leadingIndentColumns(rawLine).cols < fenceMinContentCol) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
      } else if (isClosingFence(rawLine, fenceChar, fenceLen, fenceMinContentCol, fenceMaxCloseIndent)) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        continue;
      } else {
        continue;
      }
    }

    if (inHtmlCodeBlock) {
      // Layer 1（CommonMark §4.6 HTML_TYPE1_CLOSE_RE）與 Layer 2（統一 HTML5 註解與容器堆疊）分離。
      const commentResult = stripCommentsAndInlineCode(
        rawLine,
        inHtml5Comment,
        false,
        false,
        containerState.pendingTag?.attrState ?? null,
        inBogusComment,
      );
      inHtml5Comment = commentResult.inComment;
      inBogusComment = commentResult.inBogusComment;
      scanHtmlContainers(commentResult.activeText, containerState, false, true);
      if (inHtmlCodeBlockCloseRe !== null && inHtmlCodeBlockCloseRe.test(rawLine)) {
        inHtmlCodeBlock = false;
        inHtmlCodeBlockCloseRe = null;
      }
      continue;
    }

    let cur = rawLine;
    let resumed = false;
    while (true) {
      if (rawHtmlBlock !== null) {
        if (rawHtmlBlock.kind === 'blank') {
          if (IS_BLANK_LINE(cur)) {
            rawHtmlBlock = null;
            clearNonQuotedPendingTag(containerState);
            break;
          }
          const commentResult = stripCommentsAndInlineCode(
            cur,
            inHtml5Comment,
            false,
            false,
            containerState.pendingTag?.attrState ?? null,
            inBogusComment,
          );
          inHtml5Comment = commentResult.inComment;
          inBogusComment = commentResult.inBogusComment;
          scanHtmlContainers(commentResult.activeText, containerState, false, true);
          break;
        }
        const closeMatch = rawHtmlBlock.closeRe.exec(cur);
        if (!closeMatch) {
          // Type 3–5 區塊內部在 HTML5 屬 bogus comment，不可把內部 `</details>` 餵入容器掃描器。
          break;
        }
        const closeEndInCur = closeMatch.index + closeMatch[0]!.length;
        rawHtmlBlock = null;
        cur = cur.slice(closeEndInCur);
        if (!cur) break;
        resumed = true;
        continue;
      }

      if (inType2CommentBlock) {
        const closeIdx = cur.indexOf('-->');
        if (closeIdx === -1) break;
        inType2CommentBlock = false;
        inHtml5Comment = false;
        cur = cur.slice(closeIdx + 3);
        if (!cur) break;
        resumed = true;
        continue;
      }

      let tableStartBeforePush: { tableMinCol: number } | null = null;
      if (!resumed) {
        if (IS_BLANK_LINE(cur)) {
          leaveParagraph();
          leaveBqScope();
          updateListCols(cur);
          inGfmTable = false;
          clearNonQuotedPendingTag(containerState);
          break;
        }
        updateListCols(cur);
        const prevListCol = activeListCol();
        const openFence = isOpeningFence(cur, prevListCol, inParagraph);
        tableStartBeforePush = !inGfmTable ? isGfmTableStart(cur, lines[lineIdx + 1], prevListCol, inParagraph) : null;
        // 與 activeMarkdownLines 同步：先推入同列清單標記內容欄，再跳進 openFence 避免第二次圍欄遺失清單欄寬。
        pushListCols(cur);
        if (openFence) {
          leaveParagraph();
          leaveBqScope();
          inGfmTable = false;
          fenceChar = openFence.ch;
          fenceLen = openFence.len;
          fenceMinContentCol = openFence.minContentCol;
          fenceMaxCloseIndent = openFence.maxCloseIndent;
          break;
        }
        const isIndented = isIndentedCodeLine(cur);
        const isQuote = !isIndented && isBlockquoteLine(cur);
        if (bq.inParagraph && isParagraphInterruptingBlock(cur, activeListCol())) {
          leaveBqScope();
        }
        if (bq.inParagraph) {
          leaveParagraph();
          inGfmTable = false;
          const prevBq = {
            inFence: bq.fence !== null,
            inType1: bq.inType1Html,
            rawHtml: bq.rawHtml,
            inParagraph: bq.inParagraph,
            listCol: bq.listCols.length > 0 ? bq.listCols[bq.listCols.length - 1]!.col : 0,
          };
          if (isQuote) {
            processBlockquoteLine(bq, cur, true);
            scanSkippedBlockquoteLine(cur, prevBq, false);
          } else {
            // 引用段落的 lazy continuation 列仍屬引用範圍，保留 `__md_bq` 作用域並同步掃描 HTML 容器。
            scanSkippedBlockquoteLine(cur, prevBq, true);
          }
          break;
        }
        if (isQuote) {
          leaveParagraph();
          inGfmTable = false;
          const prevBq = {
            inFence: bq.fence !== null,
            inType1: bq.inType1Html,
            rawHtml: bq.rawHtml,
            inParagraph: bq.inParagraph,
            listCol: bq.listCols.length > 0 ? bq.listCols[bq.listCols.length - 1]!.col : 0,
          };
          processBlockquoteLine(bq, cur, true);
          scanSkippedBlockquoteLine(cur, prevBq, false);
          break;
        }
        leaveBqScope();
        if ((isIndented || isListIndentedCodeLine(cur, prevListCol)) && !inParagraph) {
          inGfmTable = false;
          break;
        }
        if (!isIndented && RAW_HTML_TYPE1_OPEN_RE.test(cur)) {
          leaveParagraph();
          inGfmTable = false;
          const commentResult = stripCommentsAndInlineCode(
            cur,
            inHtml5Comment,
            false,
            false,
            containerState.pendingTag?.attrState ?? null,
            inBogusComment,
          );
          inHtml5Comment = commentResult.inComment;
          inBogusComment = commentResult.inBogusComment;
          scanHtmlContainers(commentResult.activeText, containerState, false, true);
          const blockCloseRe = type1CloseReForOpenLine(cur);
          if (blockCloseRe === null || !blockCloseRe.test(cur)) {
            inHtmlCodeBlock = true;
            inHtmlCodeBlockCloseRe = blockCloseRe;
          }
          break;
        }
        if (!isIndented && !hasOpenHtmlContainer(containerState) && !inHtml5Comment && !inBogusComment) {
          const match = REVIEWLATCH_RECEIPT_LINE_RE.exec(cur);
          if (match) {
            // 拒絕夾帶隱形字元或多重 HTML 註解邊界，避免透過 JSON 字串內含 `-->`／`<!--` 破壞註解解析邊界。
            if (hasInvisibleChars(cur)) return null;
            if (cur.split('<!--').length !== 2 || cur.split('-->').length !== 2) return null;
            candidates.push({ line: cur, json: match[1]! });
            break;
          }
        }
        // 頂層 Type 2 註解（`^ {0,3}<!--`）屬原始 HTML，可開啟 Type 2 區塊並關閉前續遺留的 Layer 2 HTML5 註解。
        if (!isIndented && /^ {0,3}<!--/.test(cur)) {
          leaveParagraph();
          inGfmTable = false;
          const openIdx = cur.indexOf('<!--');
          inType2CommentBlock = true;
          cur = cur.slice(openIdx + 4);
          continue;
        }
        if (inGfmTable) {
          const curCols = leadingIndentColumns(cur).cols;
          // GFM 表格不因 pipeless `==` 觸發 Setext 退出，但遇任意清單項（含 `2. `）或縮排超界即退出。
          if (
            isParagraphInterruptingBlock(cur, prevListCol)
            || hasAnyListItemAt(cur, prevListCol)
            || curCols < gfmTableMinCol
            || curCols >= gfmTableMinCol + 4
          ) {
            inGfmTable = false;
          }
        }
        if (!isIndented && (isParagraphInterruptingBlock(cur, activeListCol()) || SETEXT_UNDERLINE_RE.test(cur) || EMPTY_LIST_ITEM_RE.test(cur))) {
          leaveParagraph();
        }
      }

      const startedRawHtml = !isIndentedCodeLine(cur) ? detectRawHtmlBlockStart(cur, !inParagraph) : null;
      const isRawHtmlLine = startedRawHtml !== null;
      if (isRawHtmlLine) {
        leaveParagraph();
        inGfmTable = false;
        if (startedRawHtml.kind === 'marker') {
          if (!startedRawHtml.closedOnSameLine) {
            rawHtmlBlock = startedRawHtml;
            break;
          }
          const closeMatch = startedRawHtml.closeRe.exec(cur);
          cur = closeMatch ? cur.slice(closeMatch.index + closeMatch[0]!.length) : '';
          if (!cur) break;
          resumed = true;
          continue;
        }
        const commentResult = stripCommentsAndInlineCode(
          cur,
          inHtml5Comment,
          false,
          false,
          containerState.pendingTag?.attrState ?? null,
          inBogusComment,
        );
        inHtml5Comment = commentResult.inComment;
        inBogusComment = commentResult.inBogusComment;
        scanHtmlContainers(commentResult.activeText, containerState, false, true);
        rawHtmlBlock = startedRawHtml;
        break;
      }

      if (!inGfmTable && !resumed && tableStartBeforePush !== null) {
        leaveParagraph();
        inGfmTable = true;
        gfmTableMinCol = tableStartBeforePush.tableMinCol;
      }

      if (inBogusComment) {
        const gtIdx = cur.indexOf('>');
        if (gtIdx === -1) break;
        inBogusComment = false;
        containerState.inBogusComment = false;
        cur = cur.slice(gtIdx + 1);
        if (!cur) break;
        resumed = true;
        continue;
      }

      // 若處於前續 Type 1/6/7 外溢的 Layer 2 HTML5 註解內，一般 Markdown 段落僅允許合法 CommonMark §6.6 行內 `<!--...-->` 關閉註解，
      // 絕不可讓被 CommonMark 轉義為 `--&gt;` 的裸 `-->` 提前結束註解或關閉外層 `<details>`。
      if (inHtml5Comment) {
        const inlineClose = /<!--[\s\S]*?-->/.exec(cur);
        if (!inlineClose) {
          break;
        }
        inHtml5Comment = false;
        cur = cur.slice(inlineClose.index + inlineClose[0]!.length);
        if (!cur) break;
        resumed = true;
        continue;
      }

      if (inGfmTable || resumed) {
        const commentResult = stripCommentsAndInlineCode(
          cur,
          false,
          !resumed,
          false,
          containerState.pendingTag?.attrState ?? null,
          inBogusComment,
        );
        if (resumed) {
          // Type 2 註解閉合後的同行尾端（如 `<!-- ok --> <!--`）屬原始 HTML 輸出，未閉合 `<!--` 須持續開啟 HTML5 註解。
          inHtml5Comment = commentResult.inComment;
          inBogusComment = commentResult.inBogusComment;
        }
        if (inGfmTable) {
          pushTransientMarker(containerState, '__md_table');
          scanHtmlContainers(commentResult.activeText, containerState, false, resumed);
          popTransientMarker(containerState, '__md_table');
          leaveParagraph();
        } else {
          if (!hasMdP) {
            pushTransientMarker(containerState, '__md_p');
            hasMdP = true;
          }
          scanHtmlContainers(commentResult.activeText, containerState, false, true);
          const staysInParagraph = !isParagraphInterruptingBlock(cur, activeListCol())
            && !SETEXT_UNDERLINE_RE.test(cur)
            && !EMPTY_LIST_ITEM_RE.test(cur);
          if (staysInParagraph) {
            inParagraph = true;
          } else {
            leaveParagraph();
          }
        }
        break;
      }

      // 依 CommonMark 合併同一段落連續列後再一次性剝除跨行行內程式碼與行內 HTML 註解，
      // 防止 `` ``code\n</details>`` `` 或 `Text <!--\nx </details>\n-->` 提前關閉 `<details>`，也避免良性跨行程式碼內的 `<details>` 誤觸容器。
      const isSingleLinePara = ATX_HEADING_RE.test(cur)
        || THEMATIC_BREAK_RE.test(cur)
        || SETEXT_UNDERLINE_RE.test(cur)
        || EMPTY_LIST_ITEM_RE.test(cur);
      const paraLines: string[] = [cur];
      let endIdx = lineIdx + 1;
      if (!isSingleLinePara) {
        while (endIdx < lines.length) {
          const nextLine = lines[endIdx]!;
          if (
            IS_BLANK_LINE(nextLine)
            || isOpeningFence(nextLine, activeListCol(), true) !== null
            || isBlockquoteLine(nextLine)
            || isParagraphInterruptingBlock(nextLine, activeListCol())
            || SETEXT_UNDERLINE_RE.test(nextLine)
            || EMPTY_LIST_ITEM_RE.test(nextLine)
            || isGfmTableStart(nextLine, lines[endIdx + 1], activeListCol(), true) !== null
          ) {
            break;
          }
          updateListCols(nextLine);
          pushListCols(nextLine);
          paraLines.push(nextLine);
          endIdx++;
        }
      }
      lineIdx = endIdx - 1;
      const para = paraLines.join('\n');
      const findClosingBackticks = createBacktickMatcher(para);
      let cleanedPara = '';
      let p = 0;
      if (containerState.pendingTag !== null) {
        const pendingScan = scanHtmlTagEnd(para, 0, containerState.pendingTag.attrState);
        if (pendingScan.endIndex === -1) {
          cleanedPara = para;
          p = para.length;
        } else {
          cleanedPara += para.slice(0, pendingScan.endIndex + 1);
          p = pendingScan.endIndex + 1;
        }
      }
      while (p < para.length) {
        if (para[p] === '`' && !isEscapedAt(para, p)) {
          let runEnd = p;
          while (runEnd < para.length && para[runEnd] === '`') runEnd++;
          const tickLen = runEnd - p;
          const closeStart = findClosingBackticks(p, tickLen);
          if (closeStart !== -1) {
            p = closeStart + tickLen;
            continue;
          }
          cleanedPara += para.slice(p, runEnd);
          p = runEnd;
          continue;
        }
        if (para.startsWith('<!--', p) && !isEscapedAt(para, p)) {
          const close = findHtmlCommentClose(para, p + 4, false);
          if (close !== null) {
            p = close.index + close.len;
            continue;
          }
          cleanedPara += '<!--';
          p += 4;
          continue;
        }
        if (para[p] === '<') {
          const rawConstruct = matchCommonMarkInlineRawConstruct(para, p);
          if (rawConstruct !== null) {
            p = rawConstruct.endIndex + 1;
            continue;
          }
          const tagStart = matchHtmlTagStartAt(para, p);
          if (tagStart) {
            const afterName = p + tagStart[0]!.length;
            const tagScan = scanHtmlTagEnd(para, afterName, 'beforeAttrName');
            if (tagScan.endIndex !== -1) {
              cleanedPara += para.slice(p, tagScan.endIndex + 1);
              p = tagScan.endIndex + 1;
              continue;
            }
            cleanedPara += para.slice(p);
            break;
          }
        }
        cleanedPara += para[p]!;
        p++;
      }
      if (!hasMdP) {
        pushTransientMarker(containerState, '__md_p');
        hasMdP = true;
      }
      for (const pLine of cleanedPara.split('\n')) {
        scanHtmlContainers(pLine, containerState, false, false);
      }
      leaveParagraph();
      break;
    }
  }
  return candidates.length === 1 ? candidates[0]! : null;
}

const UNRESOLVED_PROSE_NOUN = '(?:finding|issue|comment|thread|blocker|item)';
const UNRESOLVED_QUALIFIER = '(?:(?:critical|high|medium|low|minor|major|p[0-3]|blocking|actionable|security|review|inline|open)[ \\t-]+)*';
// 以互斥零前綴避免 `\d*[1-9]\d*` 在長數字串上產生 O(N^2) 回溯，維持等價語意且線性時間。
const POSITIVE_DECIMAL_RE = '(?:\\b[1-9]\\d*(?:[.,]\\d+)?|\\b0+[1-9]\\d*(?:[.,]\\d+)?|\\b0+[.,]0*[1-9]\\d*)';

function skipCommonMarkTagWs(text: string, start: number): { next: number; hadWs: boolean; hitBlankLine: boolean } {
  let i = start;
  let hadWs = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\f') {
      hadWs = true;
      i++;
      continue;
    }
    if (ch === '\n') {
      // CommonMark § 6.6 行內 HTML 標籤不可跨空行；偵測到 `\n[ \t]*\n` 立即中止匹配。
      let look = i + 1;
      while (look < text.length && (text[look] === ' ' || text[look] === '\t')) look++;
      if (look < text.length && text[look] === '\n') {
        return { next: i, hadWs, hitBlankLine: true };
      }
      hadWs = true;
      i++;
      continue;
    }
    break;
  }
  return { next: i, hadWs, hitBlankLine: false };
}

// 嚴格依 CommonMark § 6.6 進行線性時間行內 HTML 開閉標籤比對（拒絕非法屬性字元與跨空行），
// 防止 `<Alert Rate limit exceeded!>` 或 `<n ...\n\nRate limit...\n\n>` 被誤當成標籤刪除。
function matchCommonMarkInlineTag(
  text: string,
  start: number,
): { tagName: string; isClose: boolean; isSelfClosing: boolean; endIndex: number } | null {
  if (text[start] !== '<') return null;
  let i = start + 1;
  const isClose = text[i] === '/';
  if (isClose) i++;
  if (i >= text.length || !/[A-Za-z]/.test(text[i]!)) return null;
  const nameStart = i;
  i++;
  while (i < text.length && /[A-Za-z0-9-]/.test(text[i]!)) i++;
  const tagName = text.slice(nameStart, i);

  if (isClose) {
    const ws = skipCommonMarkTagWs(text, i);
    if (ws.hitBlankLine || text[ws.next] !== '>') return null;
    return { tagName, isClose: true, isSelfClosing: false, endIndex: ws.next };
  }

  while (true) {
    const ws = skipCommonMarkTagWs(text, i);
    if (ws.hitBlankLine) return null;
    i = ws.next;
    if (i >= text.length) return null;
    if (text[i] === '>') return { tagName, isClose: false, isSelfClosing: false, endIndex: i };
    if (text[i] === '/' && text[i + 1] === '>') return { tagName, isClose: false, isSelfClosing: true, endIndex: i + 1 };
    if (!ws.hadWs) return null;
    // 屬性名稱須符合 CommonMark § 6.6：`[A-Za-z_:][A-Za-z0-9_.:-]*`。
    if (!/[A-Za-z_:]/.test(text[i]!)) return null;
    i++;
    while (i < text.length && /[A-Za-z0-9_.:-]/.test(text[i]!)) i++;
    const afterName = i;
    const wsBeforeEq = skipCommonMarkTagWs(text, i);
    if (wsBeforeEq.hitBlankLine) return null;
    if (text[wsBeforeEq.next] !== '=') {
      i = afterName;
      continue;
    }
    const wsAfterEq = skipCommonMarkTagWs(text, wsBeforeEq.next + 1);
    if (wsAfterEq.hitBlankLine) return null;
    i = wsAfterEq.next;
    if (i >= text.length) return null;
    const q = text[i]!;
    if (q === '"' || q === "'") {
      i++;
      while (i < text.length && text[i] !== q) {
        if (text[i] === '\n') {
          let look = i + 1;
          while (look < text.length && (text[look] === ' ' || text[look] === '\t')) look++;
          if (look < text.length && text[look] === '\n') return null;
        }
        i++;
      }
      if (i >= text.length) return null;
      i++;
    } else {
      const valStart = i;
      while (i < text.length && !/[\s"'=<>`]/.test(text[i]!)) i++;
      if (i === valStart) return null;
    }
  }
}

// 匹配 CommonMark § 6.6 行內處理指令 (`<?...?>`)、宣告 (`<!A...>`) 與 CDATA (`<![CDATA[...]]>`)，禁止跨空行。
function matchCommonMarkInlineRawConstruct(text: string, start: number): { endIndex: number } | null {
  if (text[start] !== '<') return null;
  let endMarker: string | null = null;
  let searchFrom = start + 2;
  if (text[start + 1] === '?') {
    endMarker = '?>';
  } else if (text.startsWith('<![CDATA[', start)) {
    endMarker = ']]>';
    searchFrom = start + 9;
  } else if (text[start + 1] === '!' && start + 2 < text.length && /[A-Za-z]/.test(text[start + 2]!)) {
    endMarker = '>';
    searchFrom = start + 3;
  } else {
    return null;
  }
  const endIdx = text.indexOf(endMarker, searchFrom);
  if (endIdx === -1) return null;
  const slice = text.slice(start, endIdx + endMarker.length);
  if (/\n[ \t]*\n/.test(slice)) return null;
  return { endIndex: endIdx + endMarker.length - 1 };
}

// 移除可見行內排版 HTML 標籤（如 `<strong>failed</strong>`、`<b>findings</b>`）並以空白取代區塊／換行標籤（如 `<br>`、`<p>`、`<td>`），
// 同時剝除行內 PI／宣告／CDATA 並保留行內反引號程式碼、HTML 註解與非法 `<...>` 文字，避免業者以 HTML 排版包裝失敗橫幅時漏判或誤刪非標籤失敗文字。
function stripInlineHtmlTags(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`' && !isEscapedAt(text, i)) {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === '`') runEnd++;
      const tickLen = runEnd - i;
      let search = runEnd;
      let closeStart = -1;
      while (search < text.length) {
        if (text[search] !== '`') { search++; continue; }
        let closeEnd = search;
        while (closeEnd < text.length && text[closeEnd] === '`') closeEnd++;
        if (closeEnd - search === tickLen) { closeStart = search; break; }
        search = closeEnd;
      }
      if (closeStart !== -1) {
        out += text.slice(i, closeStart + tickLen);
        i = closeStart + tickLen;
        continue;
      }
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (text[i] === '<') {
      const rawConstruct = matchCommonMarkInlineRawConstruct(text, i);
      if (rawConstruct !== null) {
        i = rawConstruct.endIndex + 1;
        continue;
      }
      const matched = matchCommonMarkInlineTag(text, i);
      if (matched !== null) {
        out += BLOCK_HTML_TAG_RE.test(matched.tagName) ? ' ' : '';
        i = matched.endIndex + 1;
        continue;
      }
    }
    out += text[i]!;
    i++;
  }
  return out;
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  nonbreakingspace: ' ',
  ensp: ' ',
  emsp: ' ',
  emsp13: ' ',
  emsp14: ' ',
  numsp: ' ',
  puncsp: ' ',
  thinsp: ' ',
  verythinspace: ' ',
  hairsp: ' ',
  mediumspace: ' ',
  thickspace: ' ',
  tab: '\t',
  newline: '\n',
  colon: ':',
  semi: ';',
  comma: ',',
  period: '.',
  excl: '!',
  num: '#',
  lowbar: '_',
  hyphen: '-',
  dash: '-',
  ndash: '–',
  mdash: '—',
  equals: '=',
  verbar: '|',
  sol: '/',
  bsol: '\\',
  ast: '*',
  lpar: '(',
  rpar: ')',
  lsqb: '[',
  rsqb: ']',
  lcub: '{',
  rcub: '}',
  shy: '\u00ad',
  zerowidthspace: '\u200b',
  negativeverythinspace: '\u200b',
  negativethinspace: '\u200b',
  negativemediumspace: '\u200b',
  negativethickspace: '\u200b',
  zwnj: '\u200c',
  zwj: '\u200d',
  lrm: '\u200e',
  rlm: '\u200f',
  nobreak: '\u2060',
  wj: '\u2060',
  af: '\u2061',
  applyfunction: '\u2061',
  it: '\u2062',
  invisibletimes: '\u2062',
  ic: '\u2063',
  invisiblecomma: '\u2063',
};

// 依 HTML5 §13.2.5.75–76 線性時間解碼十進位、十六進位（支援任意前導零與無分號數值參照）及常見 HTML5 命名實體（含隱形／空白字元），
// 防止以 `Rate li&shy;mit`、`Rate&ensp;limit`、`&#0000000109;` 或 `&#109it` 繞過失敗橫幅與否定前綴守衛。
function decodeHtmlCharRefs(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(?:#0*([1-9]\d{0,6}|0);?|#[xX]0*([1-9a-fA-F][0-9a-fA-F]{0,5}|0);?|([A-Za-z][A-Za-z0-9]{1,31});)/g,
    (full, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined || hex !== undefined) {
        const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return '\ufffd';
        }
        return String.fromCodePoint(cp);
      }
      const mapped = NAMED_HTML_ENTITIES[named!.toLowerCase()];
      return mapped ?? full;
    },
  );
}

function normalizeCellVariants(cell: string): string[] {
  const collapsed = stripInvisible(cell);
  const spaced = cell.replace(INVISIBLE_RE, ' ');
  const out: string[] = [];
  for (const base of collapsed === spaced ? [collapsed] : [collapsed, spaced]) {
    const decoded = decodeHtmlCharRefs(stripInlineHtmlTags(base));
    const v1 = stripInlineEmphasis(stripInvisible(decoded)).trim();
    const v2 = stripInlineEmphasis(decoded.replace(INVISIBLE_RE, ' ')).trim();
    if (!out.includes(v1)) out.push(v1);
    if (!out.includes(v2)) out.push(v2);
  }
  return out;
}

function stripInlineEmphasis(text: string): string {
  // 凡非英數邊界旁的 `_` 均視為 CommonMark 強調底線（涵蓋 `>`、`|`、`:`、emoji 等），同時保留詞中底線（如 `unresolved_findings`、`in_progress`）。
  return text
    .replace(/\*+/g, '')
    .replace(/~~/g, '')
    .replace(/(^|[^A-Za-z0-9])_+|_+(?=$|[^A-Za-z0-9])/g, '$1');
}

function isZeroValueToken(rawValue: string): boolean {
  const normalized = rawValue.replace(/[,.;:)}\]]+$/, '').toLowerCase();
  return normalized === '0' || normalized === 'none';
}

const TABLE_ZERO_REQUIRED_HEADER_RE = new RegExp(
  `\\b(?:unresolved(?:\\s+${UNRESOLVED_QUALIFIER}${UNRESOLVED_PROSE_NOUN}s?)?|(?:blocking|actionable|open)\\s+${UNRESOLVED_PROSE_NOUN}s?(?:\\s+posted)?)\\b`,
  'i',
);

// 依 GFM § 4.10 在實體解碼與行內程式碼遮罩「之前」以原始未跳脫 `|` 切分表格儲存格（並透過 start.headerRest 剝除清單標記避免欄位位移），
// 逐格正規化後檢查計數欄位：任一資料列不為 0／none 即直接失敗；所有資料列皆為 0／none 時回傳可安全遮蔽之表頭列索引映射。
function inspectAndMaskCleanGfmCountTables(text: string): {
  hasNonZeroTableCell: boolean;
  maskedText: string;
  cleanHeaderReplacements: Map<number, string>;
} {
  const cleanHeaderReplacements = new Map<number, string>();
  if (!text.includes('|') || !text.includes('\n')) {
    return { hasNonZeroTableCell: false, maskedText: text, cleanHeaderReplacements };
  }
  const lines = text.split('\n');
  let i = 0;
  let changed = false;
  while (i + 1 < lines.length) {
    const start = isGfmTableStart(lines[i]!, lines[i + 1], 0, false);
    if (start === null) {
      i++;
      continue;
    }
    const headerCells = splitGfmTableRowCells(start.headerRest, false);
    if (!headerCells || headerCells.length === 0) {
      i++;
      continue;
    }
    const trackedCols: number[] = [];
    for (let c = 0; c < headerCells.length; c++) {
      if (normalizeCellVariants(headerCells[c]!).some((v) => TABLE_ZERO_REQUIRED_HEADER_RE.test(v))) {
        trackedCols.push(c);
      }
    }
    let bodyEnd = i + 2;
    const bodyRows: string[][] = [];
    while (bodyEnd < lines.length) {
      const rowLine = lines[bodyEnd]!;
      const rowCols = leadingIndentColumns(rowLine).cols;
      if (
        IS_BLANK_LINE(rowLine)
        || isBlockquoteLine(rowLine)
        || isParagraphInterruptingBlock(rowLine, start.tableMinCol)
        || hasAnyListItemAt(rowLine, start.tableMinCol)
        || rowCols < start.tableMinCol
        || rowCols >= start.tableMinCol + 4
      ) {
        break;
      }
      const cells = splitGfmTableRowCells(rowLine.slice(leadingIndentColumns(rowLine).contentIndex), false);
      if (!cells) break;
      bodyRows.push(cells);
      bodyEnd++;
    }
    if (trackedCols.length > 0 && bodyRows.length > 0) {
      for (const rowCells of bodyRows) {
        for (const colIdx of trackedCols) {
          const rawCell = rowCells[colIdx] ?? '';
          const variants = normalizeCellVariants(rawCell);
          if (variants.length === 0 || !variants.every((v) => v.length > 0 && isZeroValueToken(v))) {
            return { hasNonZeroTableCell: true, maskedText: text, cleanHeaderReplacements };
          }
        }
      }
      // 所有資料列的計數欄均為明確 0／none，將該計數表頭欄替換為中性占位避免 `Unresolved findings |` 誤觸 kvRe。
      const maskedHeader = headerCells.map((cell, idx) => (trackedCols.includes(idx) ? 'Count' : cell));
      const replacement = `| ${maskedHeader.join(' | ')} |`;
      lines[i] = replacement;
      cleanHeaderReplacements.set(i, replacement);
      changed = true;
    }
    i = bodyEnd;
  }
  return { hasNonZeroTableCell: false, maskedText: changed ? lines.join('\n') : text, cleanHeaderReplacements };
}

function hasUnresolvedProseMarker(rawText: string, tableAlreadyChecked = false): boolean {
  let text = rawText;
  if (!tableAlreadyChecked) {
    const tableCheck = inspectAndMaskCleanGfmCountTables(rawText);
    if (tableCheck.hasNonZeroTableCell) return true;
    text = tableCheck.maskedText;
  }
  if (new RegExp(`${POSITIVE_DECIMAL_RE}\\s+unresolved\\b`, 'i').test(text)) return true;
  if (new RegExp(`${POSITIVE_DECIMAL_RE}\\s+${UNRESOLVED_QUALIFIER}${UNRESOLVED_PROSE_NOUN}s?\\s+unresolved\\b`, 'i').test(text)) {
    return true;
  }
  if (new RegExp(`${POSITIVE_DECIMAL_RE}\\s+(?:blocking|actionable|open)\\s+${UNRESOLVED_PROSE_NOUN}s?\\b`, 'i').test(text)) {
    return true;
  }
  const unresolvedFieldRe = /["']?\bunresolved_findings["']?\s*[:=]\s*([^\s}]+)/gi;
  let fieldMatch: RegExpExecArray | null;
  while ((fieldMatch = unresolvedFieldRe.exec(text)) !== null) {
    if (!isZeroValueToken(fieldMatch[1]!)) return true;
  }
  if (/["']?\bhas_unresolved_findings["']?\s*[:=]\s*["']?(?:true|yes|1)\b/i.test(text)) return true;
  if (/\bhas\s+unresolved\b/i.test(text)) return true;
  // 偵測「Findings are unresolved / Issues remain unresolved / Review is unresolved」等連綴動詞句型，同時排除明確否定或 0 計數前綴。
  const linkingUnresolvedRe = /\b(?:is|are|was|were|be|been|being|remain|remains|remained|stay|stays|stayed|still)\s+unresolved\b/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkingUnresolvedRe.exec(text)) !== null) {
    const lineStart = text.lastIndexOf('\n', linkMatch.index) + 1;
    const beforeClause = text.slice(Math.max(lineStart, linkMatch.index - 48), linkMatch.index);
    const clause = beforeClause.slice(Math.max(beforeClause.lastIndexOf('.'), beforeClause.lastIndexOf(';'), beforeClause.lastIndexOf('!')) + 1);
    if (/(?:^|[^\w.,])(?:not|no|none|neither|without|zero|(?<![\d.,])0)\b/i.test(clause)) continue;
    return true;
  }
  // 偵測非零的 `Blocking issues: 1`、`Actionable comments posted: 2`、`Open issues: 3` 等業者計數橫幅。
  const severityKvRe = new RegExp(`\\b(?:blocking|actionable|open)\\s+${UNRESOLVED_PROSE_NOUN}s?(?:\\s+posted)?[ \\t]*[:=|][ \\t]*(?:\\n[ \\t]*)?([^\\s|]+)`, 'gi');
  let sevMatch: RegExpExecArray | null;
  while ((sevMatch = severityKvRe.exec(text)) !== null) {
    if (!isZeroValueToken(sevMatch[1]!)) return true;
  }
  // 先擷取 `unresolved [qualifier] [noun] [:|=|｜]` 後的實際數值再判定，避免 `0,1`／`0.1`／`01` 混過且容許句尾 `0.`。
  const kvRe = new RegExp(`\\bunresolved(?:\\s+${UNRESOLVED_QUALIFIER}${UNRESOLVED_PROSE_NOUN}s?\\b)?[ \\t]*[:=|][ \\t]*(?:\\n[ \\t]*)?([^\\s|]+)`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = kvRe.exec(text)) !== null) {
    if (!isZeroValueToken(m[1]!)) return true;
  }
  const bareRe = new RegExp(`\\bunresolved\\s+${UNRESOLVED_QUALIFIER}${UNRESOLVED_PROSE_NOUN}s?\\b`, 'gi');
  while ((m = bareRe.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 28), m.index);
    const after = text.slice(m.index + m[0]!.length);
    const hasColonOrEquals = /^[ \t]*[:=]/.test(after);
    // 排除 `non-zero`、`more than zero`、`> 0`、`!= 0`、`not 0` 等比較或否定前綴，避免將明確非零聲明誤判為零。
    const hasNonZeroPrefix = /(?:(?:\b(?:not|non|than|over|above|exceed(?:s|ing)?)|[<>!=~]|-)[ \t]*)(?:0|zero)[ \t]+$/i.test(before);
    if (!hasColonOrEquals && !hasNonZeroPrefix && /(?:^|[^\w.,])(?:no|zero|(?<![\d.,])0|without)[ \t]+$/i.test(before)) continue;
    const afterKv = /^[ \t]*[:=|]\s*([^\s|]+)/i.exec(after);
    if (afterKv && isZeroValueToken(afterKv[1]!)) continue;
    return true;
  }
  return false;
}

function hasStructuredFailureMarkerSinglePass(text: string, tableAlreadyChecked = false): boolean {
  return STRUCTURED_FAILURE_MARKER_RE.test(text)
    || hasUnresolvedProseMarker(text, tableAlreadyChecked)
    || isGeminiFailure(text)
    || isCodeRabbitFailure(text)
    || isClaudeFailure(text)
    || isCopilotFailure(text);
}

function hasStructuredFailureMarker(text: string, tableAlreadyChecked = false): boolean {
  // 若尚未進行原始 GFM 表格檢查，必須於字元實體解碼（如 `&#124;` -> `|`）之前切分表格儲存格，防範實體管線位移欄位。
  let input = text;
  if (!tableAlreadyChecked) {
    const preTable = inspectAndMaskCleanGfmCountTables(text);
    if (preTable.hasNonZeroTableCell) return true;
    input = preTable.maskedText;
  }
  // 同時掃描「刪除隱形字元」與「隱形字元轉空白」兩種正規化版本，依序剝除行內 HTML 標籤、解碼 HTML 字元實體（含十進位／十六進位／命名實體），
  // 並再次剝除實體解碼後產生的隱形字元與強調符號，兼顧 `**Unresolved findings:** 0` 不誤判與 `Rate li&#109;it`／`Unresolved find&#105;ngs: 2` 必被攔截。
  const collapsed = stripInvisible(input);
  const spaced = input.replace(INVISIBLE_RE, ' ');
  for (const variant of collapsed === spaced ? [collapsed] : [collapsed, spaced]) {
    const decoded = decodeHtmlCharRefs(stripInlineHtmlTags(variant));
    const dCollapsed = stripInvisible(decoded);
    const dSpaced = decoded.replace(INVISIBLE_RE, ' ');
    for (const finalVariant of dCollapsed === dSpaced ? [dCollapsed] : [dCollapsed, dSpaced]) {
      if (hasStructuredFailureMarkerSinglePass(stripInlineEmphasis(finalVariant), true)) return true;
    }
  }
  return false;
}

// 專用於負向業者註解失敗檢查：記錄圍欄開啟時的引用深度（避免 `> ``` ` 外溢或頂層圍欄被 `> ``` ` 誤關），
// 並在 CommonMark 段落中斷邊界（引用深度變化、標題、可中斷清單、圍欄、HTML 區塊與 GFM 表格）切斷段落，同時完整擷取引用列、`--!>` 驟閉與 EOF 未閉合註解。
function scanActiveVendorComments(normalized: string): string[] {
  const workLines = normalized.split('\n');
  const comments: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceMinContentCol = 0;
  let fenceMaxCloseIndent = 3;
  let fenceDepth = 0;
  const listContentCols: ListColEntry[] = [];
  const activeListCol = () => (listContentCols.length > 0 ? listContentCols[listContentCols.length - 1]!.col : 0);
  let inHtmlComment = false;
  let inGfmTable = false;
  let currentComment = '';

  const stripLine = (raw: string) =>
    isBlockquoteLine(raw) ? stripBlockquotePrefix(raw) : { content: raw, depth: 0 };

  const isSingleLineVendorBlock = (line: string) =>
    ATX_HEADING_RE.test(line)
    || THEMATIC_BREAK_RE.test(line)
    || SETEXT_UNDERLINE_RE.test(line)
    || EMPTY_LIST_ITEM_RE.test(line);

  const isVendorBlockBoundary = (line: string, nextLine: string | undefined) =>
    IS_BLANK_LINE(line)
    || isOpeningFence(line, activeListCol(), true) !== null
    || isSingleLineVendorBlock(line)
    || isParagraphInterruptingBlock(line, activeListCol())
    || /^ {0,3}<!--/.test(line)
    || HTML_BLOCK_OPENER_RE.test(line)
    || isGfmTableStart(line, nextLine, activeListCol(), true) !== null;

  let idx = 0;
  while (idx < workLines.length) {
    const rawLine = workLines[idx]!;
    const stripped = stripLine(rawLine);
    const curDepth = stripped.depth;
    const effectiveLine = stripped.content;
    if (fenceChar !== null) {
      if (curDepth < fenceDepth) {
        // 離開開啟圍欄的引用深度即自動關閉該引用內圍欄，目前這一列須照常掃描。
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        fenceDepth = 0;
      } else if (curDepth > fenceDepth) {
        // 外層圍欄中的引用列（如頂層圍欄內的 `> ``` `）屬字面程式碼，不得提早關閉外層圍欄。
        idx++;
        continue;
      } else if (fenceMinContentCol > 0 && !IS_BLANK_LINE(effectiveLine) && leadingIndentColumns(effectiveLine).cols < fenceMinContentCol) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        fenceDepth = 0;
      } else if (isClosingFence(effectiveLine, fenceChar, fenceLen, fenceMinContentCol, fenceMaxCloseIndent)) {
        fenceChar = null;
        fenceLen = 0;
        fenceMinContentCol = 0;
        fenceMaxCloseIndent = 3;
        fenceDepth = 0;
        idx++;
        continue;
      } else {
        idx++;
        continue;
      }
    }

    let cur = effectiveLine;
    let resumed = false;
    if (inHtmlComment) {
      const close = findHtmlCommentClose(cur, 0, true);
      if (!close) {
        currentComment += `\n${cur}`;
        idx++;
        continue;
      }
      comments.push(`${currentComment}\n${cur.slice(0, close.index + close.len)}`);
      currentComment = '';
      inHtmlComment = false;
      cur = cur.slice(close.index + close.len);
      resumed = true;
    }

    if (!resumed) {
      if (IS_BLANK_LINE(cur)) {
        popDedentedListCols(cur, listContentCols);
        inGfmTable = false;
        idx++;
        continue;
      }
      popDedentedListCols(cur, listContentCols);
      const prevListCol = activeListCol();
      const openFence = isOpeningFence(cur, prevListCol);
      const nextStripped = idx + 1 < workLines.length ? stripLine(workLines[idx + 1]!) : null;
      const nextEff = nextStripped && nextStripped.depth === curDepth ? nextStripped.content : undefined;
      const tableStart = !inGfmTable ? isGfmTableStart(cur, nextEff, prevListCol, false) : null;
      pushListItemCols(cur, listContentCols);
      if (openFence) {
        inGfmTable = false;
        fenceChar = openFence.ch;
        fenceLen = openFence.len;
        fenceMinContentCol = openFence.minContentCol;
        fenceMaxCloseIndent = openFence.maxCloseIndent;
        fenceDepth = curDepth;
        idx++;
        continue;
      }
      // 略過非段落中的 4 空白／5 空白清單縮排程式碼列，既避免縮排註解範例誤拒，亦防止縮排程式碼內的孤立反引號與下一段合併吞噬失敗註解。
      if (!inGfmTable && (isIndentedCodeLine(cur) || isListIndentedCodeLine(cur, prevListCol))) {
        idx++;
        continue;
      }
      if (inGfmTable) {
        if (isParagraphInterruptingBlock(cur, activeListCol()) || hasAnyListItemAt(cur, activeListCol())) {
          inGfmTable = false;
        }
      } else if (tableStart !== null) {
        inGfmTable = true;
      }
    } else if (IS_BLANK_LINE(cur)) {
      idx++;
      continue;
    }

    const singleLine = inGfmTable || isSingleLineVendorBlock(cur);
    const paraLines: string[] = [cur];
    let end = idx + 1;
    if (!singleLine) {
      while (end < workLines.length) {
        const nextStripped = stripLine(workLines[end]!);
        if (nextStripped.depth !== curDepth) break;
        const afterNext = end + 1 < workLines.length ? stripLine(workLines[end + 1]!) : null;
        const afterNextEff = afterNext && afterNext.depth === curDepth ? afterNext.content : undefined;
        if (isVendorBlockBoundary(nextStripped.content, afterNextEff)) break;
        popDedentedListCols(nextStripped.content, listContentCols);
        pushListItemCols(nextStripped.content, listContentCols);
        paraLines.push(nextStripped.content);
        end++;
      }
    }
    const para = paraLines.join('\n');
    const findClosingBackticks = createBacktickMatcher(para);
    let p = 0;
    while (p < para.length) {
      if (para[p] === '`' && !isEscapedAt(para, p)) {
        let runEnd = p;
        while (runEnd < para.length && para[runEnd] === '`') runEnd++;
        const tickLen = runEnd - p;
        const closeStart = findClosingBackticks(p, tickLen);
        p = closeStart === -1 ? runEnd : closeStart + tickLen;
        continue;
      }
      if (para.startsWith('<!--', p) && !isEscapedAt(para, p)) {
        if (para.startsWith('<!-->', p) || para.startsWith('<!--->', p)) {
          const abruptLen = para.startsWith('<!--->', p) ? 6 : 5;
          comments.push(para.slice(p, p + abruptLen));
          p += abruptLen;
          continue;
        }
        const close = findHtmlCommentClose(para, p + 4, true);
        if (close !== null) {
          comments.push(para.slice(p, close.index + close.len));
          p = close.index + close.len;
          continue;
        }
        inHtmlComment = true;
        currentComment = para.slice(p);
        break;
      }
      // 跳過行內 HTML 標籤（含屬性內反引號如 `<span title="\`">`），避免屬性中的反引號配對吞噬衝突業者失敗註解。
      if (para[p] === '<') {
        const inlineTag = matchCommonMarkInlineTag(para, p);
        if (inlineTag !== null) {
          p = inlineTag.endIndex + 1;
          continue;
        }
      }
      p++;
    }
    idx = end;
  }
  if (inHtmlComment && currentComment.length > 0) {
    comments.push(currentComment);
  }
  return comments;
}

function isVendorFailureComment(comment: string, requireVendorMarker = false): boolean {
  const cCollapsed = stripInvisible(comment);
  const cSpaced = comment.replace(INVISIBLE_RE, ' ');
  if (
    /review[-_ ]state:/i.test(cCollapsed)
    || /review[-_ ]state:/i.test(cSpaced)
    || /code-review-skipped(?:-automatic)?/i.test(cCollapsed)
    || /code-review-skipped(?:-automatic)?/i.test(cSpaced)
    || hasIncompleteCodeRabbitPublication(cCollapsed)
  ) {
    return true;
  }
  if (
    requireVendorMarker
    && !VENDOR_MARKER_TEXT_RE.test(cCollapsed)
    && !VENDOR_MARKER_TEXT_RE.test(cSpaced)
  ) {
    return false;
  }
  return hasStructuredFailureMarker(comment);
}

// 檢查有效（非程式碼區塊／行內程式碼範例）HTML 註解是否夾帶衝突的業者失敗／略過／進行中／不完整發佈標記；
// 僅針對已通過驗證的收據本身（每條至多豁免一次）放行，並要求帶業者或狀態標記，避免普通非業者 HTML 註解誤判。
function hasConflictingVendorFailureComment(body: string, exemptComments: readonly string[] = []): boolean {
  const normalized = body.replace(/\r\n?/g, '\n');
  const activeComments = scanActiveVendorComments(normalized);
  const remainingExempt = exemptComments.map((c) => c.trim());
  for (const comment of activeComments) {
    const trimmed = comment.trim();
    const exemptIdx = remainingExempt.indexOf(trimmed);
    if (exemptIdx !== -1) {
      remainingExempt.splice(exemptIdx, 1);
      continue;
    }
    if (isVendorFailureComment(comment, true)) return true;
  }
  return false;
}

function hasActiveProseFailure(body: string): boolean {
  const normalized = body.replace(/\r\n?/g, '\n');
  // 依 GFM § 4.10 先在未遮罩行內程式碼與未解碼實體前切分表格計數欄，防止 `` `0 | 5` `` 與 `&#124;` 位移欄位繞過非零檢查。
  const rawActiveLines = activeMarkdownLines(normalized, {
    stripRawHtmlType1: false,
    allowAbruptHtmlCommentClose: true,
    maskAllInlineCode: false,
  });
  const tableCheck = inspectAndMaskCleanGfmCountTables(rawActiveLines.join('\n'));
  if (tableCheck.hasNonZeroTableCell) return true;
  const maskedActiveLines = activeMarkdownLines(normalized, {
    stripRawHtmlType1: false,
    allowAbruptHtmlCommentClose: true,
    maskAllInlineCode: true,
  });
  for (const [lineIdx, replacement] of tableCheck.cleanHeaderReplacements) {
    if (lineIdx < maskedActiveLines.length) {
      maskedActiveLines[lineIdx] = replacement;
    }
  }
  return hasStructuredFailureMarker(maskedActiveLines.join('\n'), true);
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

  const ownNames = Object.getOwnPropertyNames(parsed);
  if (Object.hasOwn(parsed, '__proto__') || ownNames.some((k) => !ALLOWED_REVIEWLATCH_RECEIPT_KEYS.has(k))) {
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
  // 必須在排除所有折疊／程式碼 HTML 容器（`<details>`/`<code>`/`<pre>` 等）後仍存在完整且無隱形字元的 `**Reviewed commit:** \`<sha>\`` 宣告，
  // 防止將完整宣告藏於 `<details>` 內、僅在外部補一個空標籤 `**Reviewed commit:**` 繞過驗證。
  const visibleOutsideContainers = activeMarkdownLines(body.replace(/\r\n/g, '\n'), {
    stripQuotesAndIndent: true,
    stripInlineCode: true,
    stripHtmlContainers: true,
  });
  const outsideCommit = extractReviewedCommitFromLines(visibleOutsideContainers, true);
  if (outsideCommit === null || outsideCommit !== visibleCommit) return null;

  // 檢查有效正文與非本身之有效 HTML 註解不含速率限制、額度耗盡、未完成、未解意見或衝突業者狀態標記。
  if (hasActiveProseFailure(body)) return null;
  if (hasConflictingVendorFailureComment(body, [candidate.line])) return null;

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
  const normalized = body.replace(/\r\n?/g, '\n');
  // 僅針對有效業者 HTML 註解（含引用、`--!>` 與 EOF 未閉合，排除圍欄／行內程式碼）辨識業者標記並檢查失敗訊號或未知 review-state: 欄位。
  const activeComments = scanActiveVendorComments(normalized);
  const hasActiveVendorMarker = activeComments.some((comment) =>
    VENDOR_MARKER_TEXT_RE.test(stripInvisible(comment)) || VENDOR_MARKER_TEXT_RE.test(comment.replace(INVISIBLE_RE, ' ')),
  );
  if (!hasActiveVendorMarker) return false;
  if (activeComments.some((comment) => isVendorFailureComment(comment))) {
    return true;
  }
  const activeProse = activeMarkdownLines(normalized, {
    stripRawHtmlType1: false,
    allowAbruptHtmlCommentClose: true,
    maskAllInlineCode: true,
  }).join('\n');
  const proseCollapsed = stripInlineEmphasis(stripInlineHtmlTags(stripInvisible(activeProse)));
  const proseSpaced = stripInlineEmphasis(stripInlineHtmlTags(activeProse.replace(INVISIBLE_RE, ' ')));
  return /review[-_ ]state:/i.test(proseCollapsed)
    || /review[-_ ]state:/i.test(proseSpaced)
    || hasActiveProseFailure(normalized);
}

export function completedStructuredSummary(body: string): CompletedStructuredSummary | null {
  if (typeof body !== 'string') return null;
  if (isCodexSummary(body)) {
    if (isReviewLatchSummary(body)) return null;
    if (BIDI_CONTROL_RE.test(body)) return null;
    const codex = completedCodexSummary(body);
    if (!codex) return null;
    const lines = body.split('\n');
    const afterHeader = lines.slice(2).join('\n');
    // 結構化模式要求 Codex 的 Code Review 完成列必須位於折疊／程式碼容器（`<details>`、`<code>` 等）外部，同時維持既有 `codex` 模式獨立不變。
    const outsideContainerLines = activeMarkdownLines(afterHeader, {
      stripQuotesAndIndent: true,
      stripInlineCode: true,
      stripHtmlContainers: true,
      splitLeadingPipeLines: true,
    });
    let validOutsideCodeReviewRows = 0;
    for (const line of outsideContainerLines) {
      const cells = splitGfmTableRowCells(line, true);
      if (!cells || cells.length < 3) continue;
      if (!normalizeCellVariants(cells[0]!).some((v) => /\bcode\s+review\b/i.test(v))) continue;
      const completed = /^\s*✅ \*\*Completed\*\* <relative-time>([^<]+)<\/relative-time>\s*$/.exec(cells[1]!);
      const shortSha = /^\s*`([0-9a-f]{7,40})`\s*$/i.exec(cells[2]!)?.[1];
      const at = validIsoTime(completed?.[1]);
      if (at === codex.at && shortSha !== undefined && codex.sha.startsWith(shortSha.toLowerCase())) {
        validOutsideCodeReviewRows++;
      }
    }
    if (validOutsideCodeReviewRows !== 1) return null;
    // 若 Security Review 表格列明示失敗、略過、中止或仍執行中（含前導空白、跳脫管線、隱形字元、行內 HTML 或強調排版），即便 JSON 欄位宣稱完成仍必須拒收。
    const activeLines = activeMarkdownLines(afterHeader, { splitLeadingPipeLines: true });
    for (const row of activeLines) {
      const cells = splitGfmTableRowCells(row, true);
      if (!cells || cells.length < 2) continue;
      if (!normalizeCellVariants(cells[0]!).some((v) => /\bsecurity\s+review\b/i.test(v))) continue;
      const statusVariants = normalizeCellVariants(cells[1]!);
      if (statusVariants.some((s) => /❌|⚠️|\b(?:failed|error|skipped|aborted|in[\s_-]+progress|pending|incomplete|timed[\s_-]*out)\b/i.test(s))) {
        return null;
      }
    }
    if (hasActiveProseFailure(body)) return null;
    if (hasConflictingVendorFailureComment(body, [CODEX_SUMMARY_MARKER, lines[1] ?? ''])) return null;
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
  if (isInlineCountReviewKind(kind)) {
    const isBotSignal =
      isBotReviewMarkerForKind(kind, review.body)
      || isBotFailureForKind(kind, review.body)
      || (typeof review.inlineCommentCount === 'number' && review.inlineCommentCount > 0);
    const clean = isBotSignal && isCleanBotReviewForKind(kind, review);
    return {
      isInvalidSummary: isBotSignal && !clean,
      verifiedCommit: clean ? review.commit : null,
    };
  }
  // structured 模式絕不退回寬鬆 reviewedCommit()，且摘要宣告的 commit_sha 必須與非 UNKNOWN 的 GitHub review.commit 完全一致。
  const isStructuredSum = isStructuredSummary(review.body);
  const summary = isStructuredSum ? completedStructuredSummary(review.body) : null;
  const matchesReviewCommit =
    summary !== null && review.commit !== UNKNOWN_COMMIT_SHA && summary.sha === review.commit;
  return {
    isInvalidSummary: isStructuredSum && !matchesReviewCommit,
    verifiedCommit: matchesReviewCommit ? summary.sha : null,
  };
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

  // 正向宣告 **Nothing blocking.** 維持嚴格比對；阻擋與額外發現訊號先剝除隱形字元，並以嚴格空清單不開啟引用段落（`> *` 不吞後續列）掃描有效正文與 GFM alert。
  const nothingBlockingDeclared = /(?:^|\n)[ \t]*\*\*Nothing blocking\.\*\*/i.test(activeText);
  const activeNegativeText = stripInvisible(activeText);
  const strictNegativeText = stripInvisible(
    activeMarkdownLines(normalized, { stripQuotesAndIndent: true, stripInlineCode: true, emptyListStartsBqParagraph: false }).join('\n'),
  );
  const hasAdditionalFindings = /\*\*Additional findings\*\*/i.test(activeNegativeText)
    || /\*\*Additional findings\*\*/i.test(strictNegativeText)
    || /\*\*Additional findings\*\*/i.test(disallowedNegativeText);
  const alertNegativeText = stripInvisible(extractGfmAlertText(normalized, false));
  const disallowedAlertNegativeText = hasDisallowedHtml ? stripInvisible(extractGfmAlertText(normalized, true)) : '';
  const hasBlockingSignal = hasClaudeBlockingText(activeNegativeText, nothingBlockingDeclared)
    || hasClaudeBlockingText(strictNegativeText, nothingBlockingDeclared)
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
  isInvalidSummary: boolean;
  verifiedCommit: string | null;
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
    const { isInvalidSummary, verifiedCommit } = classifyReviewForPolicy(r, policy.review.kind);
    const isInvalidCodex = policy.review.kind === 'codex' && isInvalidSummary;
    const isInlineBotKind = isInlineCountReviewKind(policy.review.kind);
    const isInvalidGemini = policy.review.kind === 'gemini' && isInvalidSummary;
    // 一般 COMMENTED 不撤銷人工 approval；在 codex、行內意見型 AI 審查與 structured 模式下，未攜帶有效或異常審查訊號的一般留言不覆寫既有審查紀錄，但異常／未完成／含行內意見／失敗或配額錯誤摘要必須覆寫。
    if (
      r.state === 'COMMENTED' &&
      (policy.review.kind === 'approval' ||
        (policy.review.kind === 'codex' && !isInvalidSummary && !verifiedCommit) ||
        (isInlineBotKind && !isInvalidSummary && !verifiedCommit) ||
        (policy.review.kind === 'structured' && !isInvalidSummary && !verifiedCommit))
    ) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(r.state)) continue;
    const priority = reviewTiePriority(r.state, isInvalidSummary);
    const prev = latest.get(login);
    if (!prev || instant > prev.instant || (instant === prev.instant && priority >= prev.priority)) {
      latest.set(login, { review: r, instant, priority, isInvalidCodex, isInvalidGemini, isInvalidSummary, verifiedCommit });
    }
  }
  return latest;
}

export function currentReviewers(snapshot: Snapshot, policy: Policy): string[] {
  const baseChangeInstant = snapshot.lastBaseChange ? reviewTimeInstant(snapshot.lastBaseChange) : null;
  return [...latestTrustedReviews(snapshot, policy).entries()].filter(([, entry]) => {
    const r = entry.review;
    // 防禦離線快照將 head 與 review.commit 同設為 40 個零（UNKNOWN_COMMIT_SHA）時誤判為有效審查。
    if (r.commit === UNKNOWN_COMMIT_SHA || r.commit !== snapshot.head) return false;
    if (baseChangeInstant !== null && (!Number.isFinite(baseChangeInstant) || entry.instant <= baseChangeInstant)) return false;
    if (policy.review.kind === 'approval') return r.state === 'APPROVED';
    if (isInlineCountReviewKind(policy.review.kind)) return isCleanBotReviewForKind(policy.review.kind, r);
    if (policy.review.kind === 'structured') {
      if (r.state === 'APPROVED') return !entry.isInvalidSummary;
      return r.state === 'COMMENTED' && !entry.isInvalidSummary && entry.verifiedCommit === snapshot.head;
    }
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
