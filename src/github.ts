/*
檔案用途：透過既有 gh 登入取得完整 GitHub 證據；所在層：外部 API adapter。
主要關聯：model.ts、gate.ts、delivery.ts；固定 github.com 並以 argv 呼叫，避免 shell 注入。
*/
import { spawnSync } from 'node:child_process';
import {
  array,
  ASCII_LOGIN_RE,
  boolean,
  githubHttpsUrl,
  hasInvisibleChars,
  InputError,
  integer,
  isPlainObject,
  nonBlankString,
  object,
  parseIsoInstant,
  parseSnapshot,
  repository,
  sha,
  UNKNOWN_COMMIT_SHA,
  type ExternalComment,
  type ExternalCommentAuthorType,
  type ExternalCommentsEvidence,
  type Snapshot,
} from './model.ts';
import { completedCodexSummary, isBotFailureForKind, isCodexSummary, isInlineCountReviewKind, reviewedCommit, sameRevision } from './gate.ts';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from './history.ts';
import { parsePolicy, type ExternalCommentsPolicy, type Policy } from './policy.ts';
import { extractLinkedIssueNumbers } from './readiness.ts';
import { parseReviewIssueComments, type ReviewIssueComment } from './review-loop.ts';

export type Runner = (args: string[]) => unknown;
export class OperationError extends Error {
  // 改用顯式欄位宣告而非 parameter property，確保 Node.js >= 22.6 strip-types 模式不需額外轉譯即可載入。
  public code: 'github' | 'changed' | 'publicationUnknown' | 'blocked' | 'expectedHead';
  public readonly invalidLine: boolean;
  constructor(
    code: 'github' | 'changed' | 'publicationUnknown' | 'blocked' | 'expectedHead',
    options: { invalidLine?: boolean } = {},
  ) {
    super(code);
    this.name = 'OperationError';
    this.code = code;
    this.invalidLine = options.invalidLine === true;
  }
}

const INVALID_LINE_FIELDS = new Set(['line', 'side', 'start_line', 'start_side', 'position']);
const REST_CHECK_PENDING_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED', 'PENDING']);

function asciiStateUpper(value: unknown): string {
  // 先驗證純 ASCII 再轉大寫，防止 U+017F (長 s) 經 toUpperCase() 折疊成 ASCII 'SUCCESS'。
  if (typeof value !== 'string' || !/^[A-Za-z_]+$/.test(value)) throw new OperationError('github');
  return value.toUpperCase();
}

// 僅在 GitHub REST 明確因 HTTP 422 行號／diff hunk 驗證失敗拒收時，才允許退回檔案層級 thread；
// HTTP 422 狀態必須由 output（runGh 的 stderr）確立，結構化 errors[].field JSON 則可來自 gh api 寫入的 stdout responseBody。
export function isInvalidLineRejection(output: string, responseBody = ''): boolean {
  if (typeof output !== 'string' || !output.length) return false;
  // 若標頭行已指出非 422 狀態碼（如 HTTP 500/502），即使回應本文夾帶 "422" 也不可誤判為 422。
  const headerStatuses = [...output.matchAll(/(?:^|\n)\s*(?:gh:\s*.*?\(HTTP (\d{3})\)|HTTP\/[0-9.]+\s+(\d{3})\b)/gm)]
    .map((m) => m[1] ?? m[2]);
  if (headerStatuses.some((code) => code !== '422')) return false;
  const hasHttp422 =
    headerStatuses.includes('422') ||
    /"status"\s*:\s*"?422"?(?=[,}\s]|$)/.test(output);
  if (!hasHttp422) return false;
  const combined = typeof responseBody === 'string' && responseBody.length ? `${output}\n${responseBody}` : output;
  // 若回應含結構化 errors 陣列或 field 欄位，只認明確指向 line/side/position 的欄位錯誤，避免 body/commit_id 的文字提到 diff_hunk 被誤判。
  if (/"errors"\s*:/.test(combined) || /"field"\s*:/.test(combined)) {
    const jsonCandidates = [
      ...(typeof responseBody === 'string' && responseBody.trim() ? [responseBody.trim()] : []),
      ...(combined.match(/\{[\s\S]*\}/) ?? []),
    ];
    for (const candidate of jsonCandidates) {
      try {
        const parsed = JSON.parse(candidate) as { errors?: unknown };
        if (Array.isArray(parsed.errors)) {
          return parsed.errors.some((entry) =>
            entry !== null && typeof entry === 'object'
            && typeof (entry as { field?: unknown }).field === 'string'
            && INVALID_LINE_FIELDS.has((entry as { field: string }).field),
          );
        }
      } catch {
        // 非完整 JSON 時繼續嘗試下一個候選或退回嚴格 field 鍵比對，不掃描自由文字 message。
      }
    }
    return /"field"\s*:\s*"(?:line|side|start_line|start_side|position)"/.test(combined);
  }
  return /\b(?:diff_hunk|diff hunk|pull_request_review_comment\.(?:line|side|start_line|start_side|position))\b/i.test(combined);
}

export function runGh(args: string[]): unknown {
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', ...args], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' },
  });
  // HTTP 422 狀態僅信賴 stderr，避免非 422 錯誤的 stdout 偽造狀態碼；確認為 422 後一併解析 gh api 印在 stdout 的結構化欄位 JSON。
  if (result.error) throw new OperationError('github');
  if (result.status !== 0) {
    throw new OperationError('github', { invalidLine: isInvalidLineRejection(result.stderr ?? '', result.stdout ?? '') });
  }
  try { return JSON.parse(result.stdout); } catch { throw new OperationError('github'); }
}
const PR_FIELDS = 'number author { login } state isDraft isCrossRepository headRefOid headRefName baseRefOid baseRefName mergeable mergeStateStatus mergeCommit { oid }';
const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ nameWithOwner pullRequest(number:$number){ ${PR_FIELDS} } } }`;
function matchesRepoAscii(actual: unknown, expected: string): boolean {
  // 防止 Kelvin 符號等 Unicode 折疊造成 nameWithOwner 誤配。
  return typeof actual === 'string'
    && /^[a-zA-Z0-9._/-]+$/.test(actual)
    && actual.toLowerCase() === expected.toLowerCase();
}
function gql(run: Runner, query: string, variables: Record<string, string | number>): Record<string, unknown> {
  const args = ['graphql', '-f', `query=${query}`];
  for (const [key, value] of Object.entries(variables)) args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`);
  const response = object(run(args), 'graphql');
  // GraphQL 規範無錯誤時省略 errors 欄位；即使值為 null/false/0/"" 也代表回應異常。
  if (Object.hasOwn(response, 'errors') && response.errors !== undefined) throw new OperationError('github');
  return object(response.data, 'graphql.data');
}
function variables(repo: string, number: number): { owner: string; name: string; number: number } {
  const [owner, name] = repository(repo).split('/');
  if (!Number.isSafeInteger(number) || number < 1) throw new InputError('number');
  return { owner: owner!, name: name!, number };
}
export function readRevision(run: Runner, repo: string, number: number): Record<string, unknown> {
  const data = gql(run, PR_QUERY, variables(repo, number));
  const result = object(data.repository, 'repository');
  if (!matchesRepoAscii(result.nameWithOwner, repo)) throw new OperationError('github');
  const pr = object(result.pullRequest, 'pullRequest');
  sha(pr.headRefOid, 'headRefOid'); sha(pr.baseRefOid, 'baseRefOid');
  if (pr.number !== number) throw new OperationError('github');
  return pr;
}
function restPages(run: Runner, endpoint: string, key?: string): Record<string, unknown>[] {
  const pages = array(run([endpoint, '--paginate', '--slurp']), 'pages');
  // --paginate --slurp 至少應回傳一頁（如 [[]]）；空陣列代表回應缺失。
  if (!pages.length) throw new OperationError('github');
  const items: Record<string, unknown>[] = [];
  let expectedTotal: number | null = null;
  for (const page of pages) {
    if (key) {
      const pageObj = object(page, 'page');
      if (Object.hasOwn(pageObj, 'total_count') && pageObj.total_count !== undefined) {
        if (typeof pageObj.total_count !== 'number' || !Number.isSafeInteger(pageObj.total_count) || pageObj.total_count < 0) {
          throw new OperationError('github');
        }
        expectedTotal = expectedTotal === null ? pageObj.total_count : Math.max(expectedTotal, pageObj.total_count);
      }
      items.push(...array(pageObj[key], 'page').map((item) => object(item, 'item')));
    } else {
      items.push(...array(page, 'page').map((item) => object(item, 'item')));
    }
  }
  if (expectedTotal !== null && items.length < expectedTotal) throw new OperationError('github');
  return items;
}
// 每次只查一條 connection，完整分頁；缺游標、空白游標、重複游標、跨 repo/PR 或重複節點 ID 都停止。
function connection(run: Runner, repo: string, number: number, name: string, selection: string): Record<string, unknown>[] {
  const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){ repository(owner:$owner,name:$name){ nameWithOwner pullRequest(number:$number){ number ${name}(first:100,after:$cursor){ nodes{ ${selection} } pageInfo{hasNextPage endCursor} } } } }`;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  const nodes: Record<string, unknown>[] = [];
  for (let page = 0; page < 100; page++) {
    const vars: Record<string, string | number> = variables(repo, number);
    if (cursor) vars.cursor = cursor;
    const data = gql(run, query, vars);
    const repoObj = object(data.repository, 'repository');
    if (repoObj.nameWithOwner !== undefined && !matchesRepoAscii(repoObj.nameWithOwner, repo)) throw new OperationError('github');
    const pr = object(repoObj.pullRequest, 'pullRequest');
    if (pr.number !== undefined && pr.number !== number) throw new OperationError('github');
    const result = object(pr[name], name);
    for (const rawNode of array(result.nodes, 'nodes')) {
      const node = object(rawNode, 'node');
      if (typeof node.id === 'string') {
        if (seenIds.has(node.id)) throw new OperationError('github');
        seenIds.add(node.id);
      }
      nodes.push(node);
    }
    const info = object(result.pageInfo, 'pageInfo');
    if (info.hasNextPage === false) return nodes;
    if (info.hasNextPage !== true || typeof info.endCursor !== 'string' || !info.endCursor.trim() || seenCursors.has(info.endCursor)) {
      throw new OperationError('github');
    }
    cursor = info.endCursor; seenCursors.add(cursor);
  }
  throw new OperationError('github');
}
function dedupClassicStatuses(
  statuses: Record<string, unknown>[],
  asOfInstant?: number,
): Array<{ name: string; state: string; appId: null }> {
  const byContext = new Map<string, { state: string; instant: number | null; id: number | null; conflicted: boolean }>();
  for (const status of statuses) {
    if (typeof status.context !== 'string' || !status.context.trim() || typeof status.state !== 'string') {
      throw new OperationError('github');
    }
    const context = status.context;
    const rawState = asciiStateUpper(status.state);
    const id = status.id === undefined || status.id === null ? null : integer(status.id, 'status.id');
    const hasCreated = status.created_at !== undefined && status.created_at !== null;
    const instant = hasCreated
      ? (typeof status.created_at === 'string' ? parseIsoInstant(status.created_at, { allowSubMsNonZero: true }) : null)
      : null;
    if (hasCreated && instant === null) throw new OperationError('github');
    // 歷史審計模式下忽略合併後才建立的傳統 status，缺時間戳則 fail closed 記為 UNKNOWN。
    if (asOfInstant !== undefined) {
      if (instant !== null && instant > asOfInstant) continue;
    }
    const state = asOfInstant !== undefined && instant === null ? 'UNKNOWN' : rawState;
    const prev = byContext.get(context);
    if (!prev) {
      byContext.set(context, { state, instant, id, conflicted: false });
      continue;
    }
    // GitHub commits/statuses 明確保證由新到舊排序（第一筆最新）；同秒 pending -> success 轉換具有相同秒級 created_at，
    // 除非亂序輸入帶有更大的 status.id，否則同秒時應保留第一筆最新紀錄，不可誤判為衝突 FAILURE。
    if (prev.instant === null && instant === null) continue;
    if (prev.instant === null || instant === null) {
      byContext.set(context, { state: 'FAILURE', instant: prev.instant ?? instant, id: prev.id ?? id, conflicted: true });
      continue;
    }
    if (instant > prev.instant) {
      byContext.set(context, { state, instant, id, conflicted: false });
    } else if (instant === prev.instant) {
      if ((id === null) !== (prev.id === null) && state !== prev.state) {
        byContext.set(context, { state: 'FAILURE', instant, id: prev.id ?? id, conflicted: true });
      } else if (id !== null && prev.id !== null) {
        if (id > prev.id) {
          byContext.set(context, { state, instant, id, conflicted: false });
        } else if (id === prev.id && state !== prev.state) {
          byContext.set(context, { state: 'FAILURE', instant, id, conflicted: true });
        }
      }
    }
  }
  return [...byContext.entries()].map(([name, info]) => ({
    name, state: info.conflicted ? 'FAILURE' : info.state, appId: null,
  }));
}
function truncateCodePoints(value: string, maxUtf16Len: number): string {
  // 依 Unicode code point 截斷，避免將 emoji surrogate pair 切半成孤立代理項。
  let result = '';
  for (const ch of value) {
    if (result.length + ch.length > maxUtf16Len) break;
    result += ch;
  }
  return result;
}
function parseOptionalGitHubInstant(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new OperationError('github');
  const parsed = parseIsoInstant(raw, { allowSubMsNonZero: true });
  if (parsed === null) throw new OperationError('github');
  return parsed;
}

function collectHistoricalCheckRuns(
  checks: Record<string, unknown>[],
  asOfInstant: number,
): Array<{ name: string; state: string; appId: number }> {
  // 歷史審計改以 filter=all 收集，並按 (appId, check_suite.id, name) 保留合併時刻（asOfInstant）前最後一次啟動的執行紀錄，
  // 防止合併後補跑 CI 覆蓋合併當時的未完成或失敗狀態；不同 check_suite 各自保留，避免同 app 同名工作流互相遮蔽。
  const byCheckKey = new Map<string, {
    name: string;
    state: string;
    appId: number;
    startedInstant: number | null;
    id: number | null;
    conflicted: boolean;
  }>();
  for (const c of checks) {
    const name = nonBlankString(c.name, 'check.name');
    const appId = integer(object(c.app, 'check.app').id, 'check.app.id');
    const suiteRaw = c.check_suite;
    const suiteId = suiteRaw !== undefined && suiteRaw !== null
      ? String(integer(object(suiteRaw, 'check.check_suite').id, 'check.check_suite.id'))
      : 'no-suite';
    const statusUpper = asciiStateUpper(c.status);
    const startedInstant = parseOptionalGitHubInstant(c.started_at);
    const completedInstant = parseOptionalGitHubInstant(c.completed_at);
    if (startedInstant !== null && startedInstant > asOfInstant) continue;

    let state: string;
    if (startedInstant === null || (statusUpper === 'COMPLETED' && completedInstant === null)) {
      state = 'UNKNOWN';
    } else if (completedInstant === null || completedInstant > asOfInstant) {
      state = 'PENDING';
    } else if (statusUpper === 'COMPLETED') {
      state = asciiStateUpper(c.conclusion);
    } else if (REST_CHECK_PENDING_STATUSES.has(statusUpper)) {
      state = 'PENDING';
    } else {
      throw new OperationError('github');
    }

    const id = c.id === undefined || c.id === null ? null : integer(c.id, 'check.id');
    const key = `${appId}:${suiteId}:${name}`;
    const prev = byCheckKey.get(key);
    if (!prev) {
      byCheckKey.set(key, { name, state, appId, startedInstant, id, conflicted: false });
      continue;
    }
    // 同組只要任一筆缺 started_at 就無法排序；若同時間同 id（或 id 存在性不一致）且結果衝突也必須 fail closed 為 UNKNOWN。
    if (startedInstant === null || prev.startedInstant === null) {
      byCheckKey.set(key, { name, state: 'UNKNOWN', appId, startedInstant: null, id: prev.id ?? id, conflicted: true });
      continue;
    }
    if (startedInstant > prev.startedInstant) {
      byCheckKey.set(key, { name, state, appId, startedInstant, id, conflicted: false });
    } else if (startedInstant === prev.startedInstant) {
      if ((id === null) !== (prev.id === null) && state !== prev.state) {
        byCheckKey.set(key, { name, state: 'UNKNOWN', appId, startedInstant, id: prev.id ?? id, conflicted: true });
      } else if (id !== null && prev.id !== null) {
        if (id > prev.id) {
          byCheckKey.set(key, { name, state, appId, startedInstant, id, conflicted: false });
        } else if (id === prev.id && state !== prev.state) {
          byCheckKey.set(key, { name, state: 'UNKNOWN', appId, startedInstant, id, conflicted: true });
        }
      } else if (state !== prev.state) {
        byCheckKey.set(key, { name, state: 'UNKNOWN', appId, startedInstant, id: null, conflicted: true });
      }
    }
  }
  return [...byCheckKey.values()].map(({ name, state, appId, conflicted }) => ({
    name,
    state: conflicted ? 'UNKNOWN' : state,
    appId,
  }));
}

function trustedBotIssueCommentLogin(user: unknown, trustedLogins: readonly string[]): string | null {
  // 已刪除帳號在 GitHub REST 會回傳 user: null；不可能是受信任 bot，直接跳過以免中斷整張 PR 審查或歷史審計。
  if (user === null) return null;
  const login = object(user, 'comment.user').login;
  if (
    typeof login !== 'string'
    || !ASCII_LOGIN_RE.test(login)
    || !trustedLogins.includes(login.toLowerCase())
  ) return null;
  return login;
}

const PR_BODY_QUERY = 'query($owner:String!,$name:String!,$number:Int!){ repository(owner:$owner,name:$name){ nameWithOwner pullRequest(number:$number){ number body } } }';

function mapExternalAuthor(user: unknown): { login: string | null; authorType: ExternalCommentAuthorType } {
  if (user === null) return { login: null, authorType: 'Unknown' };
  if (!isPlainObject(user)) throw new OperationError('github');
  const rawLogin = user.login;
  if (typeof rawLogin !== 'string' || !rawLogin.trim().length || hasInvisibleChars(rawLogin)) {
    throw new OperationError('github');
  }
  let authorType: ExternalCommentAuthorType = 'Unknown';
  switch (user.type) {
    case 'User':
    case 'Bot':
    case 'Organization':
    case 'Mannequin':
      authorType = user.type;
      break;
    default:
      authorType = 'Unknown';
      break;
  }
  return { login: rawLogin, authorType };
}

function requireExternalId(raw: unknown): string {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return String(raw);
  if (typeof raw === 'string' && raw.trim().length > 0 && !hasInvisibleChars(raw)) return raw;
  throw new OperationError('github');
}

function requireExternalTimestamp(raw: unknown): string {
  const instant = typeof raw === 'string' ? parseIsoInstant(raw, { allowSubMsNonZero: true }) : null;
  if (instant === null) throw new OperationError('github');
  return new Date(instant).toISOString();
}

function requireExternalUrl(raw: unknown): string {
  try {
    return githubHttpsUrl(raw, 'externalComment.url');
  } catch {
    throw new OperationError('github');
  }
}

function readPrBody(run: Runner, repo: string, number: number): string {
  const data = gql(run, PR_BODY_QUERY, variables(repo, number));
  const repoObj = object(data.repository, 'repository');
  if (!matchesRepoAscii(repoObj.nameWithOwner, repo)) throw new OperationError('github');
  const pr = object(repoObj.pullRequest, 'pullRequest');
  if (pr.number !== number) throw new OperationError('github');
  if (pr.body === null) return '';
  if (typeof pr.body !== 'string') throw new OperationError('github');
  return pr.body;
}

function collectExternalCommentsEvidence(
  run: Runner,
  repo: string,
  number: number,
  externalPolicy: ExternalCommentsPolicy,
  rawIssueComments: Record<string, unknown>[],
  rawReviews: Record<string, unknown>[],
  rawInlineComments: Record<string, unknown>[],
): ExternalCommentsEvidence {
  const seenIds = new Set<string>();
  const comments: ExternalComment[] = [];
  const pushUnique = (comment: ExternalComment): void => {
    if (seenIds.has(comment.id)) throw new OperationError('github');
    seenIds.add(comment.id);
    comments.push(comment);
  };

  for (const c of rawIssueComments) {
    if (typeof c.body !== 'string') throw new OperationError('github');
    const author = mapExternalAuthor(c.user);
    pushUnique({
      id: `pr_comment:${requireExternalId(c.id)}`,
      source: 'pr_comment',
      login: author.login,
      authorType: author.authorType,
      at: requireExternalTimestamp(c.created_at),
      url: requireExternalUrl(c.html_url),
      body: c.body,
    });
  }

  for (const r of rawReviews) {
    if (r.body !== null && r.body !== undefined && typeof r.body !== 'string') {
      throw new OperationError('github');
    }
    const body = typeof r.body === 'string' ? r.body : '';
    // 僅跳過純 ASCII 空白的單純 APPROVED 或行內留言容器；保留 BOM（\ufeff）、\u2028、\u2029、NBSP 或 ZWSP 等隱形字元內文。
    if (/^[ \t\r\n\f\v]*$/.test(body)) continue;
    const author = mapExternalAuthor(r.user);
    pushUnique({
      id: `pr_review:${requireExternalId(r.id)}`,
      source: 'pr_review',
      login: author.login,
      authorType: author.authorType,
      at: requireExternalTimestamp(r.submitted_at),
      url: requireExternalUrl(r.html_url),
      body,
    });
  }

  for (const c of rawInlineComments) {
    if (typeof c.body !== 'string') throw new OperationError('github');
    const author = mapExternalAuthor(c.user);
    pushUnique({
      id: `pr_inline_comment:${requireExternalId(c.id)}`,
      source: 'pr_inline_comment',
      login: author.login,
      authorType: author.authorType,
      at: requireExternalTimestamp(c.created_at),
      url: requireExternalUrl(c.html_url),
      body: c.body,
    });
  }

  const linkedIssueNumbersSet = new Set<number>();
  if (externalPolicy.includeLinkedIssues) {
    const prBody = readPrBody(run, repo, number);
    const bodyIssues = extractLinkedIssueNumbers(prBody, repo);
    const closingNodes = connection(run, repo, number, 'closingIssuesReferences', 'id number repository { nameWithOwner }');

    const linkedTargets = new Map<string, { repo: string; number: number }>();
    const addTarget = (issueRepo: string, issueNum: number): void => {
      if (issueRepo.toLowerCase() === repo.toLowerCase() && issueNum === number) return;
      const key = `${issueRepo.toLowerCase()}#${issueNum}`;
      if (!linkedTargets.has(key)) linkedTargets.set(key, { repo: issueRepo, number: issueNum });
    };

    for (const num of bodyIssues) addTarget(repo, num);
    for (const node of closingNodes) {
      let issueRepo: string;
      let issueNum: number;
      try {
        issueRepo = repository(object(node.repository, 'closingIssue.repository').nameWithOwner);
        issueNum = integer(node.number, 'closingIssue.number');
      } catch {
        throw new OperationError('github');
      }
      addTarget(issueRepo, issueNum);
    }

    const sortedTargets = [...linkedTargets.values()].sort((a, b) => {
      const aRepo = a.repo.toLowerCase();
      const bRepo = b.repo.toLowerCase();
      return (aRepo < bRepo ? -1 : aRepo > bRepo ? 1 : 0) || a.number - b.number;
    });
    for (const target of sortedTargets) {
      linkedIssueNumbersSet.add(target.number);
      const issueComments = restPages(run, `repos/${target.repo}/issues/${target.number}/comments?per_page=100`);
      for (const c of issueComments) {
        if (typeof c.body !== 'string') throw new OperationError('github');
        const author = mapExternalAuthor(c.user);
        pushUnique({
          id: `linked_issue_comment:${target.repo.toLowerCase()}#${target.number}:${requireExternalId(c.id)}`,
          source: 'linked_issue_comment',
          login: author.login,
          authorType: author.authorType,
          at: requireExternalTimestamp(c.created_at),
          url: requireExternalUrl(c.html_url),
          body: c.body,
          issueNumber: target.number,
        });
      }
    }
  }

  return {
    complete: true,
    linkedIssueNumbers: [...linkedIssueNumbersSet].sort((a, b) => a - b),
    comments,
  };
}

function collectSnapshotInternal(
  run: Runner,
  repo: string,
  number: number,
  policy: Policy | null,
  options: { includeDependents: boolean; retainHistoricalCodexSummaries?: boolean; asOfInstant?: number },
): Snapshot {
  const first = readRevision(run, repo, number);
  const head = sha(first.headRefOid, 'headRefOid');
  if (head === UNKNOWN_COMMIT_SHA) throw new OperationError('github');
  const firstCrossRepo = boolean(first.isCrossRepository, 'isCrossRepository');
  const endpoint = `repos/${repository(repo)}`;
  const asOfInstant = options.asOfInstant;
  // 歷史審計（asOfInstant !== undefined）不抓取即時外部留言與關聯 issue，
  // 避免合併後留言/編輯污染歷史快照或讓 50 筆審計暴增 API 呼叫。單次讀取避免 getter TOCTOU。
  const rawExternalPolicy = policy === null ? undefined : policy.externalComments;
  const externalPolicy = rawExternalPolicy?.enabled === true && asOfInstant === undefined
    ? rawExternalPolicy
    : null;
  const rawReviews = restPages(run, `${endpoint}/pulls/${number}/reviews?per_page=100`)
    .filter((r) => {
      if (r.state === 'PENDING') return false;
      if (asOfInstant === undefined) return true;
      const submittedInstant = parseOptionalGitHubInstant(r.submitted_at);
      if (submittedInstant === null) throw new OperationError('github');
      return submittedInstant <= asOfInstant;
    });
  let commentCounts: Map<number, number> | null = null;
  const inlineBotMode = policy !== null && isInlineCountReviewKind(policy.review.kind);
  let rawInlineComments: Record<string, unknown>[] | null = null;
  if (inlineBotMode || externalPolicy !== null) {
    rawInlineComments = restPages(run, `${endpoint}/pulls/${number}/comments?per_page=100`);
  }
  if (inlineBotMode) {
    // 僅在行內意見型 AI 審查模式抓行內審查留言並依 pull_request_review_id 計數，確保必須 0 則行內意見才算通過。
    commentCounts = new Map<number, number>();
    for (const c of rawInlineComments!) {
      if (asOfInstant !== undefined) {
        const commentCreated = parseOptionalGitHubInstant(c.created_at);
        if (commentCreated === null) throw new OperationError('github');
        if (commentCreated > asOfInstant) continue;
      }
      const reviewId = c.pull_request_review_id;
      if (typeof reviewId === 'number' && Number.isSafeInteger(reviewId) && reviewId >= 1) {
        commentCounts.set(reviewId, (commentCounts.get(reviewId) ?? 0) + 1);
      } else {
        const commentUser = isPlainObject(c.user) ? c.user.login : undefined;
        if (typeof commentUser !== 'string' || !ASCII_LOGIN_RE.test(commentUser)) {
          throw new OperationError('github');
        }
        if (policy.review.logins.includes(commentUser.toLowerCase())) {
          throw new OperationError('github');
        }
      }
    }
  }
  const reviews = rawReviews.map((r, idx) => {
    let login: unknown;
    if (r.user === null) {
      // GitHub REST 在帳號刪除後會回傳 user: null；每筆須以 review id（無 id 則退回索引）唯一標記，
      // 不可共用 'ghost'，避免兩位不同已刪除帳號碰撞後互相清除 CHANGES_REQUESTED，並藉 '#' 排除於可信白名單外。
      const reviewKey = typeof r.id === 'number' && Number.isSafeInteger(r.id) && r.id >= 1
        ? String(r.id)
        : `idx-${idx}`;
      login = `deleted-user#${reviewKey}`;
    } else {
      login = object(r.user, 'review.user').login;
    }
    const baseReview = {
      login,
      state: r.state,
      // GitHub REST 在 force-push 回收舊 commit 後會回傳 commit_id: null（包含 APPROVED 與 CHANGES_REQUESTED）。
      // 不可丟棄該紀錄（否則會靜默解除 CHANGES_REQUESTED 或 DISMISSED），改以 Git 空 OID 佔位：
      // 既維持 Schema v1 的 40 位 hex 型別契約，又確保無法匹配 head（fail closed）並保留狀態機阻擋力。
      // 僅接受明確 null；空字串、undefined 或畸形 SHA 仍交由 parseSnapshot 拒絕。
      commit: r.commit_id === null ? UNKNOWN_COMMIT_SHA : r.commit_id,
      body: r.body ?? '',
      at: r.submitted_at,
    };
    if (inlineBotMode) {
      if (typeof r.id === 'number' && Number.isSafeInteger(r.id) && r.id >= 1) {
        return { ...baseReview, inlineCommentCount: commentCounts!.get(r.id) ?? 0 };
      }
      if (typeof login === 'string' && policy.review.logins.includes(login.toLowerCase())) {
        throw new OperationError('github');
      }
    }
    return baseReview;
  });
  let rawIssueComments: Record<string, unknown>[] | null = null;
  if ((policy !== null && policy.review.kind === 'codex') || inlineBotMode || externalPolicy !== null) {
    rawIssueComments = restPages(run, `${endpoint}/issues/${number}/comments?per_page=100`);
  }
  if (policy !== null && policy.review.kind === 'codex') {
    const resolved = new Map<string, string>();
    for (const comment of rawIssueComments!) {
      const login = trustedBotIssueCommentLogin(comment.user, policy.review.logins);
      if (login === null || typeof comment.body !== 'string') continue;
      const updatedInstant = parseOptionalGitHubInstant(comment.updated_at);
      const createdInstant = parseOptionalGitHubInstant(comment.created_at);
      if (asOfInstant !== undefined) {
        if (createdInstant === null) throw new OperationError('github');
        if (createdInstant > asOfInstant) continue;
        // 合併前建立但於 mergedAt 之後被編輯過的留言，無法區分合併當下內容與事後補寫，必須在歷史審計中 fail closed。
        const editedAfterCutoff = updatedInstant !== null && updatedInstant > asOfInstant;
        if (editedAfterCutoff) {
          if (isCodexSummary(comment.body)) {
            reviews.push({
              login,
              state: 'COMMENTED',
              commit: head,
              body: '<!-- codex-pull-request-review-summary -->\nunverifiable-post-merge-edit',
              at: new Date(createdInstant).toISOString(),
            });
          }
          continue;
        }
      }
      if (isCodexSummary(comment.body)) {
        const refInstant = updatedInstant ?? createdInstant;
        // 不論摘要是否標示 completed，缺少 created_at 與 updated_at 都無法驗證時間偏差與新舊順序，必須立即 fail closed。
        if (refInstant === null) throw new OperationError('github');
        const summary = completedCodexSummary(comment.body);
        const isFutureSkewed = summary !== null && (Date.parse(summary.at) > refInstant + 86_400_000);
        if (summary && !isFutureSkewed) {
          if (asOfInstant !== undefined && Date.parse(summary.at) > asOfInstant) {
            continue;
          }
          if (summary.sha === head) {
            reviews.push({ login, state: 'COMMENTED', commit: head, body: comment.body, at: summary.at });
          } else if (options.retainHistoricalCodexSummaries === true) {
            // 歷史審計需要保留舊版已完成的 Codex 摘要，才能區分「審後再推（staleReview）」與「從未審查（unreviewedHead）」。
            reviews.push({ login, state: 'COMMENTED', commit: summary.sha, body: comment.body, at: summary.at });
          }
          continue;
        }
        // 較新的未完成、有未解意見、格式異常或時間異常的 Codex v1 摘要，必須留下失效紀錄以覆寫舊的乾淨摘要（fail closed）。
        const invalidBody = isFutureSkewed ? '<!-- codex-pull-request-review-summary -->\ninvalid-future-timestamp' : comment.body;
        reviews.push({ login, state: 'COMMENTED', commit: head, body: invalidBody, at: new Date(refInstant).toISOString() });
        continue;
      }
      const short = reviewedCommit(comment.body);
      if (!short || !head.startsWith(short)) continue;
      // 縮寫必須由 GitHub 解析成唯一完整 SHA，不能靠字首碰巧相同就放行。
      if (!resolved.has(short)) resolved.set(short, sha(object(run([`${endpoint}/commits/${short}`]), 'commit').sha, 'commit.sha'));
      if (resolved.get(short) === head) reviews.push({ login, state: 'COMMENTED', commit: head, body: comment.body, at: comment.created_at });
    }
  } else if (inlineBotMode) {
    // Gemini / CodeRabbit / Claude / Copilot 的配額耗盡、略過審查或失敗通知可能發在 PR issue comments；須採計成最新失效紀錄以覆寫先前乾淨審查（fail closed）。
    for (const comment of rawIssueComments!) {
      const login = trustedBotIssueCommentLogin(comment.user, policy.review.logins);
      if (login === null || typeof comment.body !== 'string') continue;
      const updatedInstant = parseOptionalGitHubInstant(comment.updated_at);
      const createdInstant = parseOptionalGitHubInstant(comment.created_at);
      if (asOfInstant !== undefined) {
        if (createdInstant === null) throw new OperationError('github');
        if (createdInstant > asOfInstant) continue;
        // 合併前建立但於 mergedAt 之後被編輯過的信任 bot 留言，無法還原合併當下內容與編輯順序，
        // 不可回溯成 created_at（否則會被較新的乾淨審查蓋過）；必須壓在 asOfInstant 並 fail closed。
        if (updatedInstant !== null && updatedInstant > asOfInstant) {
          reviews.push({
            login,
            state: 'COMMENTED',
            commit: head,
            body: 'unable to complete code review (unverifiable post-merge edit)',
            at: new Date(asOfInstant).toISOString(),
            inlineCommentCount: 0,
          });
          continue;
        }
      }
      if (!isBotFailureForKind(policy.review.kind, comment.body)) continue;
      const refInstant = updatedInstant ?? createdInstant;
      if (refInstant === null) throw new OperationError('github');
      reviews.push({
        login,
        state: 'COMMENTED',
        commit: head,
        body: comment.body,
        at: new Date(refInstant).toISOString(),
        inlineCommentCount: 0,
      });
    }
  }
  const externalComments = externalPolicy !== null
    ? collectExternalCommentsEvidence(
        run,
        repo,
        number,
        externalPolicy,
        rawIssueComments!,
        rawReviews,
        rawInlineComments!,
      )
    : undefined;
  const threadSelection = asOfInstant !== undefined ? 'id isResolved path comments(first:1){ nodes{ createdAt } }' : 'id isResolved path';
  const rawThreads = connection(run, repo, number, 'reviewThreads', threadSelection);
  const threads = asOfInstant === undefined
    ? rawThreads
    : rawThreads.filter((t) => {
        if (t.comments === undefined) return true;
        const firstNodes = array(object(t.comments, 'thread.comments').nodes, 'thread.comments.nodes');
        if (firstNodes.length === 0) return true;
        const createdInstant = parseOptionalGitHubInstant(object(firstNodes[0], 'thread.comments.nodes[0]').createdAt);
        if (createdInstant === null) throw new OperationError('github');
        return createdInstant <= asOfInstant;
      });
  const timeline = connection(run, repo, number, 'timelineItems', '__typename ... on BaseRefChangedEvent { createdAt }');
  const dateInstants: number[] = [];
  for (const e of timeline) {
    if (e.__typename !== 'BaseRefChangedEvent') continue;
    if (typeof e.createdAt !== 'string') throw new OperationError('github');
    const instant = parseIsoInstant(e.createdAt, { allowSubMsNonZero: true });
    if (instant === null) throw new OperationError('github');
    if (asOfInstant !== undefined && instant > asOfInstant) continue;
    dateInstants.push(instant);
  }
  dateInstants.sort((a, b) => a - b);
  const checkRunsFilter = asOfInstant !== undefined ? 'all' : 'latest';
  const checks = restPages(run, `${endpoint}/commits/${head}/check-runs?filter=${checkRunsFilter}&per_page=100`, 'check_runs');
  for (const c of checks) {
    if (c.head_sha !== undefined && c.head_sha !== head) throw new OperationError('github');
  }
  const statuses = restPages(run, `${endpoint}/commits/${head}/statuses?per_page=100`);
  // 已合併的歷史 PR 無法也不應以「當下仍開啟的下游 PR」回推合併當時的疊接狀態，略過此查詢可避免誤判並節省 API 配額。
  // fork 的同名分支不是本 repo 的分支，不能把 main 上所有 PR（甚至自己）誤認為下游。
  const children = (!options.includeDependents || firstCrossRepo) ? [] :
    restPages(run, `${endpoint}/pulls?state=open&base=${encodeURIComponent(String(first.headRefName))}&per_page=100`).filter((c) => c.number !== number);
  for (const child of children) {
    if (child.base !== undefined && object(child.base, 'dependent.base').ref !== first.headRefName) {
      throw new OperationError('github');
    }
  }
  const rawSnapshot: Record<string, unknown> = {
    schemaVersion: 1, repository: repo, number, author: object(first.author, 'author').login,
    state: first.state, draft: first.isDraft, head, headBranch: first.headRefName,
    base: first.baseRefOid, baseBranch: first.baseRefName, mergeable: first.mergeable, mergeState: first.mergeStateStatus,
    lastBaseChange: dateInstants.length ? new Date(dateInstants.at(-1)!).toISOString() : null,
    reviews, threads: threads.map((t) => ({ id: t.id, resolved: t.isResolved, path: t.path })),
    checks: [
      ...(asOfInstant !== undefined
        ? collectHistoricalCheckRuns(checks, asOfInstant)
        : checks.map((c) => {
            const statusUpper = asciiStateUpper(c.status);
            if (statusUpper === 'COMPLETED') {
              return { name: c.name, state: asciiStateUpper(c.conclusion), appId: integer(object(c.app, 'check.app').id, 'check.app.id') };
            }
            if (!REST_CHECK_PENDING_STATUSES.has(statusUpper)) throw new OperationError('github');
            return { name: c.name, state: 'PENDING', appId: integer(object(c.app, 'check.app').id, 'check.app.id') };
          })),
      ...dedupClassicStatuses(statuses, asOfInstant),
    ],
    dependents: children.map((c) => c.number),
  };
  if (externalComments !== undefined) {
    rawSnapshot.externalComments = externalComments;
  }
  const snapshot = parseSnapshot(rawSnapshot);
  const last = readRevision(run, repo, number);
  if (
    last.headRefOid !== snapshot.head
    || last.baseRefOid !== snapshot.base
    || last.baseRefName !== snapshot.baseBranch
    || last.headRefName !== snapshot.headBranch
    || boolean(last.isCrossRepository, 'isCrossRepository') !== firstCrossRepo
    || last.mergeStateStatus !== snapshot.mergeState
    || last.mergeable !== snapshot.mergeable
    || last.state !== snapshot.state
    || last.isDraft !== snapshot.draft
  ) throw new OperationError('changed');
  return snapshot;
}

export function collectSnapshot(run: Runner, repo: string, number: number, policy: Policy): Snapshot {
  return collectSnapshotInternal(run, repo, number, policy, { includeDependents: true });
}

export function collectOptionalPolicySnapshot(
  run: Runner,
  repo: string,
  number: number,
  policy: Policy | null = null,
): Snapshot {
  const validatedPolicy = policy === null ? null : parsePolicy(policy);
  return collectSnapshotInternal(run, repo, number, validatedPolicy, { includeDependents: true });
}

export function collectPrIssueComments(run: Runner, repo: string, number: number): ReviewIssueComment[] {
  const endpoint = `repos/${repository(repo)}/issues/${integer(number, 'number')}/comments?per_page=100`;
  const rawComments = restPages(run, endpoint);
  const items = rawComments.map((comment) => {
    let login = 'ghost';
    let authorAssociation = 'NONE';
    if (comment.user !== null) {
      try {
        login = nonBlankString(object(comment.user, 'comment.user').login, 'comment.user.login');
        authorAssociation = nonBlankString(comment.author_association, 'comment.author_association');
      } catch {
        throw new OperationError('github');
      }
    }
    if (comment.body !== null && comment.body !== undefined && typeof comment.body !== 'string') {
      throw new OperationError('github');
    }
    const body = typeof comment.body === 'string' ? comment.body : '';
    const updatedInstant = parseOptionalGitHubInstant(comment.updated_at);
    const createdInstant = parseOptionalGitHubInstant(comment.created_at);
    // 不可變收據一律依 created_at 排序，避免事後編輯舊留言使 updated_at 超前而蓋過較晚輪次的停損結論。
    if (createdInstant === null) throw new OperationError('github');
    if (typeof comment.html_url !== 'string' || !comment.html_url.trim()) throw new OperationError('github');
    const edited = updatedInstant !== null && updatedInstant > createdInstant;
    return {
      login,
      authorAssociation,
      body,
      url: comment.html_url,
      at: new Date(createdInstant).toISOString(),
      edited,
    };
  });
  try {
    return parseReviewIssueComments(items);
  } catch {
    throw new OperationError('github');
  }
}

const MERGED_PRS_PAGE_SIZE = 100;
const MAX_MERGED_PR_PAGES = 20;
const MERGED_UPDATED_SKEW_MS = 60_000;
const MERGED_PRS_QUERY = 'query($owner:String!,$name:String!,$pageSize:Int!,$cursor:String){ repository(owner:$owner,name:$name){ nameWithOwner pullRequests(states:[MERGED],first:$pageSize,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){ nodes{ id number mergedAt updatedAt } pageInfo{ hasNextPage endCursor } } } }';

export function collectMergedHistory(
  run: Runner,
  repo: string,
  options: { limit?: number; policy?: Policy | null } = {},
): Snapshot[] {
  const targetRepo = repository(repo);
  const limit = options.limit === undefined ? DEFAULT_HISTORY_LIMIT : integer(options.limit, 'limit', 1);
  if (limit > MAX_HISTORY_LIMIT) throw new InputError('limit');
  const policy = options.policy === undefined || options.policy === null ? null : parsePolicy(options.policy);

  const [owner, name] = targetRepo.split('/');
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  const seenNumbers = new Set<number>();
  const candidates: Array<{ number: number; mergedInstant: number }> = [];
  let completed = false;

  for (let page = 0; page < MAX_MERGED_PR_PAGES; page++) {
    const vars: Record<string, string | number> = { owner: owner!, name: name!, pageSize: MERGED_PRS_PAGE_SIZE };
    if (cursor) vars.cursor = cursor;
    const data = gql(run, MERGED_PRS_QUERY, vars);
    const repoObj = object(data.repository, 'repository');
    if (!matchesRepoAscii(repoObj.nameWithOwner, targetRepo)) throw new OperationError('github');
    const prs = object(repoObj.pullRequests, 'pullRequests');
    const nodes = array(prs.nodes, 'nodes');
    if (nodes.length > MERGED_PRS_PAGE_SIZE) throw new OperationError('github');
    const info = object(prs.pageInfo, 'pageInfo');
    if (nodes.length === 0 && info.hasNextPage === true) throw new OperationError('github');

    let pageMinUpdatedInstant: number | null = null;
    for (const rawNode of nodes) {
      const node = object(rawNode, 'node');
      if (typeof node.id === 'string') {
        if (seenIds.has(node.id)) throw new OperationError('github');
        seenIds.add(node.id);
      }
      const num = integer(node.number, 'number');
      if (seenNumbers.has(num)) throw new OperationError('github');
      seenNumbers.add(num);
      if (typeof node.mergedAt !== 'string' || typeof node.updatedAt !== 'string') throw new OperationError('github');
      const mergedInstant = parseIsoInstant(node.mergedAt, { allowSubMsNonZero: true });
      const updatedInstant = parseIsoInstant(node.updatedAt, { allowSubMsNonZero: true });
      if (mergedInstant === null || updatedInstant === null) throw new OperationError('github');
      candidates.push({ number: num, mergedInstant });
      // 取整頁最小 updatedAt 而非最後一筆，防止回傳陣列微幅亂序導致過早停止分頁。
      pageMinUpdatedInstant = pageMinUpdatedInstant === null ? updatedInstant : Math.min(pageMinUpdatedInstant, updatedInstant);
    }

    if (info.hasNextPage === false) {
      completed = true;
      break;
    }
    if (
      info.hasNextPage !== true
      || typeof info.endCursor !== 'string'
      || !info.endCursor.trim()
      || seenCursors.has(info.endCursor)
    ) {
      throw new OperationError('github');
    }

    if (candidates.length >= limit && pageMinUpdatedInstant !== null) {
      const sortedTop = [...candidates].sort((a, b) => b.mergedInstant - a.mergedInstant || b.number - a.number);
      const kthMergedInstant = sortedTop[limit - 1]!.mergedInstant;
      // GitHub GraphQL 僅支援 UPDATED_AT 排序；合併後任何互動只會推高 updatedAt >= mergedAt，
      // 因此當本頁最小 updatedAt（含 60 秒時鐘誤差寬限）仍早於第 K 大 mergedAt 時，後續頁不可能再出現更新的合併。
      if (pageMinUpdatedInstant + MERGED_UPDATED_SKEW_MS < kthMergedInstant) {
        completed = true;
        break;
      }
    }

    cursor = info.endCursor;
    seenCursors.add(cursor);
  }

  if (!completed) throw new OperationError('github');

  const selected = [...candidates]
    .sort((a, b) => b.mergedInstant - a.mergedInstant || b.number - a.number)
    .slice(0, limit);

  const snapshots: Snapshot[] = [];
  for (const candidate of selected) {
    const snap = collectSnapshotInternal(run, targetRepo, candidate.number, policy, {
      includeDependents: false,
      retainHistoricalCodexSummaries: true,
      asOfInstant: candidate.mergedInstant,
    });
    if (snap.state !== 'MERGED') throw new OperationError('github');
    snapshots.push(snap);
  }
  return snapshots;
}

export function publishStatus(run: Runner, snapshot: Pick<Snapshot, 'repository' | 'head' | 'number'>, state: 'pending' | 'success' | 'failure' | 'error', description: string): void {
  const prNumber = integer(snapshot.number, 'number');
  if (!['pending', 'success', 'failure', 'error'].includes(state)) throw new InputError('state');
  // 每張 PR 一個 context，避免兩張同 head、不同 base 的 PR 互相蓋過結果。
  run([`repos/${repository(snapshot.repository)}/statuses/${sha(snapshot.head, 'head')}`, '--method', 'POST',
    '-f', `state=${state}`, '-f', `context=reviewlatch/pr-${prNumber}`, '-f', `description=${truncateCodePoints(description, 140)}`]);
}

export { sameRevision };
