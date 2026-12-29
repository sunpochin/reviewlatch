/*
檔案用途：PR review threads 的顯式結案與回覆（嚴格遵循先 resolve 後 REST reply 順序與預設 dry-run）；所在層：寫入邊界。
主要關聯：github.ts、cli.ts、review-loop.ts；絕不自動結案未指定項目。
*/
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationError, type Runner } from './github.ts';
import { array, boolean, InputError, integer, object, repository, string } from './model.ts';
import { assertNoCodeRabbitMention, assertNoCodexMention, assertNoGeminiCommand } from './review-loop.ts';

export type DetailedThread = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  firstCommentId: number | null;
};

export type ThreadMutationResult = {
  dryRun: boolean;
  repository: string;
  prNumber: number;
  resolved: string[];
  replied: Array<{ id: string; url: string | null }>;
  pendingReplyIds: string[];
};

export function validateReplyBody(body: string): string {
  if (typeof body !== 'string') throw new InputError('reply');
  const trimmed = body.trim();
  if (!trimmed) throw new InputError('reply');
  // 同時檢查 UTF-16 長度與 UTF-8 位元組數，避免 CJK／emoji 超過 GitHub 65536 bytes 上限。
  if (trimmed.length > 65_536 || Buffer.byteLength(trimmed, 'utf8') > 65_536) throw new InputError('reply');
  assertNoCodexMention(trimmed, 'reply');
  assertNoGeminiCommand(trimmed, 'reply');
  assertNoCodeRabbitMention(trimmed, 'reply');
  return trimmed;
}

export function selectThreadTargets(
  threads: DetailedThread[],
  requestedIds: string[],
): { targets: DetailedThread[]; missing: string[] } {
  const uniqueIds = [...new Set(requestedIds.map((id) => id.trim()).filter(Boolean))];
  if (!uniqueIds.length) throw new InputError('threadIds');
  const byId = new Map<string, DetailedThread>();
  // 遠端回傳重複 thread ID 代表狀態衝突（例如一筆已結案、一筆未結案），不得以最後一筆覆寫。
  for (const thread of threads) {
    if (byId.has(thread.id)) throw new OperationError('github');
    byId.set(thread.id, thread);
  }
  const targets: DetailedThread[] = [];
  const missing: string[] = [];
  for (const id of uniqueIds) {
    const found = byId.get(id);
    if (found) targets.push(found);
    else missing.push(id);
  }
  return { targets, missing };
}

const DETAILED_THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){nameWithOwner pullRequest(number:$number){number reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line comments(first:1){nodes{databaseId}}}}}}}`;

export function fetchDetailedThreads(run: Runner, repoSlug: string, prNumber: number): DetailedThread[] {
  const fullRepo = repository(repoSlug);
  const [owner, name] = fullRepo.split('/') as [string, string];
  const number = integer(prNumber, 'number');
  const seenCursors = new Set<string>();
  const seenIds = new Set<string>();
  const threads: DetailedThread[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < 100; page++) {
    const args = ['graphql', '-f', `query=${DETAILED_THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    const resp = object(run(args), 'graphql');
    if (Object.hasOwn(resp, 'errors') && resp.errors !== undefined) throw new OperationError('github');
    const data = object(resp.data, 'graphql.data');
    const repoObj = object(data.repository, 'repository');
    if (
      repoObj.nameWithOwner !== undefined
      && (typeof repoObj.nameWithOwner !== 'string' || !/^[a-zA-Z0-9._/-]+$/.test(repoObj.nameWithOwner) || repoObj.nameWithOwner.toLowerCase() !== fullRepo.toLowerCase())
    ) throw new OperationError('github');
    const prRaw = repoObj.pullRequest;
    if (!prRaw || typeof prRaw !== 'object') throw new OperationError('github');
    const prObj = object(prRaw, 'pullRequest');
    if (prObj.number !== undefined && prObj.number !== number) throw new OperationError('github');
    const conn = object(prObj.reviewThreads, 'reviewThreads');
    const nodes = array(conn.nodes, 'nodes');
    for (const rawNode of nodes) {
      const n = object(rawNode, 'thread');
      const id = string(n.id, 'thread.id');
      if (seenIds.has(id)) throw new OperationError('github');
      seenIds.add(id);
      const comments = object(n.comments, 'comments');
      const commentNodes = array(comments.nodes, 'commentNodes');
      const firstComment = commentNodes[0] ? object(commentNodes[0], 'firstComment') : null;
      // databaseId 必須為正整數 (>=1)，拒絕 0 或負數以免組出錯誤回覆端點。
      const commentId = firstComment && firstComment.databaseId !== undefined && firstComment.databaseId !== null
        ? integer(firstComment.databaseId, 'firstComment.databaseId')
        : null;
      threads.push({
        id,
        isResolved: boolean(n.isResolved, 'thread.isResolved'),
        isOutdated: typeof n.isOutdated === 'boolean' ? n.isOutdated : false,
        path: string(n.path, 'thread.path'),
        line: typeof n.line === 'number' && Number.isSafeInteger(n.line) ? n.line : null,
        firstCommentId: commentId,
      });
    }
    const info = object(conn.pageInfo, 'pageInfo');
    if (info.hasNextPage === false) return threads;
    if (info.hasNextPage !== true || typeof info.endCursor !== 'string' || !info.endCursor.trim() || seenCursors.has(info.endCursor)) {
      throw new OperationError('github');
    }
    cursor = info.endCursor;
    seenCursors.add(cursor);
  }
  throw new OperationError('github');
}

const RESOLVE_MUTATION = 'mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}';

export function mutateReviewThreads(
  run: Runner,
  repoSlug: string,
  prNumber: number,
  options: {
    resolveIds: string[];
    replyIds: string[];
    replyBody?: string;
    execute: boolean;
  },
): ThreadMutationResult {
  const fullRepo = repository(repoSlug);
  const [owner, name] = fullRepo.split('/') as [string, string];
  const number = integer(prNumber, 'number');
  // 嚴格驗證 literal boolean，避免字串 "false" 誤啟用寫入。
  const execute = boolean(options.execute, 'execute');
  const validatedReply = options.replyBody !== undefined ? validateReplyBody(options.replyBody) : undefined;
  if (options.replyIds.length > 0 && validatedReply === undefined) throw new InputError('reply');

  const allRequestedIds = [...new Set([...options.resolveIds, ...options.replyIds])];
  if (!allRequestedIds.length) throw new InputError('threadIds');

  const threads = fetchDetailedThreads(run, fullRepo, number);
  const { targets: resolveTargets, missing: missingResolve } = options.resolveIds.length
    ? selectThreadTargets(threads, options.resolveIds)
    : { targets: [], missing: [] };
  const { targets: replyTargets, missing: missingReply } = options.replyIds.length
    ? selectThreadTargets(threads, options.replyIds)
    : { targets: [], missing: [] };
  const missing = [...new Set([...missingResolve, ...missingReply])];
  if (missing.length) {
    throw new InputError(`threadNotFound:${missing.join(',')}`);
  }
  for (const t of replyTargets) {
    if (t.firstCommentId === null) throw new InputError(`threadCommentMissing:${t.id}`);
  }

  const toResolve = resolveTargets.filter((t) => !t.isResolved);

  if (!execute) {
    return {
      dryRun: true,
      repository: fullRepo,
      prNumber: number,
      resolved: toResolve.map((t) => t.id),
      replied: [],
      pendingReplyIds: replyTargets.map((t) => t.id),
    };
  }

  // 結案順序不可逆轉：先 resolveReviewThread 全部未結案目標，再以 REST replies 觸發遠端閘門重評。
  const resolved: string[] = [];
  for (const thread of toResolve) {
    const resp = object(
      run(['graphql', '-f', `query=${RESOLVE_MUTATION}`, '-f', `threadId=${thread.id}`]),
      'resolveThread',
    );
    if (Object.hasOwn(resp, 'errors') && resp.errors !== undefined) throw new OperationError('github');
    // 必須確認 GraphQL 回傳 data.resolveReviewThread.thread 帶回相同 id 且 isResolved === true，缺證據時不可繼續發送 reply。
    const data = resp.data as Record<string, unknown> | undefined;
    const resolvePayload = data && typeof data === 'object' ? (data.resolveReviewThread as Record<string, unknown> | undefined) : undefined;
    const resolvedThread = resolvePayload && typeof resolvePayload === 'object' ? (resolvePayload.thread as Record<string, unknown> | undefined) : undefined;
    if (
      !resolvedThread ||
      typeof resolvedThread !== 'object' ||
      resolvedThread.id !== thread.id ||
      resolvedThread.isResolved !== true
    ) {
      throw new OperationError('github');
    }
    resolved.push(thread.id);
  }

  const replied: Array<{ id: string; url: string | null }> = [];
  if (replyTargets.length > 0 && validatedReply !== undefined) {
    const tempDir = mkdtempSync(join(tmpdir(), 'reviewlatch-reply-'));
    try {
      const bodyFile = join(tempDir, 'reply.md');
      writeFileSync(bodyFile, validatedReply, 'utf8');
      for (const thread of replyTargets) {
        const resp = object(
          run([
            `repos/${owner}/${name}/pulls/${number}/comments/${thread.firstCommentId}/replies`,
            '--method',
            'POST',
            '-F',
            `body=@${bodyFile}`,
          ]),
          'replyComment',
        );
        replied.push({
          id: thread.id,
          url: typeof resp.html_url === 'string' ? resp.html_url : null,
        });
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  return {
    dryRun: false,
    repository: fullRepo,
    prNumber: number,
    resolved,
    replied,
    pendingReplyIds: [],
  };
}
