// 檔案用途：提供 Gitea REST v1 唯讀證據蒐集（AsyncForgeReader）與 head_commit_id 鎖定合併（AsyncForgeAdapter）；所在層：平台配接器層（不匯入至 src/index.ts）；主要關聯：src/adapters/contract.ts、src/adapters/http.ts、docs/rfc-gitlab-gitea-adapter.md。
import {
  ForgeContractError,
  normalizeAllowedHost,
  validateRepositoryPath,
  type AsyncForgeAdapter,
  type AsyncForgeReader,
  type MergeHeadLockedResult,
  type RevisionIdentity,
  type SnapshotCollectOptions,
} from './contract.ts';

export { ForgeContractError };
import { StrictHttpClient, type HttpResponse } from './http.ts';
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
import type { Policy } from '../policy.ts';

export type GiteaTransportFn = (input: {
  method: 'GET' | 'POST';
  path: string;
  body?: string;
}) => Promise<HttpResponse>;

export type GiteaReaderOptions = {
  readonly host: string;
  readonly allowedHosts: readonly string[];
  readonly token?: string;
  readonly httpClient?: StrictHttpClient;
  readonly transport?: GiteaTransportFn;
  // 僅允許於受信任本機 Docker／整合測試顯式啟用 127.0.0.1 迴路連接埠。
  readonly testLoopbackPort?: number;
};

const MAX_PAGES = 100;
const PAGE_LIMIT = 50;

function mapGiteaReviewState(raw: unknown): string {
  if (typeof raw !== 'string') throw new OperationError('github');
  switch (raw.toUpperCase()) {
    case 'APPROVED':
      return 'APPROVED';
    case 'REQUEST_CHANGES':
      return 'CHANGES_REQUESTED';
    case 'COMMENT':
    case 'COMMENTED':
      return 'COMMENTED';
    case 'DISMISSED':
      return 'DISMISSED';
    case 'PENDING':
      return 'PENDING';
    default:
      throw new OperationError('github');
  }
}

function dedupGiteaStatuses(statusRows: readonly Record<string, unknown>[]): Check[] {
  // Gitea /commits/{sha}/statuses（複數）回傳該提交的所有歷史狀態紀錄而非僅保留各 context 最新值；
  // 必須依時間戳（created_at / updated_at）與遞增 id 去重，避免正常的 pending -> success 永久卡在 checkFailed，
  // 若同 context 同時存在不同狀態且無法明確判定先後順序，則 fail closed 標記為 FAILURE。
  const byContext = new Map<
    string,
    { state: string; instant: number | null; id: number | null; conflicted: boolean }
  >();
  for (const s of statusRows) {
    const context = nonBlankString(s.context, 'status.context');
    const state = mapGiteaCommitStatus(s.status);
    const id = s.id === undefined || s.id === null ? null : integer(s.id, 'status.id', 1);
    const rawTime = s.created_at ?? s.updated_at;
    const hasTime = rawTime !== undefined && rawTime !== null;
    const instant = hasTime
      ? (typeof rawTime === 'string' ? parseIsoInstant(rawTime, { allowSubMsNonZero: true }) : null)
      : null;
    if (hasTime && instant === null) {
      throw new OperationError('github');
    }

    const prev = byContext.get(context);
    if (!prev) {
      byContext.set(context, { state, instant, id, conflicted: false });
      continue;
    }

    if (prev.instant !== null && instant !== null) {
      if (instant > prev.instant) {
        byContext.set(context, { state, instant, id, conflicted: false });
      } else if (instant === prev.instant) {
        if (id !== null && prev.id !== null) {
          if (id > prev.id) {
            byContext.set(context, { state, instant, id, conflicted: false });
          } else if (id === prev.id && state !== prev.state) {
            byContext.set(context, { state: 'FAILURE', instant, id, conflicted: true });
          }
        } else if (state !== prev.state) {
          byContext.set(context, { state: 'FAILURE', instant, id: prev.id ?? id, conflicted: true });
        }
      }
      continue;
    }

    if (prev.instant === null && instant === null) {
      if (id !== null && prev.id !== null) {
        if (id > prev.id) {
          byContext.set(context, { state, instant: null, id, conflicted: false });
        } else if (id === prev.id && state !== prev.state) {
          byContext.set(context, { state: 'FAILURE', instant: null, id, conflicted: true });
        }
      } else if (state !== prev.state) {
        // 缺少時間戳與可比較 id 且狀態互相矛盾時一律 fail closed。
        byContext.set(context, { state: 'FAILURE', instant: null, id: prev.id ?? id, conflicted: true });
      }
      continue;
    }

    // 一筆有時間戳、另一筆缺少時間戳且無法確認先後順序時，採 fail closed 視為衝突 FAILURE。
    if (state !== prev.state || prev.conflicted) {
      byContext.set(context, { state: 'FAILURE', instant: prev.instant ?? instant, id: prev.id ?? id, conflicted: true });
    }
  }
  return [...byContext.entries()].map(([name, info]) => ({
    name,
    state: info.conflicted ? 'FAILURE' : info.state,
    appId: null,
  }));
}

function mapGiteaCommitStatus(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z_]+$/.test(raw)) {
    throw new OperationError('github');
  }
  const lower = raw.toLowerCase();
  if (lower === 'success') return 'SUCCESS';
  if (lower === 'pending') return 'PENDING';
  return lower.toUpperCase();
}

function assertGiteaUrlOrigin(rawUrl: unknown, expectedOrigin: string, expectedRepo: string): void {
  if (typeof rawUrl !== 'string' || !rawUrl.length) throw new OperationError('github');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OperationError('github');
  }
  const expected = new URL(expectedOrigin);
  if (parsed.protocol !== expected.protocol || parsed.host.toLowerCase() !== expected.host.toLowerCase()) {
    throw new OperationError('changed');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
  const cleanRepo = `/${expectedRepo.toLowerCase()}`;
  if (cleanPath !== cleanRepo && !cleanPath.startsWith(`${cleanRepo}/`)) {
    throw new OperationError('changed');
  }
}

function assertAsciiLogin(raw: unknown, field: string): string {
  const login = nonBlankString(raw, field);
  if (!ASCII_LOGIN_RE.test(login)) throw new OperationError('github');
  return login.toLowerCase();
}

export class GiteaForgeReader implements AsyncForgeReader {
  public readonly kind = 'gitea' as const;
  public readonly host: string;
  protected readonly transport: GiteaTransportFn;
  protected readonly expectedOrigin: string;
  private readonly testLoopbackPort?: number;

  constructor(options: GiteaReaderOptions) {
    // Gitea 無預設公有 SaaS 主機，必須顯式傳入 allowedHosts 且通過嚴格驗證。
    this.host = normalizeAllowedHost(options.host, options.allowedHosts);
    this.testLoopbackPort = options.testLoopbackPort;
    this.expectedOrigin = options.testLoopbackPort
      ? `http://127.0.0.1:${options.testLoopbackPort}`
      : `https://${this.host}`;

    if (options.transport) {
      this.transport = options.transport;
    } else {
      const client = options.httpClient ?? new StrictHttpClient({
        allowedHosts: options.allowedHosts,
        allowInsecureTestLoopback: options.testLoopbackPort !== undefined,
      });
      const token = options.token;
      this.transport = async (req) => {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (token) headers.Authorization = `token ${token}`;
        if (req.body !== undefined) headers['Content-Type'] = 'application/json';
        return await client.request({
          host: this.testLoopbackPort ? '127.0.0.1' : this.host,
          port: this.testLoopbackPort,
          path: req.path,
          method: req.method,
          headers,
          body: req.body,
        });
      };
    }
  }

  protected async requestJson(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; data: unknown; headers: Readonly<Record<string, string>> }> {
    const res = await this.transport({
      method,
      path,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new OperationError('github');
    }
    if (!res.body.trim().length) {
      return { status: res.status, data: null, headers: res.headers };
    }
    try {
      return { status: res.status, data: parseStrictJson(res.body, 'gitea'), headers: res.headers };
    } catch {
      throw new OperationError('github');
    }
  }

  protected async fetchPaginated(basePath: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    const seenIds = new Set<string>();
    const joiner = basePath.includes('?') ? '&' : '?';
    let expectedTotal: number | null = null;
    let sawWithoutTotal = false;

    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data, headers } = await this.requestJson('GET', `${basePath}${joiner}limit=${PAGE_LIMIT}&page=${page}`);
      const totalRaw = headers['x-total-count'];
      if (totalRaw !== undefined) {
        if (!/^\d+$/.test(totalRaw.trim())) throw new OperationError('github');
        const nextTotal = Number(totalRaw.trim());
        if (!Number.isSafeInteger(nextTotal)) throw new OperationError('github');
        // 分頁讀取中途若 X-Total-Count 漂移或首頁省略後中途突然出現（併發增刪導致頁偏移滑動漏讀），必須立即拋出 ForgeContractError fail closed。
        if (sawWithoutTotal || (expectedTotal !== null && nextTotal !== expectedTotal)) {
          throw new ForgeContractError('gitea', 'x-total-count.drift');
        }
        expectedTotal = nextTotal;
      } else if (expectedTotal !== null) {
        throw new ForgeContractError('gitea', 'x-total-count.drift');
      } else {
        sawWithoutTotal = true;
      }
      const rows = array(data, 'pages');
      for (const rawRow of rows) {
        const row = object(rawRow, 'item');
        if (row.id !== undefined && row.id !== null) {
          const key = String(row.id);
          if (seenIds.has(key)) throw new OperationError('github');
          seenIds.add(key);
        }
        items.push(row);
      }

      if (expectedTotal !== null) {
        if (items.length >= expectedTotal) break;
        if (rows.length === 0) throw new OperationError('github');
      } else if (rows.length < PAGE_LIMIT) {
        break;
      }
      if (page === MAX_PAGES) {
        throw new OperationError('github');
      }
    }
    if (expectedTotal !== null && items.length < expectedTotal) {
      throw new OperationError('github');
    }
    return items;
  }

  private async fetchPr(repoPath: string, number: number): Promise<{ repo: string; pr: Record<string, unknown> }> {
    const repo = validateRepositoryPath('gitea', repoPath);
    const prNumber = integer(number, 'number');
    const { data: rawPr } = await this.requestJson('GET', `/api/v1/repos/${repo}/pulls/${prNumber}`);
    const pr = object(rawPr, 'pull');
    if (pr.number !== prNumber) throw new OperationError('github');
    const baseObj = object(pr.base, 'pr.base');
    const baseRepo = object(baseObj.repo, 'pr.base.repo');
    const fullName = nonBlankString(baseRepo.full_name, 'pr.base.repo.full_name');
    if (fullName.toLowerCase() !== repo.toLowerCase()) throw new OperationError('changed');
    assertGiteaUrlOrigin(baseRepo.html_url, this.expectedOrigin, repo);
    assertGiteaUrlOrigin(pr.html_url, this.expectedOrigin, repo);
    return { repo, pr };
  }

  public async readRevision(target: string, number: number): Promise<RevisionIdentity> {
    const { pr } = await this.fetchPr(target, number);
    const headObj = object(pr.head, 'pr.head');
    const baseObj = object(pr.base, 'pr.base');
    const headSha = sha(headObj.sha, 'pr.head.sha');
    const baseSha = sha(baseObj.sha, 'pr.base.sha');
    if (headSha === UNKNOWN_COMMIT_SHA) throw new OperationError('github');

    const merged = boolean(pr.merged, 'pr.merged');
    let state: RevisionIdentity['state'];
    if (merged) state = 'MERGED';
    else if (pr.state === 'open') state = 'OPEN';
    else if (pr.state === 'closed') state = 'CLOSED';
    else throw new OperationError('github');

    const title = typeof pr.title === 'string' ? pr.title : '';
    // Gitea 1.24+ 原生回傳布林 pr.draft；一旦欄位存在就必須嚴格為 boolean（拒絕 "true"/1/null 退回標題正則而誤放行草稿），僅在舊版完全省略欄位時回退檢查 WIP: 前綴。
    const draft = pr.draft !== undefined ? boolean(pr.draft, 'pr.draft') : /^WIP:/i.test(title);
    const headRepoId = headObj.repo_id;
    const baseRepoId = baseObj.repo_id;
    const isCrossRepo = typeof headRepoId !== 'number' || typeof baseRepoId !== 'number' || headRepoId !== baseRepoId;

    const mergeable = pr.mergeable === true ? 'MERGEABLE' : pr.mergeable === false ? 'CONFLICTING' : 'UNKNOWN';
    // Gitea 沒有原生 GitHub mergeStateStatus，依 RFC #22 不可單從 mergeable: true 偽造 'CLEAN'，預設保持 UNKNOWN 交由策略或審查模式評估。
    const mergeState = 'UNKNOWN';
    const mergeCommit = typeof pr.merge_commit_sha === 'string' && /^[a-f0-9]{40}$/.test(pr.merge_commit_sha)
      ? pr.merge_commit_sha
      : null;

    return {
      state,
      draft,
      head: headSha,
      headBranch: nonBlankString(headObj.ref, 'pr.head.ref'),
      base: baseSha,
      baseBranch: nonBlankString(baseObj.ref, 'pr.base.ref'),
      isCrossRepo,
      mergeable,
      mergeState,
      mergeCommit,
    };
  }

  public async collectSnapshot(
    target: string,
    number: number,
    _policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Promise<Snapshot> {
    const repo = validateRepositoryPath('gitea', target);
    const prNumber = integer(number, 'number');
    const { pr } = await this.fetchPr(repo, prNumber);
    const rev1 = await this.readRevision(repo, prNumber);

    const userObj = object(pr.user, 'pr.user');
    const author = assertAsciiLogin(userObj.login, 'pr.user.login');

    const [reviewRows, statusRows, timelineRows] = await Promise.all([
      this.fetchPaginated(`/api/v1/repos/${repo}/pulls/${prNumber}/reviews`),
      this.fetchPaginated(`/api/v1/repos/${repo}/commits/${rev1.head}/statuses`),
      this.fetchPaginated(`/api/v1/repos/${repo}/issues/${prNumber}/timeline`),
    ]);

    const commentRows: Record<string, unknown>[] = [];
    const perReviewCommentCounts = new Map<number, number>();
    for (const r of reviewRows) {
      // 缺漏或畸形的 review.id / comments_count 一律 fail closed，禁止靜默跳過行內評論抓取。
      if (typeof r.id !== 'number' || !Number.isSafeInteger(r.id) || r.id < 1) {
        throw new ForgeContractError('gitea', 'review.id');
      }
      if (typeof r.comments_count !== 'number' || !Number.isSafeInteger(r.comments_count) || r.comments_count < 0) {
        throw new ForgeContractError('gitea', 'review.comments_count');
      }
      if (r.comments_count > 0) {
        const perReviewComments = await this.fetchPaginated(
          `/api/v1/repos/${repo}/pulls/${prNumber}/reviews/${r.id}/comments`,
        );
        if (perReviewComments.length < r.comments_count) {
          throw new ForgeContractError('gitea', 'review.comments_count.shortfall');
        }
        perReviewCommentCounts.set(r.id, perReviewComments.length);
        commentRows.push(...perReviewComments);
      } else {
        perReviewCommentCounts.set(r.id, 0);
      }
    }

    const reviews: Review[] = [];
    for (const r of reviewRows) {
      const mapped = mapGiteaReviewState(r.state);
      if (mapped === 'PENDING') continue;
      const reviewId = integer(r.id, 'review.id', 1);
      const rUser = object(r.user, 'review.user');
      const login = assertAsciiLogin(rUser.login, 'review.user.login');
      const at = nonBlankString(r.submitted_at, 'review.submitted_at');
      if (parseIsoInstant(at, { allowSubMsNonZero: true }) === null) throw new OperationError('github');
      // Gitea PullReview.stale 必為明確布林值；缺漏或非布林型別（如 "true"/1/null）一律以契約錯誤 fail closed，避免過期核准被當成覆蓋最新 HEAD。
      if (typeof r.stale !== 'boolean') {
        throw new ForgeContractError('gitea', 'review.stale');
      }
      // 嚴格保留 null -> UNKNOWN_COMMIT_SHA 與 stale === true 無法覆蓋目前 head 的規則，且絕不丟棄 REQUEST_CHANGES。
      let commit: string;
      if (r.commit_id === null) {
        commit = UNKNOWN_COMMIT_SHA;
      } else {
        const parsedSha = sha(r.commit_id, 'review.commit_id');
        commit = r.stale === true && mapped !== 'CHANGES_REQUESTED' ? UNKNOWN_COMMIT_SHA : parsedSha;
      }
      const body = typeof r.body === 'string' ? r.body : '';
      reviews.push({
        login,
        state: mapped,
        commit,
        body,
        at,
        inlineCommentCount: perReviewCommentCounts.get(reviewId) ?? 0,
      });
    }

    const checks: Check[] = dedupGiteaStatuses(statusRows);

    const threads: Thread[] = [];
    for (const c of commentRows) {
      const commentId = String(integer(c.id, 'comment.id'));
      const commentPath = typeof c.path === 'string' && c.path.length ? c.path : 'unknown';
      // Gitea 評論若含明確布林 resolved 則直接映射；缺少布林 resolved 欄位時一律預設 false（未結案 fail closed）。
      if (typeof c.resolved === 'boolean') {
        threads.push({
          id: commentId,
          resolved: c.resolved,
          path: commentPath,
        });
      } else {
        threads.push({
          id: commentId,
          resolved: false,
          path: commentPath,
        });
      }
    }

    let lastBaseChange: string | null = null;
    for (const ev of timelineRows) {
      if (ev.type === 'change_target_branch') {
        const at = nonBlankString(ev.created_at, 'timeline.created_at');
        const ms = parseIsoInstant(at, { allowSubMsNonZero: true });
        if (ms === null) throw new OperationError('github');
        if (lastBaseChange === null || ms > (parseIsoInstant(lastBaseChange, { allowSubMsNonZero: true }) ?? 0)) {
          lastBaseChange = at;
        }
      }
    }

    const dependents: number[] = [];
    if (opts.includeDependents && !rev1.isCrossRepo) {
      const openPrs = await this.fetchPaginated(`/api/v1/repos/${repo}/pulls?state=open`);
      for (const candidate of openPrs) {
        const candNum = integer(candidate.number, 'candidate.number');
        const candBase = isPlainObject(candidate.base) ? candidate.base.ref : undefined;
        if (candNum !== prNumber && candBase === rev1.headBranch) {
          dependents.push(candNum);
        }
      }
    }

    // 雙次讀取完整版本狀態（含草稿、可合併性與跨倉屬性），攔截證據蒐集期間的任何狀態翻轉。
    const rev2 = await this.readRevision(repo, prNumber);
    if (
      rev2.head !== rev1.head
      || rev2.base !== rev1.base
      || rev2.headBranch !== rev1.headBranch
      || rev2.baseBranch !== rev1.baseBranch
      || rev2.state !== rev1.state
      || rev2.draft !== rev1.draft
      || rev2.mergeable !== rev1.mergeable
      || rev2.mergeState !== rev1.mergeState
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

export class GiteaForgeAdapter extends GiteaForgeReader implements AsyncForgeAdapter {
  private async assertSupportsHeadCommitLock(): Promise<void> {
    // Gitea < 1.16.0（PR #18032 之前）會靜默忽略 merge API 的 head_commit_id 造成 TOCTOU 競態；
    // 發送任何合併 POST 前必須先查驗伺服器版本 >= 1.16.0（亦涵蓋 Forgejo >= 1.16 / >= 7.x），缺失或過舊直接 fail closed。
    const versionRes = await this.requestJson('GET', '/api/v1/version');
    if (!isPlainObject(versionRes.data) || typeof versionRes.data.version !== 'string') {
      throw new OperationError('github');
    }
    const match = /^v?(\d+)\.(\d+)/.exec(versionRes.data.version.trim());
    if (!match || match[1] === undefined || match[2] === undefined) {
      throw new OperationError('github');
    }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (
      !Number.isSafeInteger(major)
      || !Number.isSafeInteger(minor)
      || !(major > 1 || (major === 1 && minor >= 16))
    ) {
      throw new OperationError('github');
    }
  }

  public async mergeHeadLocked(
    target: string,
    number: number,
    expectedHead: string,
    method: Policy['mergeMethod'],
  ): Promise<MergeHeadLockedResult> {
    const repo = validateRepositoryPath('gitea', target);
    const prNumber = integer(number, 'number');
    const headSha = sha(expectedHead, 'expectedHead');

    await this.assertSupportsHeadCommitLock();

    try {
      await this.requestJson('POST', `/api/v1/repos/${repo}/pulls/${prNumber}/merge`, {
        Do: method,
        head_commit_id: headSha,
        merge_when_checks_succeed: false,
        delete_branch_after_merge: false,
        force_merge: false,
      });
    } catch {
      throw new OperationError('publicationUnknown');
    }

    try {
      // Gitea merge POST 可能回傳空本文，必須透過 readRevision 驗證 MERGED 與對應 head/mergeCommit。
      const confirmed = await this.readRevision(repo, prNumber);
      if (confirmed.state !== 'MERGED' || confirmed.head !== headSha || !confirmed.mergeCommit) {
        throw new OperationError('publicationUnknown');
      }
      return { merged: true, mergeCommit: confirmed.mergeCommit };
    } catch {
      throw new OperationError('publicationUnknown');
    }
  }
}
