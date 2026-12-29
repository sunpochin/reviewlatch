// 檔案用途：實作最小權限 GitHub App JWT 簽章、單一儲存庫安裝權杖交換、Check Run POST/PATCH 發佈、GraphQL 討論串分頁與唯讀快照蒐集；所在層：伺服器端閘門層（不匯入至 src/index.ts）；主要關聯：src/adapters/contract.ts、src/adapters/http.ts、src/adapters/webhook-gate.ts、src/server/app.ts、src/gate.ts。
import { createSign } from 'node:crypto';
import {
  CODEX_ISSUE_FAILURE_RE,
  INVISIBLE_STRIP_RE,
  normalizeAllowedHost,
  normalizeParticipantLogin,
  validateRepositoryPath,
  type AsyncForgeReader,
  type RevisionIdentity,
  type SnapshotCollectOptions,
} from '../adapters/contract.ts';
import { StrictHttpClient, type HttpResponse } from '../adapters/http.ts';
import type { AppHookDeliveryAttemptRecord } from '../adapters/webhook-gate.ts';
import {
  completedCodexSummary,
  isBotFailureForKind,
  isCodexSummary,
  isInlineCountReviewKind,
  reviewedCommit,
  type Decision,
} from '../gate.ts';
import { OperationError } from '../github.ts';
import {
  array,
  boolean,
  InputError,
  integer,
  isPlainObject,
  nonBlankString,
  object,
  parseIsoInstant,
  parseStrictJson,
  sha,
  UNKNOWN_COMMIT_SHA,
  type Check,
  type Review,
  type Snapshot,
  type Thread,
} from '../model.ts';
import { parsePolicy, type Policy } from '../policy.ts';

export const DEFAULT_CHECK_NAME = 'reviewlatch/gate';

const MAX_PAGINATION_PAGES = 100;
const DELIVERY_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BASE_SHA_PREFIX_RE = /^[0-9a-f]{7,64}$/i;

export type MergeGroupBindingOutcome = 'verified' | 'superseded' | 'unverified';

const MERGE_QUEUE_ENTRY_QUERY = [
  'query($owner:String!,$name:String!,$pr:Int!){',
  '  repository(owner:$owner,name:$name){',
  '    nameWithOwner',
  '    pullRequest(number:$pr){',
  '      number',
  '      headRefOid',
  '      mergeQueueEntry{',
  '        headCommit{ oid }',
  '        baseCommit{ oid }',
  '      }',
  '    }',
  '  }',
  '}',
].join('\n');

const REVIEW_THREADS_QUERY = [
  'query($owner:String!,$name:String!,$pr:Int!,$cursor:String){',
  '  repository(owner:$owner,name:$name){',
  '    nameWithOwner',
  '    pullRequest(number:$pr){',
  '      number',
  '      reviewThreads(first:100,after:$cursor){',
  '        pageInfo{ hasNextPage endCursor }',
  '        nodes{ id isResolved path }',
  '      }',
  '    }',
  '  }',
  '}',
].join(' ');

export class GitHubApiError extends OperationError {
  // 顯式宣告狀態碼欄位以相容 Node >= 22.6 strip-types，供 404 政策檔回退與重試分類判別。
  public readonly status: number;
  constructor(status: number) {
    super('github');
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

export type GitHubAppApiTransport = (input: {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  headers: Readonly<Record<string, string>>;
  body?: string;
}) => Promise<HttpResponse>;

function base64UrlEncode(buf: Buffer | string): string {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return b.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function signGitHubAppJwt(appId: number, privateKeyPem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const validAppId = integer(appId, 'appId', 1);
  if (!privateKeyPem.includes('PRIVATE KEY')) {
    throw new InputError('privateKey');
  }
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  // GitHub 允許 iat 回溯 60 秒容忍時鐘偏差，並要求總有效視窗 <= 10 分鐘。
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: String(validAppId),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function summarizeDecision(decision: Decision): { title: string; summary: string; conclusion: 'success' | 'failure' } {
  if (decision.ready) {
    return {
      title: 'ReviewLatch gate passed',
      summary: 'All required checks, trusted reviews, review threads, and branch rules satisfied.',
      conclusion: 'success',
    };
  }
  const codes = decision.reasons.map((r) => r.code).join(', ');
  return {
    title: 'ReviewLatch gate blocked',
    summary: `Blocked reasons: ${codes || 'unknown'}`,
    conclusion: 'failure',
  };
}

function mapGitHubCheckConclusion(rawStatus: unknown, rawConclusion: unknown): string {
  const status = typeof rawStatus === 'string' ? rawStatus.toUpperCase() : '';
  if (status === 'QUEUED' || status === 'IN_PROGRESS' || status === 'WAITING' || status === 'REQUESTED' || status === 'PENDING') {
    return 'PENDING';
  }
  // 僅在 Check Run 明確處於 COMPLETED 狀態時採信 conclusion，防止非完成狀態夾帶殘留 conclusion 被誤判為通過。
  if (status === 'COMPLETED' && typeof rawConclusion === 'string' && /^[A-Za-z_]+$/.test(rawConclusion)) {
    return rawConclusion.toUpperCase();
  }
  return 'UNKNOWN';
}

function mapGitHubStatusState(rawState: unknown): string {
  if (typeof rawState !== 'string' || !/^[A-Za-z_]+$/.test(rawState)) {
    throw new OperationError('github');
  }
  const upper = rawState.toUpperCase();
  return upper === 'ERROR' ? 'FAILURE' : upper;
}

function extractGitHubUserLogin(rawUser: unknown, field: string): string {
  if (rawUser === null) {
    // GitHub 已刪除帳號在 REST 回應中為 user: null，轉為官方保留名稱 ghost 避免阻斷快照解析。
    return 'ghost';
  }
  const userObj = object(rawUser, field);
  // 允許含 '_' 或 '.' 的合法 EMU／企業帳號參與 PR（受信任核准仍嚴格受限於 policy.review.logins），同時拒絕不可見與控制字元。
  const login = normalizeParticipantLogin(userObj.login);
  if (login === null) throw new OperationError('github');
  return login;
}

function parseOptionalInstant(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new OperationError('github');
  const parsed = parseIsoInstant(raw, { allowSubMsNonZero: true });
  if (parsed === null) throw new OperationError('github');
  return parsed;
}

function matchesRepoAscii(actual: unknown, expected: string): boolean {
  return (
    typeof actual === 'string'
    && /^[a-zA-Z0-9._/-]+$/.test(actual)
    && actual.toLowerCase() === expected.toLowerCase()
  );
}

function extractNextSameOriginRestPath(
  linkHeader: string | undefined,
  expectedApiOrigin: string,
  allowedPathRe: RegExp,
): string | null {
  if (typeof linkHeader !== 'string' || !linkHeader.length) return null;
  // 依 RFC 8288 逐段解析 <URI> 與參數（避免 URI 內含逗號或未加引號之 rel=next 造成截斷／漏判）。
  const linkEntryRe = /<([^>]+)>([^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = linkEntryRe.exec(linkHeader)) !== null) {
    const rawTarget = match[1]?.trim() ?? '';
    const params = match[2] ?? '';
    const relMatch = /(?:^|;)\s*rel\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(params);
    const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? '').toLowerCase().split(/\s+/);
    if (!relTokens.includes('next') || !rawTarget.length) continue;
    if (rawTarget.startsWith('//')) {
      throw new OperationError('github');
    }
    let parsed: URL;
    try {
      parsed = rawTarget.startsWith('/') ? new URL(rawTarget, expectedApiOrigin) : new URL(rawTarget);
    } catch {
      throw new OperationError('github');
    }
    // 嚴格比對 Link 標頭之 origin（協定＋主機＋連接埠），防止惡意或異常標頭誘導跨主機請求或降級協定。
    if (parsed.origin.toLowerCase() !== expectedApiOrigin.toLowerCase()) {
      throw new OperationError('github');
    }
    const pathnameAndSearch = `${parsed.pathname}${parsed.search}`;
    const stripped = pathnameAndSearch.startsWith('/api/v3/')
      ? pathnameAndSearch.slice('/api/v3'.length)
      : pathnameAndSearch;
    if (!allowedPathRe.test(stripped)) {
      throw new OperationError('github');
    }
    return stripped;
  }
  return null;
}

function extractNextDeliveriesRestPath(linkHeader: string | undefined, expectedApiOrigin: string): string | null {
  // 嚴格鎖定 /app/hook/deliveries 與分隔邊界（僅允許結尾、'?' 或 '/'），阻擋前綴碰撞（如 /app/hook/deliveries_evil）與路徑穿越。
  return extractNextSameOriginRestPath(linkHeader, expectedApiOrigin, /^\/app\/hook\/deliveries(?:$|[?/])/);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class GitHubAppClient {
  public readonly host: string;
  public readonly appId: number;
  private readonly privateKeyPem: string;
  private readonly transport: GitHubAppApiTransport;
  private readonly isApiSubdomain: boolean;
  private readonly apiOrigin: string;

  constructor(options: {
    appId: number;
    privateKeyPem: string;
    host?: string;
    allowedHosts?: readonly string[];
    httpClient?: StrictHttpClient;
    transport?: GitHubAppApiTransport;
  }) {
    this.appId = integer(options.appId, 'appId', 1);
    this.privateKeyPem = nonBlankString(options.privateKeyPem, 'privateKeyPem');
    const allowed = options.allowedHosts ?? ['github.com'];
    this.host = normalizeAllowedHost(options.host ?? 'github.com', allowed);
    this.isApiSubdomain = this.host === 'github.com';
    const apiHost = this.isApiSubdomain ? 'api.github.com' : this.host;
    this.apiOrigin = `https://${apiHost}`;

    if (options.transport) {
      this.transport = options.transport;
    } else {
      const client = options.httpClient ?? new StrictHttpClient({
        allowedHosts: this.isApiSubdomain ? ['api.github.com', ...allowed] : allowed,
      });
      this.transport = async (req) => {
        return await client.request({
          host: apiHost,
          path: req.path,
          method: req.method,
          headers: req.headers,
          body: req.body,
        });
      };
    }
  }

  private apiPath(restPath: string): string {
    return this.isApiSubdomain ? restPath : `/api/v3${restPath}`;
  }

  private graphqlPath(): string {
    return this.isApiSubdomain ? '/graphql' : '/api/graphql';
  }

  private async requestRawJson(
    method: 'GET' | 'POST' | 'PATCH',
    targetPath: string,
    bearerToken: string,
    body?: unknown,
  ): Promise<{ data: unknown; headers: Readonly<Record<string, string>> }> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${bearerToken}`,
      'User-Agent': 'ReviewLatch-Gate-App/0.3.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.transport({
      method,
      path: targetPath,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new GitHubApiError(res.status);
    }
    try {
      return {
        data: parseStrictJson(res.body, 'github.api'),
        headers: res.headers,
      };
    } catch {
      throw new OperationError('github');
    }
  }

  private async requestJson(
    method: 'GET' | 'POST' | 'PATCH',
    restPath: string,
    bearerToken: string,
    body?: unknown,
  ): Promise<unknown> {
    const { data } = await this.requestRawJson(method, this.apiPath(restPath), bearerToken, body);
    return data;
  }

  public async postGraphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    token: string,
  ): Promise<Record<string, unknown>> {
    const { data } = await this.requestRawJson('POST', this.graphqlPath(), token, { query, variables });
    const response = object(data, 'github.graphql');
    // GraphQL 即使回傳 HTTP 200，只要帶有 errors 欄位就代表部分或全部欄位解析失敗，必須立即 fail closed。
    if (Object.hasOwn(response, 'errors') && response.errors !== undefined) {
      throw new OperationError('github');
    }
    return object(response.data, 'github.graphql.data');
  }

  public async createScopedInstallationToken(installationId: number, repoFullName: string): Promise<string> {
    const id = integer(installationId, 'installationId', 1);
    const repo = validateRepositoryPath('github', repoFullName);
    const repoName = repo.split('/')[1]!;
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    // 最小權限且單一儲存庫範圍的權杖：僅含 checks:write 與唯讀 pull_requests/contents/statuses/metadata，嚴禁 administration 或 contents:write。
    const raw = await this.requestJson('POST', `/app/installations/${id}/access_tokens`, jwt, {
      repositories: [repoName],
      permissions: {
        checks: 'write',
        pull_requests: 'read',
        contents: 'read',
        statuses: 'read',
        metadata: 'read',
      },
    });
    const obj = object(raw, 'installationToken');
    return nonBlankString(obj.token, 'installationToken.token');
  }

  public async listInstallationRepositories(): Promise<Array<{ installationId: number; repository: string }>> {
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    const activeInstallationIds: number[] = [];
    const seenInstIds = new Set<number>();

    const instAllowedRe = /^\/app\/installations(?:$|[?])/;
    const seenInstPaths = new Set<string>();
    let nextInstPath: string | null = '/app/installations?per_page=100&page=1';
    for (let page = 1; page <= MAX_PAGINATION_PAGES && nextInstPath !== null; page++) {
      if (seenInstPaths.has(nextInstPath)) throw new OperationError('github');
      seenInstPaths.add(nextInstPath);
      const { data, headers } = await this.requestRawJson('GET', this.apiPath(nextInstPath), jwt);
      const rows = array(data, 'app.installations');
      for (const rawInst of rows) {
        const inst = object(rawInst, 'app.installation');
        // 已停權的安裝無法簽發權杖，直接略過以免阻斷其餘正常安裝之定期對帳。
        if (inst.suspended_at !== null && inst.suspended_at !== undefined) continue;
        const instId = integer(inst.id, 'app.installation.id', 1);
        if (!seenInstIds.has(instId)) {
          seenInstIds.add(instId);
          activeInstallationIds.push(instId);
        }
      }
      const linkNext = extractNextSameOriginRestPath(headers.link, this.apiOrigin, instAllowedRe);
      if (linkNext !== null) {
        if (rows.length === 0) throw new OperationError('github');
        nextInstPath = linkNext;
        continue;
      }
      // 伺服器已明確回傳非空 Link 標頭但無 rel=next 時代表抵達終頁，不可再硬拚 &page=N。
      if (rows.length < 100 || (typeof headers.link === 'string' && headers.link.trim().length > 0)) {
        nextInstPath = null;
        break;
      }
      if (page === MAX_PAGINATION_PAGES) throw new OperationError('github');
      nextInstPath = `/app/installations?per_page=100&page=${page + 1}`;
    }
    if (nextInstPath !== null) throw new OperationError('github');

    const result: Array<{ installationId: number; repository: string }> = [];
    const seenPairs = new Set<string>();

    for (const installationId of activeInstallationIds) {
      // 列舉安裝底下儲存庫僅需最小 metadata:read 權限，後續逐庫對帳仍會換發單一儲存庫範圍之最小權限權杖。
      const tokenRaw = await this.requestJson('POST', `/app/installations/${installationId}/access_tokens`, jwt, {
        permissions: { metadata: 'read' },
      });
      const instToken = nonBlankString(object(tokenRaw, 'installationToken').token, 'installationToken.token');
      let instCount = 0;
      const seenInstRepos = new Set<string>();
      const totalState: { expectedTotal: number | null; sawWithoutTotal: boolean } = {
        expectedTotal: null,
        sawWithoutTotal: false,
      };

      for (let repoPage = 1; repoPage <= MAX_PAGINATION_PAGES; repoPage++) {
        const wrap = object(
          await this.requestJson('GET', `/installation/repositories?per_page=100&page=${repoPage}`, instToken),
          'installation.repositories',
        );
        trackGitHubTotalCount(wrap, totalState);
        const repoRows = array(wrap.repositories, 'installation.repositories.list');
        for (const rawRepo of repoRows) {
          const repoObj = object(rawRepo, 'installation.repository');
          const repository = validateRepositoryPath(
            'github',
            repoObj.full_name,
            'installation.repository.full_name',
          );
          const instRepoKey = repository.toLowerCase();
          if (seenInstRepos.has(instRepoKey)) throw new OperationError('github');
          seenInstRepos.add(instRepoKey);
          instCount += 1;
          const pairKey = `${installationId}:${instRepoKey}`;
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            result.push({ installationId, repository });
          }
        }
        if (repoRows.length < 100) {
          if (totalState.expectedTotal !== null && instCount < totalState.expectedTotal) {
            throw new OperationError('github');
          }
          break;
        }
        if (repoPage === MAX_PAGINATION_PAGES) throw new OperationError('github');
      }
    }

    return result;
  }

  public async fetchDefaultBranchPolicy(repoFullName: string, token: string): Promise<Policy> {
    const repo = validateRepositoryPath('github', repoFullName);
    const repoMeta = object(await this.requestJson('GET', `/repos/${repo}`, token), 'repo');
    const defaultBranch = nonBlankString(repoMeta.default_branch, 'repo.default_branch');
    const refQuery = `ref=${encodeURIComponent(defaultBranch)}`;

    // 政策檔必須嚴格從預設分支讀取；僅在根目錄 reviewlatch.json 明確回傳 404 時才允許回退至 .github/reviewlatch.json（RFC §4.2.4）。
    let rawContent: unknown;
    try {
      rawContent = await this.requestJson('GET', `/repos/${repo}/contents/reviewlatch.json?${refQuery}`, token);
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) {
        rawContent = await this.requestJson('GET', `/repos/${repo}/contents/.github/reviewlatch.json?${refQuery}`, token);
      } else {
        throw err;
      }
    }

    const contentObj = object(rawContent, 'policy.content');
    if (contentObj.encoding !== 'base64' || typeof contentObj.content !== 'string') {
      throw new InputError('policy.content');
    }
    const decoded = Buffer.from(contentObj.content.replace(/\s+/g, ''), 'base64').toString('utf8');
    return parsePolicy(parseStrictJson(decoded, 'policy'));
  }

  public async createCheckRunInProgress(input: {
    repo: string;
    token: string;
    headSha: string;
    checkName?: string;
  }): Promise<number> {
    const repo = validateRepositoryPath('github', input.repo);
    const headSha = sha(input.headSha, 'headSha');
    const name = input.checkName ?? DEFAULT_CHECK_NAME;
    // 每次重新評估一律 POST 全新 in_progress Check Run 覆蓋舊的 completed/success，避免 PATCH 重開既有 Check Run 失敗。
    const created = object(
      await this.requestJson('POST', `/repos/${repo}/check-runs`, input.token, {
        name,
        head_sha: headSha,
        status: 'in_progress',
        output: {
          title: 'ReviewLatch gate evaluating',
          summary: 'Evaluating default-branch policy against fresh authoritative PR state.',
        },
      }),
      'checkRun',
    );
    return integer(created.id, 'checkRun.id', 1);
  }

  public async completeCheckRun(input: {
    repo: string;
    token: string;
    checkRunId: number;
    decision?: Decision;
    failureTitle?: string;
    failureSummary?: string;
  }): Promise<void> {
    const repo = validateRepositoryPath('github', input.repo);
    const checkRunId = integer(input.checkRunId, 'checkRunId', 1);
    const out = input.decision
      ? summarizeDecision(input.decision)
      : {
          title: input.failureTitle ?? 'ReviewLatch gate failed closed',
          summary: input.failureSummary ?? 'Evaluation failed closed.',
          conclusion: 'failure' as const,
        };
    await this.requestJson('PATCH', `/repos/${repo}/check-runs/${checkRunId}`, input.token, {
      status: 'completed',
      conclusion: out.conclusion,
      output: {
        title: out.title,
        summary: out.summary,
      },
    });
  }

  public async listOpenPullNumbersForHead(repoFullName: string, headSha: string, token: string): Promise<number[]> {
    const repo = validateRepositoryPath('github', repoFullName);
    const targetSha = sha(headSha, 'headSha');
    const seen = new Set<number>();
    const basePath = `/repos/${repo}/commits/${targetSha}/pulls`;
    const allowedRe = new RegExp(`^${escapeRegExp(basePath)}(?:$|[?])`, 'i');
    const seenPaths = new Set<string>();
    let nextPath: string | null = `${basePath}?per_page=100&page=1`;
    for (let page = 1; page <= MAX_PAGINATION_PAGES && nextPath !== null; page++) {
      if (seenPaths.has(nextPath)) throw new OperationError('github');
      seenPaths.add(nextPath);
      const { data, headers } = await this.requestRawJson('GET', this.apiPath(nextPath), token);
      const rows = array(data, 'commit.pulls');
      for (const rawPr of rows) {
        const pr = object(rawPr, 'pr');
        if (pr.state !== 'open') continue;
        const headObj = object(pr.head, 'pr.head');
        const prHeadSha = sha(headObj.sha, 'pr.head.sha');
        // GitHub /commits/{sha}/pulls 亦會回傳將 targetSha 視為歷史祖先提交的開放 PR；必須確認當前 head.sha 完全相符，絕不可拿新 HEAD 快照去放行舊 commit。
        if (prHeadSha === targetSha) {
          seen.add(integer(pr.number, 'pr.number', 1));
        }
      }
      const linkNext = extractNextSameOriginRestPath(headers.link, this.apiOrigin, allowedRe);
      if (linkNext !== null) {
        // 有 rel="next" 卻回傳空頁代表代理異常或循環截斷，必須 fail closed。
        if (rows.length === 0) throw new OperationError('github');
        nextPath = linkNext;
        continue;
      }
      if (rows.length < 100 || (typeof headers.link === 'string' && headers.link.trim().length > 0)) {
        return [...seen].sort((a, b) => a - b);
      }
      nextPath = `${basePath}?per_page=100&page=${page + 1}`;
    }
    throw new OperationError('github');
  }

  public async listRecentOpenPulls(
    repoFullName: string,
    token: string,
    perPage = 100,
  ): Promise<Array<{ number: number; headSha: string }>> {
    const repo = validateRepositoryPath('github', repoFullName);
    const limit = integer(perPage, 'perPage', 1);
    // GitHub REST API 強制上限每頁 100 筆；提前阻擋 >100 避免誤以為 rows.length < limit 已讀完最後一頁。
    if (limit > 100) throw new InputError('perPage');
    const result: Array<{ number: number; headSha: string }> = [];
    const seenNumbers = new Set<number>();
    const basePath = `/repos/${repo}/pulls`;
    const allowedRe = new RegExp(`^${escapeRegExp(basePath)}(?:$|[?])`, 'i');
    const seenPaths = new Set<string>();
    let nextPath: string | null = `${basePath}?state=open&sort=updated&direction=desc&per_page=${limit}&page=1`;

    for (let page = 1; page <= MAX_PAGINATION_PAGES && nextPath !== null; page++) {
      if (seenPaths.has(nextPath)) throw new OperationError('github');
      seenPaths.add(nextPath);
      const { data, headers } = await this.requestRawJson('GET', this.apiPath(nextPath), token);
      const rows = array(data, 'pulls');
      for (const rawPr of rows) {
        const pr = object(rawPr, 'pr');
        const prNumber = integer(pr.number, 'pr.number', 1);
        if (seenNumbers.has(prNumber)) continue;
        seenNumbers.add(prNumber);
        const head = object(pr.head, 'pr.head');
        result.push({
          number: prNumber,
          headSha: sha(head.sha, 'pr.head.sha'),
        });
      }
      const linkNext = extractNextSameOriginRestPath(headers.link, this.apiOrigin, allowedRe);
      if (linkNext !== null) {
        if (rows.length === 0) throw new OperationError('github');
        nextPath = linkNext;
        continue;
      }
      if (rows.length < limit || (typeof headers.link === 'string' && headers.link.trim().length > 0)) {
        return result;
      }
      nextPath = `${basePath}?state=open&sort=updated&direction=desc&per_page=${limit}&page=${page + 1}`;
    }
    throw new OperationError('github');
  }

  public async listRecentDeliveries(maxPages = 10): Promise<AppHookDeliveryAttemptRecord[]> {
    const pageCap = integer(maxPages, 'maxPages', 1);
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    const out: AppHookDeliveryAttemptRecord[] = [];
    const seenPaths = new Set<string>();
    let nextPath: string | null = '/app/hook/deliveries?per_page=100';

    for (let page = 1; page <= pageCap && nextPath !== null; page++) {
      if (seenPaths.has(nextPath)) throw new OperationError('github');
      seenPaths.add(nextPath);
      const { data, headers } = await this.requestRawJson('GET', this.apiPath(nextPath), jwt);
      const rows = array(data, 'deliveries');
      for (const rawRow of rows) {
        const row = object(rawRow, 'delivery');
        const id = integer(row.id, 'delivery.id', 1);
        const rawGuid = nonBlankString(row.guid, 'delivery.guid').trim().toLowerCase();
        if (!DELIVERY_UUID_RE.test(rawGuid)) throw new OperationError('github');
        const statusCode =
          row.status_code === null || row.status_code === undefined || row.status_code === 0
            ? null
            : integer(row.status_code, 'delivery.status_code', 100);
        const redelivery = typeof row.redelivery === 'boolean' ? row.redelivery : false;
        const deliveredAt = nonBlankString(row.delivered_at, 'delivery.delivered_at');
        const deliveredAtMs = parseIsoInstant(deliveredAt, { allowSubMsNonZero: true });
        if (deliveredAtMs === null) throw new OperationError('github');
        out.push({ id, guid: rawGuid, statusCode, deliveredAtMs, redelivery });
      }
      nextPath = extractNextDeliveriesRestPath(headers.link, this.apiOrigin);
    }
    return out;
  }

  public async redeliverAppDelivery(deliveryNumericId: number): Promise<void> {
    const id = integer(deliveryNumericId, 'deliveryNumericId', 1);
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    // GitHub POST /app/hook/deliveries/{id}/attempts 成功時回傳 202 Accepted 且回應本體常為空字串，不可強制解析非空 JSON 而中斷同輪後續補送。
    const res = await this.transport({
      method: 'POST',
      path: this.apiPath(`/app/hook/deliveries/${id}/attempts`),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
        'User-Agent': 'ReviewLatch-Gate-App/0.3.0',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: '{}',
    });
    if (res.status < 200 || res.status >= 300) {
      throw new GitHubApiError(res.status);
    }
    if (res.body.trim() !== '') {
      try {
        parseStrictJson(res.body, 'github.api');
      } catch {
        throw new OperationError('github');
      }
    }
  }

  public createReadOnlyForgeReader(token: string): AsyncForgeReader {
    // 只回傳唯讀 AsyncForgeReader，型別上完全不暴露 mergeHeadLocked，落實 Gate-Only 最小權限原則。
    return new GitHubAppForgeReader(this, token);
  }

  public async getRestJson(restPath: string, token: string): Promise<unknown> {
    return await this.requestJson('GET', restPath, token);
  }

  public async getRestJsonWithHeaders(
    restPath: string,
    token: string,
  ): Promise<{ data: unknown; headers: Readonly<Record<string, string>> }> {
    return await this.requestRawJson('GET', this.apiPath(restPath), token);
  }

  public extractNextRestPath(linkHeader: string | undefined, allowedPathRe: RegExp): string | null {
    return extractNextSameOriginRestPath(linkHeader, this.apiOrigin, allowedPathRe);
  }

  public async verifyMergeGroupCommitBinding(
    repoFullName: string,
    prNumber: number,
    mergeGroupHeadSha: string,
    expectedBaseShaOrPrefix: string | null | undefined,
    snapshotPrHeadSha: string,
    token: string,
  ): Promise<MergeGroupBindingOutcome> {
    const repo = validateRepositoryPath('github', repoFullName);
    const prNum = integer(prNumber, 'prNumber', 1);
    const mgSha = sha(mergeGroupHeadSha, 'mergeGroupHeadSha');
    const prHeadSha = sha(snapshotPrHeadSha, 'snapshotPrHeadSha');
    const authToken = nonBlankString(token, 'token');
    let expectedBase: string | null = null;
    if (expectedBaseShaOrPrefix !== null && expectedBaseShaOrPrefix !== undefined && expectedBaseShaOrPrefix !== '') {
      if (typeof expectedBaseShaOrPrefix !== 'string' || !BASE_SHA_PREFIX_RE.test(expectedBaseShaOrPrefix)) {
        throw new InputError('expectedBaseShaOrPrefix');
      }
      expectedBase = expectedBaseShaOrPrefix.toLowerCase();
    }
    // 缺少來自 merge_group.base_sha 或 head_ref 的基準雜湊／前綴時無法驗證基準分支父節點綁定，必須直接 fail closed 為 unverified。
    if (expectedBase === null) {
      return 'unverified';
    }

    // 驗證合成 merge_group 提交之父節點與目標 PR HEAD 的權威綁定，避免 PR force-push 後以新核准認證舊佇列提交。
    const commitObj = object(await this.getRestJson(`/repos/${repo}/commits/${mgSha}`, authToken), 'merge_group.commit');
    if (commitObj.sha !== undefined && sha(commitObj.sha, 'merge_group.commit.sha') !== mgSha) {
      throw new OperationError('github');
    }
    const rawParents = array(commitObj.parents, 'merge_group.commit.parents');
    if (rawParents.length === 0) {
      return 'unverified';
    }
    const parentShas = rawParents.map((p) => sha(object(p, 'merge_group.commit.parent').sha, 'merge_group.commit.parent.sha'));
    if (parentShas.length >= 2) {
      const baseParentSha = parentShas[0]!;
      // 多親 merge 提交僅於 parent[0] 相符 expectedBase 且包含 prHeadSha 時才視作單筆已驗證；
      // 批次 merge-commit 佇列第 2 筆起 parent[0] 為前序佇列提交，若僅檢驗尾端 PR 會放行前序遭阻擋 PR，必須 fail closed 為 unverified。
      if (baseParentSha.startsWith(expectedBase) && parentShas.slice(1).includes(prHeadSha)) {
        return 'verified';
      }
      return 'unverified';
    }

    // 單親提交（單筆 squash 或多 commit rebase 合併佇列，後者頂端 c2' 之 parent 為前序 c1' 而非 base）統一交由權威 GraphQL mergeQueueEntry 核對 headCommit、PR headRefOid 與 baseCommit。
    const [owner, name] = repo.split('/');
    if (!owner || !name) throw new InputError('repository');
    const data = await this.postGraphql(MERGE_QUEUE_ENTRY_QUERY, { owner, name, pr: prNum }, authToken);
    const repoObj = object(data.repository, 'graphql.repository');
    if (repoObj.nameWithOwner !== undefined && !matchesRepoAscii(repoObj.nameWithOwner, repo)) {
      throw new OperationError('github');
    }
    const prObj = object(repoObj.pullRequest, 'graphql.pullRequest');
    if (prObj.number !== undefined && prObj.number !== prNum) {
      throw new OperationError('github');
    }
    if (prObj.mergeQueueEntry === null || prObj.mergeQueueEntry === undefined) {
      return 'superseded';
    }
    const entry = object(prObj.mergeQueueEntry, 'graphql.pullRequest.mergeQueueEntry');
    const entryHeadOid = sha(object(entry.headCommit, 'mergeQueueEntry.headCommit').oid, 'mergeQueueEntry.headCommit.oid');
    const entryBaseOid = sha(object(entry.baseCommit, 'mergeQueueEntry.baseCommit').oid, 'mergeQueueEntry.baseCommit.oid');
    const gqlPrHeadOid = sha(prObj.headRefOid, 'graphql.pullRequest.headRefOid');
    if (entryHeadOid !== mgSha || gqlPrHeadOid !== prHeadSha) {
      return 'superseded';
    }
    if (!entryBaseOid.startsWith(expectedBase)) {
      return 'superseded';
    }
    return 'verified';
  }

  public async listCombinedChecksForCommit(repoFullName: string, headSha: string, token: string): Promise<Check[]> {
    const repo = validateRepositoryPath('github', repoFullName);
    const targetSha = sha(headSha, 'headSha');
    const authToken = nonBlankString(token, 'token');
    const [checkRuns, commitStatuses] = await Promise.all([
      this.fetchCheckRunsForCommit(repo, targetSha, authToken),
      this.fetchCommitStatusesForCommit(repo, targetSha, authToken),
    ]);
    return [...checkRuns, ...commitStatuses];
  }

  private async fetchCheckRunsForCommit(repo: string, headSha: string, token: string): Promise<Check[]> {
    const checks: Check[] = [];
    const seenIds = new Set<string>();
    const totalState: { expectedTotal: number | null; sawWithoutTotal: boolean } = {
      expectedTotal: null,
      sawWithoutTotal: false,
    };
    for (let page = 1; page <= MAX_PAGINATION_PAGES; page++) {
      const wrap = object(
        await this.getRestJson(`/repos/${repo}/commits/${headSha}/check-runs?per_page=100&filter=latest&page=${page}`, token),
        'check_runs',
      );
      trackGitHubTotalCount(wrap, totalState);
      const rows = array(wrap.check_runs, 'check_runs.check_runs');
      for (const rawCr of rows) {
        const cr = object(rawCr, 'check_run');
        recordUniquePageRowId(seenIds, cr.id);
        // 對齊 src/github.ts:524，若回應帶有 head_sha 則必須與查詢之目標 commit 完全一致，防止快取錯置或異質 SHA 混入。
        if (
          cr.head_sha !== undefined
          && (typeof cr.head_sha !== 'string' || cr.head_sha.toLowerCase() !== headSha.toLowerCase())
        ) {
          throw new OperationError('github');
        }
        const appObj = isPlainObject(cr.app) ? cr.app : null;
        // 與 src/github.ts 對齊：缺少 app 或 app.id 非正安全整數時必須 fail closed 拋出 OperationError('github')。
        if (!appObj || typeof appObj.id !== 'number' || !Number.isSafeInteger(appObj.id) || appObj.id < 1) {
          throw new OperationError('github');
        }
        const appId = appObj.id;
        checks.push({
          name: nonBlankString(cr.name, 'check_run.name'),
          state: mapGitHubCheckConclusion(cr.status, cr.conclusion),
          appId,
        });
      }
      if (rows.length < 100) {
        if (totalState.expectedTotal !== null && checks.length < totalState.expectedTotal) {
          throw new OperationError('github');
        }
        return checks;
      }
    }
    throw new OperationError('github');
  }

  private async fetchCommitStatusesForCommit(repo: string, headSha: string, token: string): Promise<Check[]> {
    const checks: Check[] = [];
    const seenIds = new Set<string>();
    const totalState: { expectedTotal: number | null; sawWithoutTotal: boolean } = {
      expectedTotal: null,
      sawWithoutTotal: false,
    };
    for (let page = 1; page <= MAX_PAGINATION_PAGES; page++) {
      const wrap = object(
        await this.getRestJson(`/repos/${repo}/commits/${headSha}/status?per_page=100&page=${page}`, token),
        'commit_status',
      );
      if (
        wrap.sha !== undefined
        && (typeof wrap.sha !== 'string' || wrap.sha.toLowerCase() !== headSha.toLowerCase())
      ) {
        throw new OperationError('github');
      }
      trackGitHubTotalCount(wrap, totalState);
      const rows = array(wrap.statuses, 'commit_status.statuses');
      for (const rawSt of rows) {
        const st = object(rawSt, 'status');
        recordUniquePageRowId(seenIds, st.id);
        checks.push({
          name: nonBlankString(st.context, 'status.context'),
          state: mapGitHubStatusState(st.state),
          appId: null,
        });
      }
      if (rows.length < 100) {
        if (totalState.expectedTotal !== null && checks.length < totalState.expectedTotal) {
          throw new OperationError('github');
        }
        return checks;
      }
    }
    throw new OperationError('github');
  }
}

function trackGitHubTotalCount(
  wrap: Record<string, unknown>,
  state: { expectedTotal: number | null; sawWithoutTotal: boolean },
): void {
  // 嚴格驗證 GitHub 分頁回應之 total_count 型別與跨頁一致性；中途漂移、消失或遲到皆視為分頁競態並 fail closed。
  if (Object.hasOwn(wrap, 'total_count') && wrap.total_count !== undefined) {
    if (
      typeof wrap.total_count !== 'number'
      || !Number.isSafeInteger(wrap.total_count)
      || wrap.total_count < 0
    ) {
      throw new OperationError('github');
    }
    if (state.sawWithoutTotal || (state.expectedTotal !== null && wrap.total_count !== state.expectedTotal)) {
      throw new OperationError('github');
    }
    state.expectedTotal = wrap.total_count;
  } else if (state.expectedTotal !== null) {
    throw new OperationError('github');
  } else {
    state.sawWithoutTotal = true;
  }
}

function recordUniquePageRowId(seenIds: Set<string>, idVal: unknown): void {
  if (idVal === undefined || idVal === null) return;
  if (
    (typeof idVal !== 'number' || !Number.isSafeInteger(idVal) || idVal < 0)
    && (typeof idVal !== 'string' || !idVal.trim().length)
  ) {
    throw new OperationError('github');
  }
  const key = String(idVal);
  if (seenIds.has(key)) throw new OperationError('github');
  seenIds.add(key);
}

class GitHubAppForgeReader implements AsyncForgeReader {
  public readonly kind = 'github' as const;
  public readonly host: string;
  private readonly client: GitHubAppClient;
  private readonly token: string;

  constructor(client: GitHubAppClient, token: string) {
    this.host = client.host;
    this.client = client;
    this.token = nonBlankString(token, 'token');
  }

  public async readRevision(target: string, number: number): Promise<RevisionIdentity> {
    const repo = validateRepositoryPath('github', target);
    const prNumber = integer(number, 'number', 1);
    const pr = object(await this.client.getRestJson(`/repos/${repo}/pulls/${prNumber}`, this.token), 'pull');
    const headObj = object(pr.head, 'pr.head');
    const baseObj = object(pr.base, 'pr.base');
    const headSha = sha(headObj.sha, 'pr.head.sha');
    const baseSha = sha(baseObj.sha, 'pr.base.sha');
    if (headSha === UNKNOWN_COMMIT_SHA) throw new OperationError('github');

    let state: RevisionIdentity['state'];
    if (pr.merged === true) state = 'MERGED';
    else if (pr.state === 'open') state = 'OPEN';
    else if (pr.state === 'closed') state = 'CLOSED';
    else throw new OperationError('github');

    const headRepo = isPlainObject(headObj.repo) ? headObj.repo.full_name : null;
    const baseRepo = isPlainObject(baseObj.repo) ? baseObj.repo.full_name : null;
    const isCrossRepo = typeof headRepo !== 'string' || typeof baseRepo !== 'string' || headRepo.toLowerCase() !== baseRepo.toLowerCase();

    const mergeable = pr.mergeable === true ? 'MERGEABLE' : pr.mergeable === false ? 'CONFLICTING' : 'UNKNOWN';
    const mergeState = typeof pr.mergeable_state === 'string' && /^[A-Za-z_]+$/.test(pr.mergeable_state)
      ? pr.mergeable_state.toUpperCase()
      : 'UNKNOWN';

    return {
      state,
      draft: boolean(pr.draft, 'pr.draft'),
      head: headSha,
      headBranch: nonBlankString(headObj.ref, 'pr.head.ref'),
      base: baseSha,
      baseBranch: nonBlankString(baseObj.ref, 'pr.base.ref'),
      isCrossRepo,
      mergeable,
      mergeState,
      mergeCommit: typeof pr.merge_commit_sha === 'string' && /^[a-f0-9]{40}$/.test(pr.merge_commit_sha)
        ? pr.merge_commit_sha
        : null,
    };
  }

  private async fetchPaginatedRestArray(restPath: string, token: string, field: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    const seenIds = new Set<string>();
    const basePathname = restPath.split('?')[0] ?? restPath;
    const allowedRe = new RegExp(`^${escapeRegExp(basePathname)}(?:$|[?])`, 'i');
    const joiner = restPath.includes('?') ? '&' : '?';
    const seenPaths = new Set<string>();
    let nextPath: string | null = `${restPath}${joiner}per_page=100&page=1`;
    for (let page = 1; page <= MAX_PAGINATION_PAGES && nextPath !== null; page++) {
      if (seenPaths.has(nextPath)) throw new OperationError('github');
      seenPaths.add(nextPath);
      const { data, headers } = await this.client.getRestJsonWithHeaders(nextPath, token);
      const rows = array(data, field);
      for (const r of rows) {
        const item = object(r, `${field}.item`);
        recordUniquePageRowId(seenIds, item.id);
        out.push(item);
      }
      const linkNext = this.client.extractNextRestPath(headers.link, allowedRe);
      if (linkNext !== null) {
        if (rows.length === 0) throw new OperationError('github');
        nextPath = linkNext;
        continue;
      }
      if (rows.length < 100 || (typeof headers.link === 'string' && headers.link.trim().length > 0)) return out;
      nextPath = `${restPath}${joiner}per_page=100&page=${page + 1}`;
    }
    throw new OperationError('github');
  }

  private async fetchReviewThreadsGraphql(repo: string, prNumber: number, token: string): Promise<Thread[]> {
    // GitHub REST /pulls/{n}/comments 從不回傳 resolved 布林欄位，必須查詢 GraphQL reviewThreads 並對分頁截斷或錯誤 fail closed。
    const [owner, name] = repo.split('/');
    if (!owner || !name) throw new InputError('repository');
    const threads: Thread[] = [];
    const seenCursors = new Set<string>();
    const seenIds = new Set<string>();
    let cursor: string | null = null;

    for (let page = 1; page <= MAX_PAGINATION_PAGES; page++) {
      const variables: Record<string, unknown> = { owner, name, pr: prNumber, cursor };
      const data = await this.client.postGraphql(REVIEW_THREADS_QUERY, variables, token);
      const repoObj = object(data.repository, 'graphql.repository');
      if (repoObj.nameWithOwner !== undefined && !matchesRepoAscii(repoObj.nameWithOwner, repo)) {
        throw new OperationError('github');
      }
      const prObj = object(repoObj.pullRequest, 'graphql.pullRequest');
      if (prObj.number !== undefined && prObj.number !== prNumber) {
        throw new OperationError('github');
      }
      const conn = object(prObj.reviewThreads, 'graphql.reviewThreads');
      for (const rawNode of array(conn.nodes, 'graphql.reviewThreads.nodes')) {
        const node = object(rawNode, 'graphql.reviewThreads.node');
        const id = nonBlankString(node.id, 'thread.id');
        if (seenIds.has(id)) throw new OperationError('github');
        seenIds.add(id);
        const resolved = boolean(node.isResolved, 'thread.isResolved');
        const path = typeof node.path === 'string' && node.path.trim().length > 0 ? node.path : 'unknown';
        threads.push({ id, resolved, path });
      }
      const pageInfo = object(conn.pageInfo, 'graphql.reviewThreads.pageInfo');
      if (pageInfo.hasNextPage === false) {
        return threads;
      }
      if (
        pageInfo.hasNextPage !== true
        || typeof pageInfo.endCursor !== 'string'
        || !pageInfo.endCursor.trim().length
        || seenCursors.has(pageInfo.endCursor)
      ) {
        throw new OperationError('github');
      }
      cursor = pageInfo.endCursor;
      seenCursors.add(cursor);
    }
    throw new OperationError('github');
  }

  public async collectSnapshot(
    target: string,
    number: number,
    policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Promise<Snapshot> {
    const repo = validateRepositoryPath('github', target);
    const prNumber = integer(number, 'number', 1);
    // GitHubAppForgeReader 不支援歷史時點 asOfInstant；必須 fail closed 拒絕，避免將合併後即時狀態誤充歷史證據。
    if (opts.asOfInstant !== undefined) {
      throw new InputError('asOfInstant');
    }
    const pr = object(await this.client.getRestJson(`/repos/${repo}/pulls/${prNumber}`, this.token), 'pull');
    const rev1 = await this.readRevision(repo, prNumber);
    const author = extractGitHubUserLogin(pr.user, 'pr.user');

    const [
      reviewRows,
      checks,
      pullCommentRows,
      issueCommentRows,
      timelineRows,
      threads,
    ] = await Promise.all([
      this.fetchPaginatedRestArray(`/repos/${repo}/pulls/${prNumber}/reviews`, this.token, 'reviews'),
      this.client.listCombinedChecksForCommit(repo, rev1.head, this.token),
      this.fetchPaginatedRestArray(`/repos/${repo}/pulls/${prNumber}/comments`, this.token, 'pull_comments'),
      this.fetchPaginatedRestArray(`/repos/${repo}/issues/${prNumber}/comments`, this.token, 'issue_comments'),
      this.fetchPaginatedRestArray(`/repos/${repo}/issues/${prNumber}/events`, this.token, 'issue_events'),
      this.fetchReviewThreadsGraphql(repo, prNumber, this.token),
    ]);

    const inlineBotMode = policy !== null && isInlineCountReviewKind(policy.review.kind);
    // 依 pull_request_review_id 聚合行內審查評論數，確保 Gemini / CodeRabbit / Claude / Copilot 模式必須 0 則行內意見才可放行。
    const commentCounts = new Map<number, number>();
    for (const c of pullCommentRows) {
      const reviewId = c.pull_request_review_id;
      if (typeof reviewId === 'number' && Number.isSafeInteger(reviewId) && reviewId >= 1) {
        commentCounts.set(reviewId, (commentCounts.get(reviewId) ?? 0) + 1);
      } else if (inlineBotMode && policy !== null) {
        // 對齊 src/github.ts:365，缺少 pull_request_review_id 時若 user 為 null（已刪除帳號）或非合法 login，無法排除其原屬受信任 bot，必須直接 fail closed。
        const commentUser = isPlainObject(c.user) ? c.user.login : undefined;
        if (typeof commentUser !== 'string' || !ASCII_LOGIN_RE.test(commentUser)) {
          throw new OperationError('github');
        }
        if (policy.review.logins.includes(commentUser.toLowerCase())) {
          throw new OperationError('github');
        }
      }
    }

    const reviews: Review[] = [];
    for (const rev of reviewRows) {
      const state = nonBlankString(rev.state, 'review.state').toUpperCase();
      if (state === 'PENDING') continue;
      const hasValidId = typeof rev.id === 'number' && Number.isSafeInteger(rev.id) && rev.id >= 1;
      // 兩個不同的已刪除帳號皆會回傳 user: null；必須以 review.id 區隔為 ghost#review:<id>（GitHub DISMISSED 會原位更新同一 review.id），
      // 避免另一位已刪除帳號的留言／核准把前一位的 CHANGES_REQUESTED 覆蓋洗白，同時因不符 ASCII_LOGIN_RE 而絕不會誤計入信任核准。
      const login = rev.user === null
        ? `ghost#review:${integer(rev.id, 'review.id', 1)}`
        : extractGitHubUserLogin(rev.user, 'review.user');
      const commit = rev.commit_id === null ? UNKNOWN_COMMIT_SHA : sha(rev.commit_id, 'review.commit_id');
      const at = nonBlankString(rev.submitted_at, 'review.submitted_at');
      if (parseIsoInstant(at, { allowSubMsNonZero: true }) === null) throw new OperationError('github');
      if (!hasValidId && inlineBotMode && policy !== null && policy.review.logins.includes(login)) {
        throw new OperationError('github');
      }
      const inlineCommentCount = hasValidId ? (commentCounts.get(integer(rev.id, 'review.id', 1)) ?? 0) : 0;
      reviews.push({
        login,
        state,
        commit,
        body: typeof rev.body === 'string' ? rev.body : '',
        at,
        inlineCommentCount,
      });
    }

    // 同步解析頂層 PR issue comments（對齊 src/github.ts），使 Codex 摘要／配額耗盡／阻擋意見與其他 AI bot 失敗訊號能覆寫舊審查紀錄。
    if (policy !== null && policy.review.kind === 'codex') {
      const resolvedShortShas = new Map<string, string>();
      for (const comment of issueCommentRows) {
        // 已刪除帳號（user: null）映射為含 '#' 的合成識別，確保即使 policy.review.logins 誤列 'ghost' 也絕不會匹配已刪除帳號。
        const login = comment.user === null
          ? `ghost#issue-comment:${typeof comment.id === 'number' && Number.isSafeInteger(comment.id) ? comment.id : 'deleted'}`
          : extractGitHubUserLogin(comment.user, 'issue_comment.user');
        if (!policy.review.logins.includes(login) || typeof comment.body !== 'string') continue;
        const updatedInstant = parseOptionalInstant(comment.updated_at);
        const createdInstant = parseOptionalInstant(comment.created_at);
        const refInstant = updatedInstant ?? createdInstant;

        if (isCodexSummary(comment.body)) {
          if (refInstant === null) throw new OperationError('github');
          const summary = completedCodexSummary(comment.body);
          const isFutureSkewed = summary !== null && Date.parse(summary.at) > refInstant + 86_400_000;
          if (summary && !isFutureSkewed) {
            if (summary.sha === rev1.head) {
              reviews.push({
                login,
                state: 'COMMENTED',
                commit: rev1.head,
                body: comment.body,
                at: summary.at,
                inlineCommentCount: 0,
              });
            }
            continue;
          }
          const invalidBody = isFutureSkewed
            ? '<!-- codex-pull-request-review-summary -->\ninvalid-future-timestamp'
            : comment.body;
          reviews.push({
            login,
            state: 'COMMENTED',
            commit: rev1.head,
            body: invalidBody,
            at: new Date(refInstant).toISOString(),
            inlineCommentCount: 0,
          });
          continue;
        }

        const strippedBody = comment.body.replace(INVISIBLE_STRIP_RE, '');
        if (CODEX_ISSUE_FAILURE_RE.test(strippedBody)) {
          if (refInstant === null) throw new OperationError('github');
          reviews.push({
            login,
            state: 'COMMENTED',
            commit: rev1.head,
            body: `<!-- codex-pull-request-review-summary -->\n${comment.body}`,
            at: new Date(refInstant).toISOString(),
            inlineCommentCount: 0,
          });
          continue;
        }

        const shortSha = reviewedCommit(comment.body);
        if (!shortSha || !rev1.head.startsWith(shortSha)) continue;
        if (createdInstant === null) throw new OperationError('github');
        if (!resolvedShortShas.has(shortSha)) {
          const commitObj = object(await this.client.getRestJson(`/repos/${repo}/commits/${shortSha}`, this.token), 'commit');
          resolvedShortShas.set(shortSha, sha(commitObj.sha, 'commit.sha'));
        }
        if (resolvedShortShas.get(shortSha) === rev1.head) {
          reviews.push({
            login,
            state: 'COMMENTED',
            commit: rev1.head,
            body: comment.body,
            at: new Date(createdInstant).toISOString(),
            inlineCommentCount: 0,
          });
        }
      }
    } else if (inlineBotMode && policy !== null) {
      for (const comment of issueCommentRows) {
        // 已刪除帳號（user: null）映射為含 '#' 的合成識別，確保即使 policy.review.logins 誤列 'ghost' 也絕不會匹配已刪除帳號。
        const login = comment.user === null
          ? `ghost#issue-comment:${typeof comment.id === 'number' && Number.isSafeInteger(comment.id) ? comment.id : 'deleted'}`
          : extractGitHubUserLogin(comment.user, 'issue_comment.user');
        if (!policy.review.logins.includes(login) || typeof comment.body !== 'string') continue;
        if (!isBotFailureForKind(policy.review.kind, comment.body)) continue;
        const updatedInstant = parseOptionalInstant(comment.updated_at);
        const createdInstant = parseOptionalInstant(comment.created_at);
        const refInstant = updatedInstant ?? createdInstant;
        if (refInstant === null) throw new OperationError('github');
        reviews.push({
          login,
          state: 'COMMENTED',
          commit: rev1.head,
          body: comment.body,
          at: new Date(refInstant).toISOString(),
          inlineCommentCount: 0,
        });
      }
    }

    let lastBaseChange: string | null = null;
    for (const ev of timelineRows) {
      if (ev.event === 'base_ref_changed') {
        const at = nonBlankString(ev.created_at, 'issue_event.created_at');
        const ms = parseIsoInstant(at, { allowSubMsNonZero: true });
        if (ms === null) throw new OperationError('github');
        if (lastBaseChange === null || ms > (parseIsoInstant(lastBaseChange, { allowSubMsNonZero: true }) ?? 0)) {
          lastBaseChange = at;
        }
      }
    }

    const dependents: number[] = [];
    if (opts.includeDependents && !rev1.isCrossRepo) {
      const depRows = await this.fetchPaginatedRestArray(
        `/repos/${repo}/pulls?state=open&base=${encodeURIComponent(rev1.headBranch)}`,
        this.token,
        'dependents',
      );
      for (const dep of depRows) {
        const depNum = integer(dep.number, 'dep.number', 1);
        if (depNum === prNumber) continue;
        if (isPlainObject(dep.base) && typeof dep.base.ref === 'string' && dep.base.ref !== rev1.headBranch) {
          continue;
        }
        dependents.push(depNum);
      }
    }

    const rev2 = await this.readRevision(repo, prNumber);
    if (
      rev2.head !== rev1.head
      || rev2.base !== rev1.base
      || rev2.baseBranch !== rev1.baseBranch
      || rev2.state !== rev1.state
      || rev2.draft !== rev1.draft
      || rev2.mergeable !== rev1.mergeable
      || rev2.mergeState !== rev1.mergeState
      || rev2.headBranch !== rev1.headBranch
      || rev2.isCrossRepo !== rev1.isCrossRepo
    ) {
      throw new OperationError('changed');
    }

    return {
      schemaVersion: 1,
      repository: repo,
      number: prNumber,
      author,
      state: rev1.state,
      draft: rev1.draft,
      head: rev1.head,
      headBranch: rev1.headBranch,
      base: rev1.base,
      baseBranch: rev1.baseBranch,
      mergeable: rev1.mergeable,
      mergeState: rev1.mergeState,
      lastBaseChange,
      checks,
      reviews,
      threads,
      dependents,
    };
  }
}
