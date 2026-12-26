/*
檔案用途：依審查版本、討論與 CI 決定是否放行；所在層：不做 I/O 的核心。
主要關聯：model.ts、policy.ts、tests/unit/gate.test.ts；來源脈絡見 NOTICE.md。
*/
import { hasInvisibleChars, isPlainObject, parseIsoInstant, parseStrictJson } from './model.ts';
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

// 依 CommonMark 規則在同一個段落內（可跨單一換行、不跨空白行段落邊界）配對等長反引號區段，
// 僅移除包住 Reviewed commit 標籤的行內程式碼範例，並保留對應換行數與標籤後的單獨 SHA 反引號。
function stripMarkerInlineCodeSpansInParagraph(paragraph: string): string {
  let out = '';
  let i = 0;
  while (i < paragraph.length) {
    if (paragraph[i] !== '`') {
      out += paragraph[i]!;
      i++;
      continue;
    }
    let runEnd = i;
    while (runEnd < paragraph.length && paragraph[runEnd] === '`') runEnd++;
    const tickLen = runEnd - i;
    let search = runEnd;
    let closeStart = -1;
    while (search < paragraph.length) {
      if (paragraph[search] !== '`') { search++; continue; }
      let closeEnd = search;
      while (closeEnd < paragraph.length && paragraph[closeEnd] === '`') closeEnd++;
      if (closeEnd - search === tickLen) { closeStart = search; break; }
      search = closeEnd;
    }
    if (closeStart === -1) {
      out += paragraph.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    const spanContent = paragraph.slice(runEnd, closeStart);
    if (/\*\*Reviewed commit:\*\*/i.test(spanContent)) {
      // 以置換字元保留非空白佔位與原換行數，防止剝除後把前後殘留文字與獨立 SHA 反引號拼接成假標記。
      out += '\ufffd' + '\n'.repeat((spanContent.match(/\n/g) ?? []).length);
    } else {
      out += paragraph.slice(i, closeStart + tickLen);
    }
    i = closeStart + tickLen;
  }
  return out;
}

const IS_BLANK_LINE = (line: string) => /^[ \t]*$/.test(line);

// 去除 fenced code blocks（含未閉合 ~~~/```）與 HTML 註解（含未閉合），避免引用或註解裡的假標記騙過解析器。
function activeMarkdownLines(body: string, options: { stripQuotesAndIndent?: boolean; stripInlineCode?: boolean } = {}): string[] {
  const withoutComments = body.replace(/<!--[\s\S]*?(?:-->|$)/g, (match) => '\n'.repeat((match.match(/\n/g) ?? []).length));
  const lines = withoutComments.split('\n');
  const active: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  for (const rawLine of lines) {
    const trimmedStart = rawLine.trimStart();
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2]!;
      const ch = marker[0] as '`' | '~';
      if (fenceChar === null) {
        // 依 CommonMark § 4.5：反引號圍欄的 info string 不可含反引號（否則屬於同行的多反引號 inline code span）。
        if (ch === '~' || !rest.includes('`')) {
          fenceChar = ch;
          fenceLen = marker.length;
          active.push('');
          continue;
        }
      } else if (ch === fenceChar && marker.length >= fenceLen && /^[ \t]*$/.test(rest)) {
        fenceChar = null;
        fenceLen = 0;
        active.push('');
        continue;
      }
    }
    if (fenceChar !== null) {
      active.push('');
      continue;
    }
    if (options.stripQuotesAndIndent) {
      if (/^(?: {4}|\t)/.test(rawLine) || trimmedStart.startsWith('>')) {
        active.push('');
        continue;
      }
    }
    active.push(rawLine);
  }
  if (!options.stripInlineCode) return active;
  // 依 CommonMark 空白行定義（/^[ \t]*$/）將連續非空白行組成段落並寫回原槽位：
  // 既避免首行被剝成空字串（頂端 HTML 註解、引用、縮排、圍欄或開頭換行）時漏掉首段剝除，也防止前段未閉合反引號吞掉後段合法標記或以 NBSP 偽造分段。
  let start = 0;
  while (start < active.length) {
    if (IS_BLANK_LINE(active[start]!)) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < active.length && !IS_BLANK_LINE(active[end]!)) end++;
    const strippedLines = stripMarkerInlineCodeSpansInParagraph(active.slice(start, end).join('\n')).split('\n');
    for (let j = 0; j < strippedLines.length; j++) {
      active[start + j] = strippedLines[j]!;
    }
    start = end;
  }
  return active;
}

const REVIEWED_COMMIT_RE = /\*\*Reviewed commit:\*\*[ \t]*(?:\n[ \t]*)?`([0-9a-f]{7,40})`/gi;
// 避免單獨 \bno\b 誤殺 "No issues found. **Reviewed commit:** ..."，僅攔截明確否定審查完成之語句。
const NEGATION_BEFORE_MARKER_RE = /\b(?:not|never|did\s+not|didn't|without|no\s+(?:review(?:ed)?|valid|completed?)|failed|skip(?:ped)?|incomplete|pending|unreviewed)\b/i;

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
  if (NEGATION_BEFORE_MARKER_RE.test(matches[0]!.prefix)) return null;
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

const ASCII_LOGIN_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*(?:\[[bB][oO][tT]\])?$/;
function reviewTimeInstant(value: string): number {
  const parsed = parseIsoInstant(value, { allowSubMsNonZero: true });
  return parsed === null ? Number.NaN : parsed;
}
function tiePriority(state: string, isInvalidCodex: boolean): number {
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
  const latest = new Map<string, { review: Review; instant: number; priority: number }>();
  for (const r of snapshot.reviews) {
    // 非 ASCII 帳號（如 Kelvin 符號）不可折疊成 ASCII 政策帳號。
    if (!ASCII_LOGIN_RE.test(r.login)) continue;
    const login = r.login.toLowerCase();
    if (!trusted.has(login) || authorNorm === null || login === authorNorm) continue;
    const instant = reviewTimeInstant(r.at);
    if (!Number.isFinite(instant)) continue;
    const isCodexSum = policy.review.kind === 'codex' && isCodexSummary(r.body);
    const isInvalidCodex = isCodexSum && !completedCodexSummary(r.body);
    // 一般 COMMENTED 不撤銷人工 approval；但在 codex 模式下，未完成／異常的 Codex v1 摘要必須覆寫舊的乾淨摘要。
    if (r.state === 'COMMENTED' && (policy.review.kind !== 'codex' || (!isInvalidCodex && !codexReviewedCommit(r.body)))) continue;
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(r.state)) continue;
    const priority = tiePriority(r.state, isInvalidCodex);
    const prev = latest.get(login);
    if (!prev || instant > prev.instant || (instant === prev.instant && priority >= prev.priority)) {
      latest.set(login, { review: r, instant, priority });
    }
  }
  return [...latest.entries()].filter(([, entry]) => {
    const r = entry.review;
    if (r.commit !== snapshot.head) return false;
    if (baseChangeInstant !== null && (!Number.isFinite(baseChangeInstant) || entry.instant <= baseChangeInstant)) return false;
    if (policy.review.kind === 'approval') return r.state === 'APPROVED';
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
    const priority = tiePriority(r.state, false);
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
