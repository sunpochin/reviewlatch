/*
檔案用途：提供可組合的 PR 狀態與討論檢查；所在層：不做 I/O 的核心。
主要關聯：gate.ts、index.ts、tests/unit/readiness.test.ts；不代表完整合併授權。
*/
import { ASCII_LOGIN_RE, githubHttpsUrl, hasInvisibleChars, InputError, isPlainObject, parseIsoInstant, repository } from './model.ts';
import type { ExternalCommentAuthorType, ExternalCommentsEvidence, ExternalCommentSource } from './model.ts';
import type { ExternalCommentsPolicy } from './policy.ts';
export type StateRule = { allow: readonly string[]; deny?: never } | { deny: readonly string[]; allow?: never };
export type PrState = { state: string; draft: boolean; baseBranch: string; mergeable: string; mergeState: string };
export type StatePolicy = {
  baseBranches: readonly string[];
  purpose?: 'merge' | 'review';
  mergeable?: StateRule;
  mergeState?: StateRule;
};
export type StateReason = { code: 'closed' | 'draft' | 'base' | 'mergeable' | 'mergeState'; detail?: string };

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

function isDenseStrings(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i) || typeof value[i] !== 'string') return false;
  }
  return true;
}

function readDenseStringSnapshot(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return null;
    const item = value[i];
    if (typeof item !== 'string') return null;
    out.push(item);
  }
  return out;
}

function rejected(value: string, rule: StateRule): boolean {
  // deny 只列出已知禁用狀態；缺少或夾帶隱形字元的狀態不是合法值，必須先擋下不完整證據。
  if (typeof value !== 'string' || !value.trim() || hasInvisibleChars(value)) return true;
  // 不可讓互相矛盾的規則或繼承自原型鏈的欄位因優先順序而放行；未經 TS 檢查的設定也要拒絕。
  if (!isPlainObject(rule)) return true;
  const allow = Object.hasOwn(rule, 'allow');
  if (allow === Object.hasOwn(rule, 'deny')) return true;
  const values = allow ? rule.allow : rule.deny;
  if (!isDenseStrings(values)) return true;
  return allow ? !values.includes(value) : values.includes(value);
}

// 預設拒絕未知狀態。deny 是既有系統遷移用的明示政策，不可誤當完整的安全閘門。
export function inspectPrState(pr: PrState, policy: StatePolicy): StateReason[] {
  const reasons: StateReason[] = [];
  if (pr.state !== 'OPEN') reasons.push({ code: 'closed' });
  if (pr.draft !== false) reasons.push({ code: 'draft' });
  // 若呼叫端傳入字串（如 'main-release'），.includes() 會誤做子字串匹配；必須確認是密集字串陣列。
  if (!isDenseStrings(policy.baseBranches) || !policy.baseBranches.includes(pr.baseBranch)) reasons.push({ code: 'base', detail: pr.baseBranch });
  if (policy.purpose !== 'review') {
    // 只為省略的政策補預設；JSON 明示的 null 是無效規則，不能當作未設定。
    if (rejected(pr.mergeable, policy.mergeable === undefined ? { allow: ['MERGEABLE'] } : policy.mergeable)) reasons.push({ code: 'mergeable', detail: pr.mergeable });
    if (rejected(pr.mergeState, policy.mergeState === undefined ? { allow: ['CLEAN'] } : policy.mergeState)) reasons.push({ code: 'mergeState', detail: pr.mergeState });
  }
  return reasons;
}

// 分頁不完整或計數無效都不能當作零條；呼叫端仍負責取得最新的完整證據。
export function inspectThreads(unresolved: number, complete: boolean): Array<{ code: 'threads' | 'threadsIncomplete'; detail?: string }> {
  const reasons: Array<{ code: 'threads' | 'threadsIncomplete'; detail?: string }> = [];
  if (complete !== true || !Number.isSafeInteger(unresolved) || unresolved < 0) reasons.push({ code: 'threadsIncomplete' });
  if (Number.isSafeInteger(unresolved) && unresolved > 0) reasons.push({ code: 'threads', detail: String(unresolved) });
  return reasons;
}

const IS_BLANK_LINE = (line: string) => /^[ \t]*$/.test(line);

function isOpeningFence(rawLine: string): { ch: '`' | '~'; len: number } | null {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
  if (!m) return null;
  const marker = m[1]!;
  const rest = m[2]!;
  const ch = marker[0] === '~' ? '~' : '`';
  // 依 CommonMark §4.5：反引號圍欄的 info string 不可含反引號（否則屬同行 inline code span）。
  if (ch === '`' && rest.includes('`')) return null;
  return { ch, len: marker.length };
}

function isClosingFence(rawLine: string, fenceChar: '`' | '~', fenceLen: number): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
  if (!m) return false;
  const marker = m[1]!;
  return marker[0] === fenceChar && marker.length >= fenceLen;
}

// 依 HTML5 / CommonMark §6.6 識別簡短空註解 `<!-->`、`<!--->` 與一般 `-->` 結尾，回傳結尾之後的索引（未閉合回傳 -1）。
function findHtmlCommentCloseEnd(text: string, afterOpen: number): number {
  if (text.startsWith('>', afterOpen)) return afterOpen + 1;
  if (text.startsWith('->', afterOpen)) return afterOpen + 2;
  const closeIdx = text.indexOf('-->', afterOpen);
  return closeIdx === -1 ? -1 : closeIdx + 3;
}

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

function isEscapedByOddBackslashes(text: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count++;
  return count % 2 === 1;
}

// 僅剝除閉合的行內 HTML 註解；未閉合的 `<!--` 保留為字面文字以免吞掉後續段落（fail closed）。
// 在 `-->` 之後的同行尾端也不開啟跨行 inline code span，避免吞掉下一行的 issue 參照。
function stripClosedInlineHtmlComments(line: string): string {
  let out = '';
  let p = 0;
  while (p < line.length) {
    if (line.startsWith('<!--', p)) {
      const closeEnd = findHtmlCommentCloseEnd(line, p + 4);
      if (closeEnd !== -1) {
        out += ' ';
        p = closeEnd;
        continue;
      }
      out += '<!--';
      p += 4;
      continue;
    }
    out += line[p]!;
    p++;
  }
  return out;
}

// 僅剝除圍欄程式碼區塊（CommonMark 反引號／波浪號規則）、inline code span 與 HTML 註解；
// 不剝除引用（blockquote），避免漏掉被引述的實際關聯 issue（fail closed）。
function stripCodeAndHtmlComments(body: string): string {
  const workLines = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const active: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let inHtmlComment = false;

  const isBlockBoundary = (line: string) =>
    IS_BLANK_LINE(line) || isOpeningFence(line) !== null || /^ {0,3}<!--/.test(line);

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
    if (inHtmlComment) {
      const closeIdx = rawLine.indexOf('-->');
      if (closeIdx === -1) {
        active.push('');
        idx++;
        continue;
      }
      inHtmlComment = false;
      // HTML 註解結束後的同行尾端不開啟圍欄或跨行 inline code span，僅剝除同行的完整閉合註解（fail closed）。
      active.push(stripClosedInlineHtmlComments(rawLine.slice(closeIdx + 3)));
      idx++;
      continue;
    }
    const line = workLines[idx]!;
    if (IS_BLANK_LINE(line)) {
      active.push('');
      idx++;
      continue;
    }
    const openFence = isOpeningFence(line);
    if (openFence) {
      fenceChar = openFence.ch;
      fenceLen = openFence.len;
      active.push('');
      idx++;
      continue;
    }
    if (/^ {0,3}<!--/.test(line)) {
      const afterOpen = line.indexOf('<!--') + 4;
      const closeEnd = findHtmlCommentCloseEnd(line, afterOpen);
      if (closeEnd !== -1) {
        active.push(stripClosedInlineHtmlComments(line.slice(closeEnd)));
        idx++;
        continue;
      }
      inHtmlComment = true;
      active.push('');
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
        // 依 CommonMark §2.4/§6.1：奇數個前導反斜線會跳脫開頭反引號，逐字推進以防吞掉後續段落；
        // 已開啟的 code span 內閉合反引號不受反斜線跳脫影響。
        if (isEscapedByOddBackslashes(para, p)) {
          out += '`';
          p++;
          continue;
        }
        let runEnd = p;
        while (runEnd < para.length && para[runEnd] === '`') runEnd++;
        const tickLen = runEnd - p;
        const closeStart = findClosingBackticks(p, tickLen);
        if (closeStart === -1) {
          out += para.slice(p, runEnd);
          p = runEnd;
          continue;
        }
        // 以單一空白與原換行佔位，防止程式碼區段前後的文字黏合形成假關鍵字。
        const spanContent = para.slice(runEnd, closeStart);
        out += ' ' + '\n'.repeat((spanContent.match(/\n/g) ?? []).length);
        p = closeStart + tickLen;
        continue;
      }
      if (para.startsWith('<!--', p)) {
        const closeEnd = findHtmlCommentCloseEnd(para, p + 4);
        if (closeEnd !== -1) {
          const commentSlice = para.slice(p, closeEnd);
          out += ' ' + '\n'.repeat((commentSlice.match(/\n/g) ?? []).length);
          p = closeEnd;
          continue;
        }
        // 行內未閉合的 `<!--` 依 CommonMark §4.6 不構成 HTML 區塊，保留為字面文字以免跨空白行吞掉後續段落。
        out += '<!--';
        p += 4;
        continue;
      }
      out += para[p]!;
      p++;
    }
    active.push(...out.split('\n'));
    idx = end;
  }
  return active.join('\n');
}

const ISSUE_KEYWORD_RE = /(?<![\w/])(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|refs?|references|relates[ \t]+to)(?:(?::(?:\*\*|__)?|(?:\*\*|__):?)[ \t]+|[ \t]+)/gi;
const ISSUE_MD_LINK_RE = /\[[^\]\n]+\]\((https:\/\/github\.com\/([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?)\/issues\/([1-9]\d*)(?![0-9A-Za-z_])(?:[#?][^\s)]*)?)\)/iy;
const ISSUE_URL_REF_RE = /https:\/\/github\.com\/([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?)\/issues\/([1-9]\d*)(?![0-9A-Za-z_])(?:[#?][^\s,)]*)?/iy;
const ISSUE_REPO_REF_RE = /([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?)#([1-9]\d*)(?![0-9A-Za-z_])/y;
const ISSUE_BARE_REF_RE = /#([1-9]\d*)(?![0-9A-Za-z_])/y;
const ISSUE_LIST_SEP_RE = /[ \t]*(?:,(?:[ \t]+(?:and|&))?|[ \t]+(?:and|&))[ \t]+/iy;

function tryAddIssueNumber(target: Set<number>, rawDigits: string): void {
  const n = Number(rawDigits);
  if (Number.isSafeInteger(n) && n >= 1) target.add(n);
}

// 解析 PR 內文中明確指向同 repo 的關聯 issue 編號（排除程式碼圍欄、inline code 與 HTML 註解內的範例）。
export function extractLinkedIssueNumbers(prBody: string, repo: string): number[] {
  if (typeof prBody !== 'string') throw new InputError('prBody');
  const expectedRepoLower = repository(repo).toLowerCase();
  const active = stripCodeAndHtmlComments(prBody);
  const found = new Set<number>();

  ISSUE_KEYWORD_RE.lastIndex = 0;
  let kw: RegExpExecArray | null;
  while ((kw = ISSUE_KEYWORD_RE.exec(active)) !== null) {
    let cursor = kw.index + kw[0].length;
    let lastValidEnd = cursor;
    let matchedAny = false;
    while (cursor < active.length) {
      ISSUE_MD_LINK_RE.lastIndex = cursor;
      const mdLinkMatch = ISSUE_MD_LINK_RE.exec(active);
      if (mdLinkMatch) {
        if (mdLinkMatch[2]!.toLowerCase() === expectedRepoLower) {
          tryAddIssueNumber(found, mdLinkMatch[3]!);
        }
        cursor = ISSUE_MD_LINK_RE.lastIndex;
        lastValidEnd = cursor;
        matchedAny = true;
      } else {
        ISSUE_URL_REF_RE.lastIndex = cursor;
        const urlMatch = ISSUE_URL_REF_RE.exec(active);
        if (urlMatch) {
          if (urlMatch[1]!.toLowerCase() === expectedRepoLower) {
            tryAddIssueNumber(found, urlMatch[2]!);
          }
          cursor = ISSUE_URL_REF_RE.lastIndex;
          lastValidEnd = cursor;
          matchedAny = true;
        } else {
          ISSUE_REPO_REF_RE.lastIndex = cursor;
          const repoMatch = ISSUE_REPO_REF_RE.exec(active);
          if (repoMatch) {
            if (repoMatch[1]!.toLowerCase() === expectedRepoLower) {
              tryAddIssueNumber(found, repoMatch[2]!);
            }
            cursor = ISSUE_REPO_REF_RE.lastIndex;
            lastValidEnd = cursor;
            matchedAny = true;
          } else {
            ISSUE_BARE_REF_RE.lastIndex = cursor;
            const bareMatch = ISSUE_BARE_REF_RE.exec(active);
            if (!bareMatch) break;
            tryAddIssueNumber(found, bareMatch[1]!);
            cursor = ISSUE_BARE_REF_RE.lastIndex;
            lastValidEnd = cursor;
            matchedAny = true;
          }
        }
      }
      ISSUE_LIST_SEP_RE.lastIndex = cursor;
      const sepMatch = ISSUE_LIST_SEP_RE.exec(active);
      if (!sepMatch) break;
      cursor = ISSUE_LIST_SEP_RE.lastIndex;
    }
    if (matchedAny) ISSUE_KEYWORD_RE.lastIndex = lastValidEnd;
  }
  return [...found].sort((a, b) => a - b);
}

export type ExternalCommentBlocker = {
  id: string;
  source: ExternalCommentSource;
  reason: 'external_human' | 'ambiguous_author';
  login: string | null;
  authorType: ExternalCommentAuthorType;
  at: string;
  url: string;
  issueNumber?: number;
};

function isValidExternalSource(value: unknown): value is ExternalCommentSource {
  switch (value) {
    case 'pr_comment':
    case 'pr_review':
    case 'pr_inline_comment':
    case 'linked_issue_comment':
      return true;
    default:
      return false;
  }
}

function isValidExternalAuthorType(value: unknown): value is ExternalCommentAuthorType {
  switch (value) {
    case 'User':
    case 'Bot':
    case 'Organization':
    case 'Mannequin':
    case 'Unknown':
      return true;
    default:
      return false;
  }
}

function toNormalizedAsciiLoginSet(values: unknown): Set<string> | null {
  const copy = readDenseStringSnapshot(values);
  if (copy === null) return null;
  const set = new Set<string>();
  for (const login of copy) {
    if (!ASCII_LOGIN_RE.test(login)) return null;
    set.add(login.toLowerCase());
  }
  return set;
}

function isDenseSafePositiveIntArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) return false;
    const item = value[i];
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) return false;
  }
  return true;
}

// 外部留言門閂預設 fail closed：僅明確列入 allowlistedBots 且 authorType === 'Bot'，
// 或明確列入 trustedLogins 且 authorType === 'User'（非 [bot] 後綴），或明確在 acknowledgedIds 內的留言可跳過。
export function inspectExternalComments(
  evidence: ExternalCommentsEvidence | undefined,
  policy: ExternalCommentsPolicy,
): {
  reasons: Array<{ code: 'externalHumanComment' | 'externalCommentsIncomplete'; detail?: string }>;
  blockers: ExternalCommentBlocker[];
} {
  if (!isPlainObject(policy)) {
    return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
  }
  // 每個欄位僅讀取一次，防範直接呼叫端傳入 getter 造成 TOCTOU 繞過。
  const enabled = policy.enabled;
  if (enabled === false) {
    return { reasons: [], blockers: [] };
  }
  if (enabled !== true) {
    return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
  }
  const trustedSet = toNormalizedAsciiLoginSet(policy.trustedLogins);
  const botSet = toNormalizedAsciiLoginSet(policy.allowlistedBots);
  if (trustedSet === null || botSet === null) {
    return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
  }
  const acknowledgedSet = new Set<string>();
  const rawAcknowledgedIds = policy.acknowledgedIds;
  if (rawAcknowledgedIds !== undefined) {
    const ackCopy = readDenseStringSnapshot(rawAcknowledgedIds);
    if (ackCopy === null) {
      return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
    }
    for (const id of ackCopy) {
      if (!id.trim().length || hasInvisibleChars(id) || CONTROL_CHAR_RE.test(id)) {
        return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
      }
      acknowledgedSet.add(id);
    }
  }
  if (!isPlainObject(evidence) || evidence.complete !== true) {
    return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
  }
  const rawLinkedIssueNumbers = evidence.linkedIssueNumbers;
  if (!isDenseSafePositiveIntArray(rawLinkedIssueNumbers)) {
    return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
  }
  const rawComments = evidence.comments;
  if (!Array.isArray(rawComments)) {
    return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
  }
  const commentsSnapshot: unknown[] = [];
  for (let i = 0; i < rawComments.length; i++) {
    if (!Object.hasOwn(rawComments, i)) {
      return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
    }
    commentsSnapshot.push(rawComments[i]);
  }

  const seenIds = new Set<string>();
  const entries: Array<{ blocker: ExternalCommentBlocker; instant: number }> = [];
  for (const c of commentsSnapshot) {
    if (!isPlainObject(c)) {
      return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
    }
    const id = c.id;
    const source = c.source;
    const login = c.login;
    const authorType = c.authorType;
    const at = c.at;
    const rawUrl = c.url;
    const issueNumber = c.issueNumber;
    if (
      typeof id !== 'string' || !id.trim().length || hasInvisibleChars(id) || CONTROL_CHAR_RE.test(id) || seenIds.has(id)
      || !isValidExternalSource(source)
      || (login !== null && (typeof login !== 'string' || !login.trim().length || hasInvisibleChars(login) || CONTROL_CHAR_RE.test(login)))
      || !isValidExternalAuthorType(authorType)
      || typeof at !== 'string'
      || (source === 'linked_issue_comment'
        ? (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber < 1)
        : issueNumber !== undefined)
    ) {
      return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
    }
    let url: string;
    try {
      url = githubHttpsUrl(rawUrl, 'externalComment.url');
    } catch {
      return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
    }
    seenIds.add(id);
    const instant = parseIsoInstant(at, { allowSubMsNonZero: true });
    if (instant === null) {
      return { reasons: [{ code: 'externalCommentsIncomplete' }], blockers: [] };
    }
    if (acknowledgedSet.has(id)) continue;

    const isAsciiLogin = login !== null && ASCII_LOGIN_RE.test(login);
    const loginLower = isAsciiLogin ? login.toLowerCase() : null;
    const looksLikeBot = login !== null && login.toLowerCase().endsWith('[bot]');
    if (loginLower !== null && botSet.has(loginLower) && authorType === 'Bot') continue;
    // 即便誤將 `[bot]` 帳號列入 trustedLogins，也不得以 User 身分免檢放行。
    if (loginLower !== null && !looksLikeBot && trustedSet.has(loginLower) && authorType === 'User') continue;

    // 帳號缺失、非 ASCII、未知/組織/Mannequin 型別、偽裝 [bot] 名稱、未核准 Bot 或 trustedLogin 但非 User 皆視為身分存疑。
    const isAmbiguous =
      login === null
      || !isAsciiLogin
      || authorType === 'Unknown'
      || authorType === 'Mannequin'
      || authorType === 'Organization'
      || authorType === 'Bot'
      || looksLikeBot
      || (loginLower !== null && trustedSet.has(loginLower));

    const blocker: ExternalCommentBlocker = {
      id,
      source,
      reason: isAmbiguous ? 'ambiguous_author' : 'external_human',
      login,
      authorType,
      at,
      url,
    };
    if (issueNumber !== undefined) blocker.issueNumber = issueNumber;
    entries.push({ blocker, instant });
  }

  entries.sort((a, b) => a.instant - b.instant || (a.blocker.id < b.blocker.id ? -1 : a.blocker.id > b.blocker.id ? 1 : 0));
  const blockers = entries.map((e) => e.blocker);
  const reasons = blockers.map((b) => ({
    code: 'externalHumanComment' as const,
    detail: `${b.source}${b.issueNumber !== undefined ? `#${b.issueNumber}` : ''} @${b.login ?? 'unknown'} (${b.at}) ${b.url}`,
  }));
  return { reasons, blockers };
}
