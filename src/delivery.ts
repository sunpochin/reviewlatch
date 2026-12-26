/*
檔案用途：將合併綁到使用者指定版本並重查所有條件；所在層：寫入邊界。
主要關聯：github.ts、gate.ts、CLI；不排自動合併、不重試不明結果。
*/
import { evaluate, sameRevision, type Decision } from './gate.ts';
import { collectSnapshot, OperationError, readRevision, type Runner } from './github.ts';
import { boolean, InputError, integer, object, repository, sha, type Snapshot } from './model.ts';
import type { Policy } from './policy.ts';

export type MergeResult = { snapshot: Snapshot; decision: Decision; merged: boolean; mergeCommit?: string };
export function mergePullRequest(run: Runner, repo: string, number: number, policy: Policy,
  options: { execute: boolean; expectedHead?: string; releaseAuthorized: boolean },
  collect: typeof collectSnapshot = collectSnapshot): MergeResult {
  const fullRepo = repository(repo);
  const prNumber = integer(number, 'number');
  if (!['merge', 'squash', 'rebase'].includes(policy.mergeMethod)) throw new InputError('mergeMethod');
  // 單次讀取 options 欄位並強制 literal boolean，防堵 getter TOCTOU 與非布林 truthy 字串 "false"。
  const execute = boolean(options.execute, 'execute');
  const releaseAuthorized = boolean(options.releaseAuthorized, 'releaseAuthorized');
  const expectedHead = options.expectedHead;
  if (execute && !expectedHead) throw new OperationError('expectedHead');
  if (expectedHead !== undefined) sha(expectedHead, 'expectedHead');
  const initial = collect(run, fullRepo, prNumber, policy);
  if (initial.repository.toLowerCase() !== fullRepo.toLowerCase() || initial.number !== prNumber) throw new OperationError('changed');
  if (expectedHead && expectedHead !== initial.head) throw new OperationError('changed');
  // 明確固定 purpose: 'merge'，絕不轉發原始 options 以防偽造 purpose: 'review' 跳過 CI 檢查。
  const evalOptions = { releaseAuthorized, purpose: 'merge' as const };
  const decision = evaluate(initial, policy, evalOptions);
  if (!decision.ready || !execute) return { snapshot: initial, decision, merged: false };
  // 查詢期間可能有人改 code、改 base、開 thread 或撤 approval，所以不可重用第一份綠燈。
  const fresh = collect(run, fullRepo, prNumber, policy);
  if (!sameRevision(initial, fresh)) throw new OperationError('changed');
  const latest = evaluate(fresh, policy, evalOptions);
  if (!latest.ready) return { snapshot: fresh, decision: latest, merged: false };
  let result: Record<string, unknown>;
  try {
    result = object(run([`repos/${fullRepo}/pulls/${prNumber}/merge`, '--method', 'PUT',
      '-f', `sha=${fresh.head}`, '-f', `merge_method=${policy.mergeMethod}`]), 'merge');
  } catch {
    // 網路斷線時服務端可能已成功，不自動再送一次。
    throw new OperationError('publicationUnknown');
  }
  if (result.merged !== true) throw new OperationError('publicationUnknown');
  try {
    const mergeCommit = sha(result.sha, 'merge.sha');
    if (mergeCommit === '0'.repeat(40)) throw new OperationError('publicationUnknown');
    const confirmed = readRevision(run, fullRepo, prNumber);
    if (
      confirmed.state !== 'MERGED'
      || confirmed.headRefOid !== fresh.head
      || confirmed.baseRefOid !== fresh.base
      || confirmed.baseRefName !== fresh.baseBranch
      || confirmed.headRefName !== fresh.headBranch
    ) throw new OperationError('publicationUnknown');
    if (confirmed.mergeCommit !== undefined && confirmed.mergeCommit !== null) {
      const confirmedOid = object(confirmed.mergeCommit, 'mergeCommit').oid;
      if (confirmedOid !== mergeCommit) throw new OperationError('publicationUnknown');
    }
    return { snapshot: fresh, decision: latest, merged: true, mergeCommit };
  } catch { throw new OperationError('publicationUnknown'); }
}
