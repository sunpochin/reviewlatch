// 檔案用途：實作最小權限 GitHub App JWT 簽章、單一儲存庫安裝權杖交換、Check Run POST/PATCH 發佈與唯讀快照蒐集；所在層：伺服器端閘門層（不匯入至 src/index.ts）；主要關聯：src/adapters/contract.ts、src/adapters/http.ts、src/server/app.ts、src/gate.ts。
import { createSign } from 'node:crypto';
import {
  normalizeAllowedHost,
  validateRepositoryPath,
  type AsyncForgeReader,
  type RevisionIdentity,
  type SnapshotCollectOptions,
} from '../adapters/contract.ts';
import { StrictHttpClient, type HttpResponse } from '../adapters/http.ts';
import type { Decision } from '../gate.ts';
import { OperationError } from '../github.ts';
import {
  array,
  ASCII_LOGIN_RE,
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
  if (typeof rawConclusion === 'string' && /^[A-Za-z_]+$/.test(rawConclusion)) {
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

export class GitHubAppClient {
  public readonly host: string;
  public readonly appId: number;
  private readonly privateKeyPem: string;
  private readonly transport: GitHubAppApiTransport;
  private readonly isApiSubdomain: boolean;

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

    if (options.transport) {
      this.transport = options.transport;
    } else {
      const apiHost = this.isApiSubdomain ? 'api.github.com' : this.host;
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

  private async requestJson(
    method: 'GET' | 'POST' | 'PATCH',
    restPath: string,
    bearerToken: string,
    body?: unknown,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${bearerToken}`,
      'User-Agent': 'ReviewLatch-Gate-App/0.3.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.transport({
      method,
      path: this.apiPath(restPath),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new OperationError('github');
    }
    try {
      return parseStrictJson(res.body, 'github.api');
    } catch {
      throw new OperationError('github');
    }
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

  public async fetchDefaultBranchPolicy(repoFullName: string, token: string): Promise<Policy> {
    const repo = validateRepositoryPath('github', repoFullName);
    const repoMeta = object(await this.requestJson('GET', `/repos/${repo}`, token), 'repo');
    const defaultBranch = nonBlankString(repoMeta.default_branch, 'repo.default_branch');
    // 政策檔必須嚴格從預設分支讀取，絕不可從不受信任的 PR head 分支讀取。
    const contentObj = object(
      await this.requestJson(
        'GET',
        `/repos/${repo}/contents/reviewlatch.json?ref=${encodeURIComponent(defaultBranch)}`,
        token,
      ),
      'policy.content',
    );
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
    failureSummary?: string;
  }): Promise<void> {
    const repo = validateRepositoryPath('github', input.repo);
    const checkRunId = integer(input.checkRunId, 'checkRunId', 1);
    const out = input.decision
      ? summarizeDecision(input.decision)
      : {
          title: 'ReviewLatch gate failed closed',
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
    const rows = array(await this.requestJson('GET', `/repos/${repo}/commits/${targetSha}/pulls`, token), 'commit.pulls');
    const numbers: number[] = [];
    for (const rawPr of rows) {
      const pr = object(rawPr, 'pr');
      if (pr.state === 'open') {
        numbers.push(integer(pr.number, 'pr.number', 1));
      }
    }
    return numbers;
  }

  public async listRecentOpenPulls(repoFullName: string, token: string, perPage = 30): Promise<Array<{ number: number; headSha: string }>> {
    const repo = validateRepositoryPath('github', repoFullName);
    const limit = integer(perPage, 'perPage', 1);
    const rows = array(
      await this.requestJson('GET', `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${limit}`, token),
      'pulls',
    );
    const result: Array<{ number: number; headSha: string }> = [];
    for (const rawPr of rows) {
      const pr = object(rawPr, 'pr');
      const head = object(pr.head, 'pr.head');
      result.push({
        number: integer(pr.number, 'pr.number', 1),
        headSha: sha(head.sha, 'pr.head.sha'),
      });
    }
    return result;
  }

  public async listRecentDeliveries(): Promise<Array<{ id: number; statusCode: number; deliveredAtMs: number }>> {
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    const rows = array(await this.requestJson('GET', '/app/hook/deliveries?per_page=50', jwt), 'deliveries');
    const out: Array<{ id: number; statusCode: number; deliveredAtMs: number }> = [];
    for (const rawRow of rows) {
      const row = object(rawRow, 'delivery');
      const id = integer(row.id, 'delivery.id', 1);
      const statusCode = integer(row.status_code, 'delivery.status_code', 0);
      const deliveredAt = nonBlankString(row.delivered_at, 'delivery.delivered_at');
      const deliveredAtMs = parseIsoInstant(deliveredAt, { allowSubMsNonZero: true });
      if (deliveredAtMs === null) throw new OperationError('github');
      out.push({ id, statusCode, deliveredAtMs });
    }
    return out;
  }

  public async redeliverAppDelivery(deliveryNumericId: number): Promise<void> {
    const id = integer(deliveryNumericId, 'deliveryNumericId', 1);
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    await this.requestJson('POST', `/app/hook/deliveries/${id}/attempts`, jwt, {});
  }

  public createReadOnlyForgeReader(token: string): AsyncForgeReader {
    // 只回傳唯讀 AsyncForgeReader，型別上完全不暴露 mergeHeadLocked，落實 Gate-Only 最小權限原則。
    return new GitHubAppForgeReader(this, token);
  }

  public async getRestJson(restPath: string, token: string): Promise<unknown> {
    return await this.requestJson('GET', restPath, token);
  }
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
    const joiner = restPath.includes('?') ? '&' : '?';
    for (let page = 1; page <= 100; page++) {
      const rows = array(await this.client.getRestJson(`${restPath}${joiner}per_page=100&page=${page}`, token), field);
      for (const r of rows) out.push(object(r, `${field}.item`));
      if (rows.length < 100) return out;
    }
    throw new OperationError('github');
  }

  private async fetchCheckRuns(repo: string, headSha: string, token: string): Promise<Check[]> {
    const checks: Check[] = [];
    for (let page = 1; page <= 100; page++) {
      const wrap = object(
        await this.client.getRestJson(`/repos/${repo}/commits/${headSha}/check-runs?per_page=100&filter=latest&page=${page}`, token),
        'check_runs',
      );
      const totalCount = typeof wrap.total_count === 'number' ? integer(wrap.total_count, 'check_runs.total_count', 0) : null;
      const rows = array(wrap.check_runs, 'check_runs.check_runs');
      for (const rawCr of rows) {
        const cr = object(rawCr, 'check_run');
        const appObj = isPlainObject(cr.app) ? cr.app : null;
        const appId = appObj && typeof appObj.id === 'number' ? integer(appObj.id, 'check_run.app.id', 1) : null;
        checks.push({
          name: nonBlankString(cr.name, 'check_run.name'),
          state: mapGitHubCheckConclusion(cr.status, cr.conclusion),
          appId,
        });
      }
      if (rows.length < 100) {
        if (totalCount !== null && checks.length < totalCount) throw new OperationError('github');
        return checks;
      }
    }
    throw new OperationError('github');
  }

  private async fetchCommitStatuses(repo: string, headSha: string, token: string): Promise<Check[]> {
    const checks: Check[] = [];
    for (let page = 1; page <= 100; page++) {
      const wrap = object(
        await this.client.getRestJson(`/repos/${repo}/commits/${headSha}/status?per_page=100&page=${page}`, token),
        'commit_status',
      );
      const totalCount = typeof wrap.total_count === 'number' ? integer(wrap.total_count, 'commit_status.total_count', 0) : null;
      const rows = array(wrap.statuses, 'commit_status.statuses');
      for (const rawSt of rows) {
        const st = object(rawSt, 'status');
        checks.push({
          name: nonBlankString(st.context, 'status.context'),
          state: mapGitHubStatusState(st.state),
          appId: null,
        });
      }
      if (rows.length < 100) {
        if (totalCount !== null && checks.length < totalCount) throw new OperationError('github');
        return checks;
      }
    }
    throw new OperationError('github');
  }

  public async collectSnapshot(
    target: string,
    number: number,
    _policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Promise<Snapshot> {
    const repo = validateRepositoryPath('github', target);
    const prNumber = integer(number, 'number', 1);
    const pr = object(await this.client.getRestJson(`/repos/${repo}/pulls/${prNumber}`, this.token), 'pull');
    const rev1 = await this.readRevision(repo, prNumber);
    const userObj = object(pr.user, 'pr.user');
    const author = nonBlankString(userObj.login, 'pr.user.login');
    if (!ASCII_LOGIN_RE.test(author)) throw new OperationError('github');

    const [reviewRows, checkRuns, commitStatuses, commentRows, timelineRows] = await Promise.all([
      this.fetchPaginatedRestArray(`/repos/${repo}/pulls/${prNumber}/reviews`, this.token, 'reviews'),
      this.fetchCheckRuns(repo, rev1.head, this.token),
      this.fetchCommitStatuses(repo, rev1.head, this.token),
      this.fetchPaginatedRestArray(`/repos/${repo}/pulls/${prNumber}/comments`, this.token, 'pull_comments'),
      this.fetchPaginatedRestArray(`/repos/${repo}/issues/${prNumber}/events`, this.token, 'issue_events'),
    ]);

    const checks: Check[] = [...checkRuns, ...commitStatuses];
    const reviews: Review[] = [];
    for (const rev of reviewRows) {
      const rUser = object(rev.user, 'review.user');
      const login = nonBlankString(rUser.login, 'review.user.login');
      if (!ASCII_LOGIN_RE.test(login)) throw new OperationError('github');
      const state = nonBlankString(rev.state, 'review.state').toUpperCase();
      if (state === 'PENDING') continue;
      const commit = rev.commit_id === null ? UNKNOWN_COMMIT_SHA : sha(rev.commit_id, 'review.commit_id');
      const at = nonBlankString(rev.submitted_at, 'review.submitted_at');
      if (parseIsoInstant(at, { allowSubMsNonZero: true }) === null) throw new OperationError('github');
      reviews.push({
        login: login.toLowerCase(),
        state,
        commit,
        body: typeof rev.body === 'string' ? rev.body : '',
        at,
      });
    }

    const threads: Thread[] = [];
    for (const c of commentRows) {
      if (typeof c.resolved === 'boolean') {
        threads.push({
          id: String(integer(c.id, 'pull_comment.id', 1)),
          resolved: c.resolved,
          path: typeof c.path === 'string' && c.path.length ? c.path : 'unknown',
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
        if (depNum !== prNumber) dependents.push(depNum);
      }
    }

    const rev2 = await this.readRevision(repo, prNumber);
    if (rev2.head !== rev1.head || rev2.base !== rev1.base || rev2.baseBranch !== rev1.baseBranch) {
      throw new OperationError('changed');
    }

    return {
      schemaVersion: 1,
      repository: repo,
      number: prNumber,
      author: author.toLowerCase(),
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
