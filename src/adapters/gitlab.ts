// 檔案用途：提供 GitLab 唯讀證據蒐集（AsyncForgeReader）與 head 鎖定合併（AsyncForgeAdapter）；所在層：平台配接器層（不匯入至 src/index.ts）；主要關聯：src/adapters/contract.ts、src/adapters/http.ts、docs/rfc-gitlab-gitea-adapter.md。
import {
  CODEX_ISSUE_FAILURE_RE,
  ForgeContractError,
  INVISIBLE_STRIP_RE,
  normalizeAllowedHost,
  normalizeParticipantLogin,
  validateRepositoryPath,
  type AsyncForgeAdapter,
  type AsyncForgeReader,
  type MergeHeadLockedResult,
  type RevisionIdentity,
  type SnapshotCollectOptions,
} from './contract.ts';

export { ForgeContractError };
import { StrictHttpClient, type HttpResponse } from './http.ts';
import {
  completedCodexSummary,
  isBotFailureForKind,
  isCodexSummary,
  isInlineCountReviewKind,
  reviewedCommit,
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
import type { Policy } from '../policy.ts';

export type GitLabTransportFn = (input: {
  method: 'GET' | 'PUT' | 'POST';
  path: string;
  body?: string;
}) => Promise<HttpResponse>;

export type GitLabReaderOptions = {
  readonly host?: string;
  readonly allowedHosts?: readonly string[];
  readonly token?: string;
  readonly httpClient?: StrictHttpClient;
  readonly transport?: GitLabTransportFn;
  // 僅允許於受信任測試環境顯式啟用本機迴路，生產預設禁止。
  readonly testLoopbackPort?: number;
};

const MAX_PAGES = 100;

function mapGitLabState(raw: unknown): RevisionIdentity['state'] {
  switch (raw) {
    case 'opened':
      return 'OPEN';
    case 'closed':
      return 'CLOSED';
    case 'merged':
      return 'MERGED';
    default:
      throw new OperationError('github');
  }
}

function mapGitLabCheckState(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z_]+$/.test(raw)) {
    throw new OperationError('github');
  }
  const lower = raw.toLowerCase();
  if (lower === 'success') return 'SUCCESS';
  if (['pending', 'running', 'created', 'preparing', 'waiting_for_resource', 'scheduled'].includes(lower)) {
    return 'PENDING';
  }
  return lower.toUpperCase();
}

function assertWebUrlMatches(rawUrl: unknown, expectedOrigin: string, expectedPath: string): void {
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
  const cleanExpected = `/${expectedPath.toLowerCase()}`;
  if (cleanPath !== cleanExpected && !cleanPath.startsWith(`${cleanExpected}/`)) {
    throw new OperationError('changed');
  }
}

function assertParticipantLogin(raw: unknown, field: string): string {
  // 允許 GitLab 常見含 '_' 或 '.' 的使用者名稱與專案權杖機器人帳號，同時拒絕空白、不可見字元與控制字元。
  const login = normalizeParticipantLogin(raw);
  if (login === null) throw new OperationError('github');
  return login;
}

function extractCommitShaFromNoteBody(body: string): string | null {
  // 直接交由純核心 reviewedCommit / completedCodexSummary 解析，避免原始正則誤信引用、程式碼區塊或 HTML 註解內的偽造標記。
  if (isCodexSummary(body)) {
    return completedCodexSummary(body)?.sha ?? null;
  }
  return reviewedCommit(body);
}

function parseNoteTimestamp(note: Record<string, unknown>, preferUpdatedAt: boolean): string {
  // 乾淨審查留言嚴格採用 created_at，防止目標分支變更後透過編輯留言推升 updated_at 洗白舊審查；
  // 失敗／配額耗盡／未完成摘要等失效訊號則採用 updated_at ?? created_at，確保編輯後的失敗訊號仍 fail closed；
  // 統一正規化為 UTC ISO 字串（...Z），避免含時區偏移（如 +08:00）遭 parseSnapshot 拒絕。
  const raw = preferUpdatedAt ? (note.updated_at ?? note.created_at) : note.created_at;
  const field = preferUpdatedAt
    ? (note.updated_at !== undefined && note.updated_at !== null ? 'note.updated_at' : 'note.created_at')
    : 'note.created_at';
  const ts = nonBlankString(raw, field);
  const instant = parseIsoInstant(ts, { allowSubMsNonZero: true });
  if (instant === null) {
    throw new OperationError('github');
  }
  return new Date(instant).toISOString();
}

function isPlainCodexFailureNote(body: string, policy: Policy | null): boolean {
  if (!policy || policy.review.kind !== 'codex' || isCodexSummary(body)) return false;
  return CODEX_ISSUE_FAILURE_RE.test(body.replace(INVISIBLE_STRIP_RE, ''));
}

function isInvalidatingBotNote(body: string, policy: Policy | null): boolean {
  if (isCodexSummary(body)) return completedCodexSummary(body) === null;
  if (isPlainCodexFailureNote(body, policy)) return true;
  if (policy && isInlineCountReviewKind(policy.review.kind) && isBotFailureForKind(policy.review.kind, body)) {
    return true;
  }
  return false;
}

export class GitLabForgeReader implements AsyncForgeReader {
  public readonly kind = 'gitlab' as const;
  public readonly host: string;
  protected readonly transport: GitLabTransportFn;
  protected readonly expectedOrigin: string;
  private readonly testLoopbackPort?: number;

  constructor(options: GitLabReaderOptions = {}) {
    const allowed = options.allowedHosts ?? ['gitlab.com'];
    this.host = normalizeAllowedHost(options.host ?? 'gitlab.com', allowed);
    this.testLoopbackPort = options.testLoopbackPort;
    this.expectedOrigin = options.testLoopbackPort
      ? `http://127.0.0.1:${options.testLoopbackPort}`
      : `https://${this.host}`;

    if (options.transport) {
      this.transport = options.transport;
    } else {
      const client = options.httpClient ?? new StrictHttpClient({
        allowedHosts: allowed,
        allowInsecureTestLoopback: options.testLoopbackPort !== undefined,
      });
      const token = options.token;
      this.transport = async (req) => {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (token) headers['PRIVATE-TOKEN'] = token;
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

  protected async requestJson(method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown): Promise<{ data: unknown; headers: Readonly<Record<string, string>> }> {
    const res = await this.transport({
      method,
      path,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new OperationError('github');
    }
    try {
      return { data: parseStrictJson(res.body, 'gitlab'), headers: res.headers };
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
      const { data, headers } = await this.requestJson('GET', `${basePath}${joiner}per_page=100&page=${page}`);
      const totalHeader = headers['x-total'];
      if (totalHeader !== undefined) {
        if (!/^\d+$/.test(totalHeader.trim())) throw new OperationError('github');
        const nextTotal = Number(totalHeader.trim());
        if (!Number.isSafeInteger(nextTotal)) throw new OperationError('github');
        // 分頁讀取中途若 X-Total 漂移或首頁省略後中途突然出現（併發增刪導致頁偏移滑動漏讀未解討論串），立即拋出 ForgeContractError fail closed。
        if (sawWithoutTotal || (expectedTotal !== null && nextTotal !== expectedTotal)) {
          throw new ForgeContractError('gitlab', 'x-total.drift');
        }
        expectedTotal = nextTotal;
      } else if (expectedTotal !== null) {
        throw new ForgeContractError('gitlab', 'x-total.drift');
      } else {
        sawWithoutTotal = true;
      }

      const rows = array(data, 'pages');
      for (const rawRow of rows) {
        const row = object(rawRow, 'item');
        const idVal = row.id;
        if (idVal !== undefined && idVal !== null) {
          const key = String(idVal);
          if (seenIds.has(key)) throw new OperationError('github');
          seenIds.add(key);
        }
        items.push(row);
      }

      const nextPage = (headers['x-next-page'] ?? '').trim();
      if (nextPage === '') {
        // 若 x-next-page 為空（尾頁或非標準省略），必須確認已收齊 expectedTotal，或於全程無 x-total（如 >10k keyset 模式）時本頁不滿 100；否則 fail closed。
        if (expectedTotal !== null) {
          if (items.length < expectedTotal) throw new OperationError('github');
        } else if (rows.length >= 100) {
          throw new OperationError('github');
        }
        break;
      }
      if (!/^[1-9]\d*$/.test(nextPage) || Number(nextPage) !== page + 1) {
        throw new OperationError('github');
      }
      if (rows.length === 0) {
        throw new OperationError('github');
      }
      if (page === MAX_PAGES) {
        throw new OperationError('github');
      }
    }
    return items;
  }

  private async fetchProjectAndMr(projectPath: string, number: number): Promise<{
    project: Record<string, unknown>;
    mr: Record<string, unknown>;
    encodedProject: string;
  }> {
    const validPath = validateRepositoryPath('gitlab', projectPath);
    const iid = integer(number, 'number');
    const encodedProject = encodeURIComponent(validPath);

    const { data: rawProj } = await this.requestJson('GET', `/api/v4/projects/${encodedProject}`);
    const project = object(rawProj, 'project');
    const pathWithNs = nonBlankString(project.path_with_namespace, 'project.path_with_namespace');
    if (pathWithNs.toLowerCase() !== validPath.toLowerCase()) {
      throw new OperationError('changed');
    }
    assertWebUrlMatches(project.web_url, this.expectedOrigin, validPath);

    const { data: rawMr } = await this.requestJson('GET', `/api/v4/projects/${encodedProject}/merge_requests/${iid}`);
    const mr = object(rawMr, 'merge_request');
    if (mr.iid !== iid) throw new OperationError('github');
    assertWebUrlMatches(mr.web_url, this.expectedOrigin, validPath);

    return { project, mr, encodedProject };
  }

  private revisionFromMr(mr: Record<string, unknown>): RevisionIdentity {
    const diffRefs = object(mr.diff_refs, 'diff_refs');
    const mrSha = sha(mr.sha, 'mr.sha');
    const headSha = sha(diffRefs.head_sha, 'diff_refs.head_sha');
    if (mrSha !== headSha) throw new OperationError('changed');
    const baseSha = sha(diffRefs.base_sha, 'diff_refs.base_sha');

    const draft = boolean(mr.draft, 'draft');
    const sourceId = integer(mr.source_project_id, 'source_project_id');
    const targetId = integer(mr.target_project_id, 'target_project_id');
    const hasConflicts = boolean(mr.has_conflicts, 'has_conflicts');
    const detailedStatus = nonBlankString(mr.detailed_merge_status, 'detailed_merge_status');

    const mergeable = hasConflicts
      ? 'CONFLICTING'
      : detailedStatus === 'mergeable'
        ? 'MERGEABLE'
        : 'UNKNOWN';
    const mergeState = detailedStatus === 'mergeable' ? 'CLEAN' : detailedStatus.toUpperCase();
    const mergeCommit = mr.merge_commit_sha === null || mr.merge_commit_sha === undefined
      ? null
      : sha(mr.merge_commit_sha, 'merge_commit_sha');

    return {
      state: mapGitLabState(mr.state),
      draft,
      head: headSha,
      headBranch: nonBlankString(mr.source_branch, 'source_branch'),
      base: baseSha,
      baseBranch: nonBlankString(mr.target_branch, 'target_branch'),
      isCrossRepo: sourceId !== targetId,
      mergeable,
      mergeState,
      mergeCommit,
    };
  }

  public async readRevision(target: string, number: number): Promise<RevisionIdentity> {
    const { mr } = await this.fetchProjectAndMr(target, number);
    return this.revisionFromMr(mr);
  }

  public async collectSnapshot(
    target: string,
    number: number,
    policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Promise<Snapshot> {
    const validPath = validateRepositoryPath('gitlab', target);
    const iid = integer(number, 'number');
    // GitLabForgeReader 不支援歷史時點 asOfInstant；必須 fail closed 拒絕，避免回傳合併後即時狀態。
    if (opts.asOfInstant !== undefined) {
      throw new InputError('asOfInstant');
    }
    // 由同一份 MR 回應建立 rev1，避免 rev1 前額外讀取 mr 導致 [rev1, rev2] 保護視窗外漏讀狀態變更。
    const { mr, encodedProject } = await this.fetchProjectAndMr(validPath, iid);
    const rev1 = this.revisionFromMr(mr);

    const authorObj = object(mr.author, 'author');
    const author = assertParticipantLogin(authorObj.username, 'author.username');

    // GitLab MR 審查狀態（含 requested_changes）位於 /merge_requests/:iid/reviewers 而非 MR 本體的 UserBasic mr.reviewers；
    // 平行抓取 statuses、discussions、approvals、notes 與 reviewers，皆須完整分頁，缺頁或格式錯一律 fail closed。
    const [statusRows, discussionRows, approvalRes, noteRows, reviewerRows] = await Promise.all([
      this.fetchPaginated(`/api/v4/projects/${encodedProject}/repository/commits/${rev1.head}/statuses`),
      this.fetchPaginated(`/api/v4/projects/${encodedProject}/merge_requests/${iid}/discussions`),
      this.requestJson('GET', `/api/v4/projects/${encodedProject}/merge_requests/${iid}/approvals`),
      this.fetchPaginated(`/api/v4/projects/${encodedProject}/merge_requests/${iid}/notes`),
      this.fetchPaginated(`/api/v4/projects/${encodedProject}/merge_requests/${iid}/reviewers`),
    ]);

    const checks: Check[] = [];
    for (const row of statusRows) {
      const name = nonBlankString(row.name, 'status.name');
      const state = mapGitLabCheckState(row.status);
      // GitLab 無 GitHub App 整數 appId，Schema v1 下誠實標記 appId: null。
      checks.push({ name, state, appId: null });
    }
    if (isPlainObject(mr.head_pipeline)) {
      const pipe = mr.head_pipeline;
      const pipeSha = sha(pipe.sha, 'head_pipeline.sha');
      if (pipeSha !== rev1.head) throw new OperationError('changed');
      checks.push({
        name: 'gitlab/pipeline',
        state: mapGitLabCheckState(pipe.status),
        appId: null,
      });
    }

    const threads: Thread[] = [];
    const reviews: Review[] = [];
    const seenNoteIds = new Set<number>();
    const resolvedShortShas = new Map<string, string>();

    const recordCandidateNote = async (n: Record<string, unknown>) => {
      if (n.system === true || typeof n.body !== 'string') return;
      if (typeof n.id === 'number' && Number.isSafeInteger(n.id) && n.id >= 1) {
        if (seenNoteIds.has(n.id)) return;
        seenNoteIds.add(n.id);
      }
      const markerSha = extractCommitShaFromNoteBody(n.body);
      const plainCodexFailure = isPlainCodexFailureNote(n.body, policy);
      const completedSummary = isCodexSummary(n.body) ? completedCodexSummary(n.body) : null;
      const invalidatingBot = isInvalidatingBotNote(n.body, policy);
      if (!markerSha && !invalidatingBot && !isCodexSummary(n.body)) return;
      if (!isPlainObject(n.author)) {
        // 具備審查標記或受信任 bot 失敗訊號但缺少作者資訊時，必須 fail closed 防止靜默漏檢。
        throw new OperationError('github');
      }
      const login = assertParticipantLogin(n.author.username, 'note.author.username');
      const isTrusted = policy !== null && policy.review.logins.includes(login);

      // 對齊 src/github.ts 與 check-run.ts：Codex 摘要內時間戳若超前參考時間超過 24 小時，視為異常偽造並 fail closed 失效。
      const refAtRaw = n.updated_at ?? n.created_at;
      const refInstant = typeof refAtRaw === 'string' ? parseIsoInstant(refAtRaw, { allowSubMsNonZero: true }) : null;
      const isFutureSkewed = completedSummary !== null && refInstant !== null && Date.parse(completedSummary.at) > refInstant + 86_400_000;
      const treatAsInvalidating = invalidatingBot || isFutureSkewed;

      // Review.commit 必為完整 40 碼 SHA：若為短 SHA，僅為符合 rev1.head 前綴之受信任作者透過 API 補齊，其餘略過或設為 UNKNOWN_COMMIT_SHA。
      let resolvedCommit = UNKNOWN_COMMIT_SHA;
      if (isFutureSkewed) {
        resolvedCommit = rev1.head;
      } else if (markerSha !== null) {
        if (markerSha.length === 40) {
          resolvedCommit = markerSha;
        } else if (isTrusted && rev1.head.startsWith(markerSha)) {
          if (!resolvedShortShas.has(markerSha)) {
            const commitRes = await this.requestJson(
              'GET',
              `/api/v4/projects/${encodedProject}/repository/commits/${markerSha}`,
            );
            const commitObj = object(commitRes.data, 'commit');
            resolvedShortShas.set(markerSha, sha(commitObj.id, 'commit.id'));
          }
          if (resolvedShortShas.get(markerSha) === rev1.head) {
            resolvedCommit = rev1.head;
          } else if (!treatAsInvalidating) {
            return;
          }
        } else if (!treatAsInvalidating) {
          return;
        }
      }

      const noteAt = parseNoteTimestamp(n, treatAsInvalidating);
      const body = isFutureSkewed
        ? '<!-- codex-pull-request-review-summary -->\ninvalid-future-timestamp'
        : plainCodexFailure
          ? `<!-- codex-pull-request-review-summary -->\n${n.body}`
          : n.body;
      // 保留無 40 碼 SHA 之受信任 bot 失敗或未完成摘要留言（commit 設為 UNKNOWN_COMMIT_SHA），以覆寫先前乾淨審查。
      reviews.push({
        login,
        state: 'COMMENTED',
        commit: resolvedCommit,
        body,
        at: noteAt,
      });
    };

    for (const disc of discussionRows) {
      const notes = array(disc.notes, 'discussion.notes').map((n) => object(n, 'note'));
      for (const n of notes) {
        // GitLab API 對每則 discussion note 均回傳明確布林值 resolvable；缺漏或型別異常（如字串 "true"）必須直接 fail closed，防止未解決討論串遭靜默濾除。
        if (typeof n.resolvable !== 'boolean') {
          throw new OperationError('github');
        }
      }
      const resolvableNotes = notes.filter((n) => n.resolvable === true);
      if (resolvableNotes.length > 0) {
        const allResolved = resolvableNotes.every((n) => boolean(n.resolved, 'note.resolved'));
        const firstNote = resolvableNotes[0]!;
        const path = isPlainObject(firstNote.position) && typeof firstNote.position.new_path === 'string' && firstNote.position.new_path.length
          ? firstNote.position.new_path
          : 'unknown';
        threads.push({
          id: nonBlankString(disc.id, 'discussion.id'),
          resolved: allResolved,
          path,
        });
      }
      for (const n of notes) {
        await recordCandidateNote(n);
      }
    }
    for (const n of noteRows) {
      await recordCandidateNote(n);
    }

    // 驗證 MR 本體 reviewers 欄位未遭竄改或畸形，並合併專屬 /reviewers 端點與 MR 本體（若有）之即時 requested_changes 狀態。
    if (mr.reviewers !== undefined && !Array.isArray(mr.reviewers)) {
      throw new ForgeContractError('gitlab', 'mr.reviewers');
    }
    const requestedChangeLogins = new Set<string>();
    const mrFallbackAt = mr.updated_at ?? mr.created_at;
    const recordRequestedChange = (rawRev: unknown, source: 'reviewers' | 'mr') => {
      const r = object(rawRev, source === 'mr' ? 'mr.reviewer' : 'reviewer');
      if (r.state !== 'requested_changes') return;
      const rawLogin = isPlainObject(r.user) ? r.user.username : r.username;
      const login = assertParticipantLogin(rawLogin, 'reviewer.username');
      const usingMrFallback = r.created_at === undefined || r.created_at === null;
      const rawAt = usingMrFallback ? mrFallbackAt : r.created_at;
      const at = nonBlankString(rawAt, usingMrFallback ? 'mr.updated_at' : 'reviewer.created_at');
      if (parseIsoInstant(at, { allowSubMsNonZero: true }) === null) {
        if (usingMrFallback) {
          throw new ForgeContractError('gitlab', 'mr.updated_at');
        }
        throw new OperationError('github');
      }
      if (requestedChangeLogins.has(login)) return;
      requestedChangeLogins.add(login);
      reviews.push({
        login,
        state: 'CHANGES_REQUESTED',
        commit: rev1.head,
        body: '',
        at,
      });
    };
    for (const rawRev of reviewerRows) {
      recordRequestedChange(rawRev, 'reviewers');
    }
    if (Array.isArray(mr.reviewers)) {
      for (const rawRev of mr.reviewers) {
        recordRequestedChange(rawRev, 'mr');
      }
    }

    const approvalObj = object(approvalRes.data, 'approvals');
    if (!Array.isArray(approvalObj.approved_by)) {
      // GitLab CE 或異常代理未回傳 approved_by 陣列時必須以契約錯誤 fail closed，不得靜默視為無核准紀錄。
      throw new ForgeContractError('gitlab', 'approvals.approved_by');
    }
    for (const rawEntry of approvalObj.approved_by) {
      const entry = object(rawEntry, 'approved_by');
      const user = object(entry.user, 'approved_by.user');
      const login = assertParticipantLogin(user.username, 'approved_by.username');
      if (requestedChangeLogins.has(login)) {
        // 同一審查者於切分讀取期間同時出現 requested_changes 與 approved_by，絕不允許核准時間戳覆寫變更要求。
        throw new OperationError('changed');
      }
      // 若 GitLab 版本未回傳 commit_id（或無該欄位），必須標記 UNKNOWN_COMMIT_SHA 使其 fail closed，不可假設覆蓋目前 head。
      const commit = typeof entry.commit_id === 'string' && /^[a-f0-9]{40}$/.test(entry.commit_id)
        ? entry.commit_id
        : UNKNOWN_COMMIT_SHA;
      // 嚴禁以 mr.updated_at 偽造核准時間戳（否則改目標分支後再改標題即可把舊核准洗成新於 lastBaseChange）；
      // 若附帶 commit_id 卻缺少合法 created_at，或 created_at 本身格式非法，直接拋出 ForgeContractError fail closed。
      let at: string;
      if (entry.created_at !== undefined) {
        if (
          typeof entry.created_at !== 'string'
          || !entry.created_at.trim().length
          || parseIsoInstant(entry.created_at, { allowSubMsNonZero: true }) === null
        ) {
          throw new ForgeContractError('gitlab', 'approved_by.created_at');
        }
        at = entry.created_at;
      } else if (entry.commit_id !== undefined) {
        throw new ForgeContractError('gitlab', 'approved_by.created_at');
      } else {
        at = '1970-01-01T00:00:00Z';
      }
      reviews.push({ login, state: 'APPROVED', commit, body: '', at });
    }

    let lastBaseChange: string | null = null;
    for (const note of noteRows) {
      if (note.system === true && typeof note.body === 'string' && /changed target branch/i.test(note.body)) {
        const createdAt = nonBlankString(note.created_at, 'note.created_at');
        const ms = parseIsoInstant(createdAt, { allowSubMsNonZero: true });
        if (ms === null) throw new OperationError('github');
        if (lastBaseChange === null || ms > (parseIsoInstant(lastBaseChange, { allowSubMsNonZero: true }) ?? 0)) {
          lastBaseChange = createdAt;
        }
      }
    }

    const dependents: number[] = [];
    if (opts.includeDependents && !rev1.isCrossRepo) {
      const depRows = await this.fetchPaginated(
        `/api/v4/projects/${encodedProject}/merge_requests?state=opened&target_branch=${encodeURIComponent(rev1.headBranch)}`,
      );
      for (const dep of depRows) {
        const depIid = integer(dep.iid, 'dep.iid');
        if (depIid !== iid && dep.target_branch === rev1.headBranch) {
          dependents.push(depIid);
        }
      }
    }

    // 雙次讀取完整版本狀態（含草稿、可合併性與跨倉屬性）防禦蒐集期間異動。
    const rev2 = await this.readRevision(validPath, iid);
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
      repository: validPath,
      number: iid,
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

export class GitLabForgeAdapter extends GitLabForgeReader implements AsyncForgeAdapter {
  public async mergeHeadLocked(
    target: string,
    number: number,
    expectedHead: string,
    method: Policy['mergeMethod'],
  ): Promise<MergeHeadLockedResult> {
    if (method === 'rebase') {
      // GitLab merge API 未顯式配置 fast-forward 時不可默默把 rebase 降級成 merge。
      throw new InputError('mergeMethod');
    }
    const validPath = validateRepositoryPath('gitlab', target);
    const iid = integer(number, 'number');
    const headSha = sha(expectedHead, 'expectedHead');
    const encodedProject = encodeURIComponent(validPath);

    let mergeRes: { data: unknown };
    try {
      mergeRes = await this.requestJson('PUT', `/api/v4/projects/${encodedProject}/merge_requests/${iid}/merge`, {
        sha: headSha,
        squash: method === 'squash',
        auto_merge: false,
        should_remove_source_branch: false,
      });
    } catch {
      // 寫入結果不明一律 fail closed，絕不自動重試。
      throw new OperationError('publicationUnknown');
    }

    try {
      const mergedObj = object(mergeRes.data, 'merge');
      if (mergedObj.state !== 'merged') throw new OperationError('publicationUnknown');
      const mergeCommit = sha(mergedObj.merge_commit_sha, 'merge_commit_sha');
      const confirmed = await this.readRevision(validPath, iid);
      if (confirmed.state !== 'MERGED' || confirmed.head !== headSha || confirmed.mergeCommit !== mergeCommit) {
        throw new OperationError('publicationUnknown');
      }
      return { merged: true, mergeCommit };
    } catch {
      throw new OperationError('publicationUnknown');
    }
  }
}
