// 檔案用途：協調雙階段圍欄 Outbox 單飛租約、預設分支政策讀取、純核心 evaluate() 防死結裁決、Check Run 寫入與 Webhook 補發規劃；所在層：伺服器端閘門層（不匯入至 src/index.ts）；主要關聯：src/server/webhook.ts、src/server/check-run.ts、src/adapters/webhook-gate.ts、src/gate.ts。
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AsyncForgeReader } from '../adapters/contract.ts';
import {
  MIN_WEBHOOK_SECRET_BYTES,
  planWebhookDeliveryRecovery,
  type DeliveryRecoveryPlan,
} from '../adapters/webhook-gate.ts';
import { evaluate, type Decision, type Reason } from '../gate.ts';
import { InputError, isReviewLatchCheckName, nonBlankString, type Check, type Snapshot } from '../model.ts';
import type { Policy } from '../policy.ts';
import { DEFAULT_CHECK_NAME, GitHubApiError, GitHubAppClient } from './check-run.ts';
import {
  handleWebhookRequest,
  MAX_WEBHOOK_BYTES,
  type FenceCheckOutcome,
  type OutboxItem,
  type OutboxStore,
} from './webhook.ts';

export const MAX_OUTBOX_ATTEMPTS = 3;
export const DEFAULT_RECOVERY_WINDOW_MS = 72 * 60 * 60 * 1_000;
const MAX_BACKOFF_MS = 60_000;
const RECONCILE_BUCKET_MS = 5 * 60 * 1_000;
const SECURITY_HEADER_NAMES = new Set([
  'x-github-event',
  'x-github-delivery',
  'x-hub-signature-256',
  'x-hub-signature',
]);

export type WebhookRecoveryAlert = {
  readonly permanentFailureAlerts: DeliveryRecoveryPlan['permanentFailureAlerts'];
  readonly exhaustedGuids: readonly string[];
};

export type ServerGateOptions = {
  readonly store: OutboxStore;
  readonly client: GitHubAppClient;
  readonly webhookSecret: string;
  readonly checkName?: string;
  readonly maxAttempts?: number;
  readonly retryBackoffMs?: number;
  readonly nowMs?: () => number;
  readonly onRecoveryAlert?: (alert: WebhookRecoveryAlert) => void;
};

export type ProcessOutboxResult = {
  readonly processed: boolean;
  readonly key?: string;
  readonly conclusion?: 'success' | 'failure' | 'requeued' | 'deferred';
  readonly checkRunId?: number;
};

function deriveSyntheticDeliveryUuid(seed: string): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function buildReconcileDeliveryUuid(repo: string, prNumber: number, headSha: string, nowMs: number): string {
  // 同時雜湊完整 repo（小寫）、prNumber、完整 40 碼 headSha 與 5 分鐘對帳視窗，避免共用 headSha 或跨儲存庫同號 PR 在同一個 OutboxStore 去重碰撞。
  const bucket = Math.floor(Math.max(0, nowMs) / RECONCILE_BUCKET_MS);
  return deriveSyntheticDeliveryUuid(`reconcile:${repo.toLowerCase()}:${prNumber}:${headSha.toLowerCase()}:${bucket}`);
}

function isOnlyPendingOrMissingChecks(
  decision: Decision,
  checks: readonly Check[],
  policy: Policy,
): boolean {
  if (decision.ready || decision.reasons.length === 0) return false;
  for (const reason of decision.reasons) {
    if (reason.code === 'checkMissing') continue;
    if (reason.code === 'checkFailed' && reason.detail !== undefined) {
      const required = policy.requiredChecks.find((r) => r.name === reason.detail);
      if (!required) return false;
      const matching = checks.filter(
        (c) => c.name === required.name && (required.appId === null || required.appId === c.appId),
      );
      if (matching.length === 0) continue;
      // 僅在所有同名必要檢查均仍處於 PENDING（無 FAILURE/CANCELLED/TIMED_OUT/ERROR 等終態失敗）時，才保留 in_progress 避免誤踢出 Merge Queue。
      if (matching.every((c) => c.state === 'PENDING' || c.state === 'SUCCESS')) {
        continue;
      }
      return false;
    }
    return false;
  }
  return true;
}

export class ServerGateApp {
  private readonly store: OutboxStore;
  private readonly client: GitHubAppClient;
  private readonly webhookSecret: string;
  private readonly checkName: string;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: number;
  private readonly nowMs: () => number;
  private readonly onRecoveryAlert?: (alert: WebhookRecoveryAlert) => void;

  constructor(options: ServerGateOptions) {
    this.store = options.store;
    this.client = options.client;
    // 啟動時即驗證密鑰長度與檢查名稱非空白，避免設定錯誤時仍通過 /healthz 而在執行期靜默拒收全部事件。
    if (typeof options.webhookSecret !== 'string' || Buffer.byteLength(options.webhookSecret, 'utf8') < MIN_WEBHOOK_SECRET_BYTES) {
      throw new InputError('webhookSecret');
    }
    this.webhookSecret = options.webhookSecret;
    this.checkName = nonBlankString(options.checkName ?? DEFAULT_CHECK_NAME, 'checkName');
    this.maxAttempts = options.maxAttempts ?? MAX_OUTBOX_ATTEMPTS;
    this.retryBackoffMs = options.retryBackoffMs ?? 5_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onRecoveryAlert = options.onRecoveryAlert;
  }

  public async handleHttpWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>) {
    return await handleWebhookRequest({
      rawBody,
      headers,
      secret: this.webhookSecret,
      store: this.store,
      ownAppId: this.client.appId,
      nowMs: this.nowMs(),
    });
  }

  public async processNextOutboxItem(): Promise<ProcessOutboxResult> {
    const item = await this.store.claimNext(this.nowMs());
    if (!item || !item.leaseToken) {
      return { processed: false };
    }
    return await this.processClaimedItem(item, true);
  }

  private computeBackoffMs(failureCount: number): number {
    const exp = Math.min(10, Math.max(0, failureCount));
    return Math.min(MAX_BACKOFF_MS, this.retryBackoffMs * (2 ** exp));
  }

  private prepareSnapshotForGateEvaluation(rawSnapshot: Snapshot, isVerifiedMergeGroup = false): Snapshot {
    // 剔除自身 App 剛掛上的 in_progress Check Run，並在 PR 無合併衝突（MERGEABLE）且非草稿時解除因自身待審核造成的 BLOCKED 死結；
    // 若為已通過父節點／GraphQL 綁定驗證的 merge_group 提交，其合成 head 已整合最新 base，亦允許解除因主幹推進造成的 BEHIND 狀態；
    // 嚴格保留 CONFLICTING / DIRTY 衝突、一般 PR 之 BEHIND、UNKNOWN 與 draft 狀態以維持 fail closed。
    const filteredChecks = rawSnapshot.checks.filter(
      (c) => !(c.appId === this.client.appId && (c.name === this.checkName || isReviewLatchCheckName(c.name))),
    );
    const shouldNormalizeMergeState =
      !rawSnapshot.draft
      && rawSnapshot.state === 'OPEN'
      && rawSnapshot.mergeable === 'MERGEABLE'
      && (rawSnapshot.mergeState === 'BLOCKED' || (isVerifiedMergeGroup && rawSnapshot.mergeState === 'BEHIND'));
    const normalizedMergeState = shouldNormalizeMergeState ? 'CLEAN' : rawSnapshot.mergeState;

    return {
      ...rawSnapshot,
      checks: filteredChecks,
      mergeState: normalizedMergeState,
    };
  }

  private async verifyFence(
    item: OutboxItem,
    leaseToken: string,
    checkRunId: number,
  ): Promise<FenceCheckOutcome> {
    if (this.store.verifyFenceBeforeComplete) {
      return await this.store.verifyFenceBeforeComplete(
        item.key,
        leaseToken,
        item.dirtySeq,
        checkRunId,
        this.nowMs(),
      );
    }
    const latestSeq = await this.store.getDirtySeq(item.key);
    if (latestSeq === null) return 'stale_lease';
    return latestSeq === item.dirtySeq ? 'ok' : 'dirty_advanced';
  }

  private async ackOrEnqueueLateWriteRepair(item: OutboxItem, leaseToken: string): Promise<boolean> {
    const completed = await this.store.ackComplete(item.key, leaseToken, item.dirtySeq);
    if (completed) {
      return true;
    }
    // 只要 completeCheckRun 已送出且 ackComplete 失敗（無論當下 getDirtySeq 是否為 null），都必須無條件補入修復重評項目，
    // 推進 dirtySeq 迫使同時在飛但尚未 ackComplete 的 Worker B 也無法刪除項目，杜絕遲到 PATCH 成為最終可見結論之競態視窗。
    const now = this.nowMs();
    if (item.targetKind === 'merge_group' && this.store.getActiveMergeGroup) {
      const activeMg = await this.store.getActiveMergeGroup(item.repository, item.headSha, now);
      if (activeMg === null) {
        // 該 merge_group 已於佇列中被明確 destroyed 移除，不得因遲到寫入重新復活已銷毀之映射。
        return false;
      }
    }
    const repairUuid = deriveSyntheticDeliveryUuid(
      `late_write_repair:${item.key}:${item.leaseEpoch}:${leaseToken}:${now}`,
    );
    await this.store.enqueueDirty(
      {
        taskKind: item.taskKind,
        targetKind: item.targetKind,
        installationId: item.installationId,
        repository: item.repository,
        headSha: item.headSha,
        prNumber: item.prNumber,
        prNumbers: item.prNumbers,
        expectedBaseSha: item.expectedBaseSha,
        expectedBaseShaPrefix: item.expectedBaseShaPrefix,
        pinnedPrShas: item.pinnedPrShas,
        event: 'late_write_repair',
      },
      repairUuid,
      now,
      item.targetKind === 'merge_group'
        ? { recordDelivery: false, onlyIfActiveMergeGroup: true }
        : { recordDelivery: false },
    );
    return false;
  }

  private async processPrLookupItem(
    item: OutboxItem,
    leaseToken: string,
    allowChain: boolean,
  ): Promise<ProcessOutboxResult> {
    try {
      const prNumber = item.prNumber ?? item.prNumbers[0];
      if (prNumber === undefined) {
        await this.store.ackComplete(item.key, leaseToken, item.dirtySeq);
        return { processed: true, key: item.key };
      }
      const token = await this.client.createScopedInstallationToken(item.installationId, item.repository);
      const reader = this.client.createReadOnlyForgeReader(token);
      const rev = await reader.readRevision(item.repository, prNumber);
      const now = this.nowMs();
      let dirtiedMergeGroups = 0;
      let handledCrossInvalidationAtomically = false;
      if (rev.state === 'OPEN') {
        const syntheticId = deriveSyntheticDeliveryUuid(
          `pr_lookup:${item.key}:${item.dirtySeq}:${prNumber}:${rev.head}`,
        );
        const queued = await this.store.enqueueDirty(
          {
            taskKind: 'evaluate_head',
            targetKind: 'pull_request_head',
            installationId: item.installationId,
            repository: item.repository,
            headSha: rev.head,
            prNumber,
            prNumbers: [prNumber],
            event: 'issue_comment',
          },
          syntheticId,
          now,
          // 內部衍生之 pr_lookup 合成 ID 不屬於外部 X-GitHub-Delivery，不得佔用 65,536 筆外部重放快取或於滿載時卡死重試。
          { recordDelivery: false, crossInvalidatePrNumbers: [prNumber] },
        );
        if (queued.invalidatedMergeGroups !== undefined) {
          dirtiedMergeGroups += queued.invalidatedMergeGroups.length;
          handledCrossInvalidationAtomically = true;
        }
      }
      if (!handledCrossInvalidationAtomically && this.store.listActiveMergeGroups) {
        // PR 頂層 issue_comment（如 Codex / Gemini 阻擋摘要或配額錯誤）亦會影響包含該 PR 的活躍 merge_group，必須一併重驗且不復活已銷毀項目。
        const activeMergeGroups = await this.store.listActiveMergeGroups(item.repository, now);
        for (const mg of activeMergeGroups) {
          if (!mg.prNumbers.includes(prNumber)) continue;
          const mgSyntheticId = deriveSyntheticDeliveryUuid(
            `pr_lookup_mg:${item.key}:${item.dirtySeq}:${prNumber}:${mg.headSha}`,
          );
          await this.store.enqueueDirty(
            {
              taskKind: 'evaluate_head',
              targetKind: 'merge_group',
              installationId: mg.installationId,
              repository: mg.repository,
              headSha: mg.headSha,
              prNumber: mg.prNumbers[0],
              prNumbers: mg.prNumbers,
              baseBranch: mg.baseBranch,
              expectedBaseSha: mg.expectedBaseSha,
              expectedBaseShaPrefix: mg.expectedBaseShaPrefix,
              pinnedPrShas: mg.pinnedPrShas,
              event: 'issue_comment',
            },
            mgSyntheticId,
            now,
            { recordDelivery: false, onlyIfActiveMergeGroup: true },
          );
          dirtiedMergeGroups += 1;
        }
      }
      const acked = await this.store.ackComplete(item.key, leaseToken, item.dirtySeq);
      if (!acked) {
        return { processed: true, key: item.key, conclusion: 'requeued' };
      }
      if (allowChain && (rev.state === 'OPEN' || dirtiedMergeGroups > 0)) {
        const next = await this.store.claimNext(this.nowMs());
        if (next && next.leaseToken) {
          return await this.processClaimedItem(next, false);
        }
      }
      return { processed: true, key: item.key };
    } catch {
      const backoff = this.computeBackoffMs(item.invalidationAttempts);
      if (this.store.releaseForInvalidationRetry) {
        await this.store.releaseForInvalidationRetry(item.key, leaseToken, backoff, this.nowMs());
      } else {
        await this.store.releaseWithRetry(item.key, leaseToken, backoff, this.nowMs());
      }
      return { processed: true, key: item.key, conclusion: 'requeued' };
    }
  }

  private async processRepoFanoutItem(
    item: OutboxItem,
    leaseToken: string,
    allowChain: boolean,
  ): Promise<ProcessOutboxResult> {
    try {
      const token = await this.client.createScopedInstallationToken(item.installationId, item.repository);
      const openPrs = await this.client.listRecentOpenPulls(item.repository, token);
      const now = this.nowMs();
      for (const pr of openPrs) {
        const syntheticId = deriveSyntheticDeliveryUuid(
          `fanout:${item.key}:${item.dirtySeq}:${pr.number}:${pr.headSha}`,
        );
        await this.store.enqueueDirty(
          {
            taskKind: 'evaluate_head',
            targetKind: 'pull_request_head',
            installationId: item.installationId,
            repository: item.repository,
            headSha: pr.headSha,
            prNumber: pr.number,
            prNumbers: [pr.number],
            event: 'policy_fanout',
          },
          syntheticId,
          now,
          { recordDelivery: false },
        );
      }
      let dirtiedMergeGroups = 0;
      if (this.store.listActiveMergeGroups) {
        // 預設分支政策變更或依賴 PR 關閉扇出時，該儲存庫內所有佇列中的活躍 merge_group 也必須依新政策重驗。
        const activeMergeGroups = await this.store.listActiveMergeGroups(item.repository, now);
        for (const mg of activeMergeGroups) {
          const mgSyntheticId = deriveSyntheticDeliveryUuid(
            `fanout_mg:${item.key}:${item.dirtySeq}:${mg.headSha}`,
          );
          await this.store.enqueueDirty(
            {
              taskKind: 'evaluate_head',
              targetKind: 'merge_group',
              installationId: mg.installationId,
              repository: mg.repository,
              headSha: mg.headSha,
              prNumber: mg.prNumbers[0],
              prNumbers: mg.prNumbers,
              baseBranch: mg.baseBranch,
              expectedBaseSha: mg.expectedBaseSha,
              expectedBaseShaPrefix: mg.expectedBaseShaPrefix,
              pinnedPrShas: mg.pinnedPrShas,
              event: 'policy_fanout',
            },
            mgSyntheticId,
            now,
            { recordDelivery: false, onlyIfActiveMergeGroup: true },
          );
          dirtiedMergeGroups += 1;
        }
      }
      const acked = await this.store.ackComplete(item.key, leaseToken, item.dirtySeq);
      if (!acked) {
        return { processed: true, key: item.key, conclusion: 'requeued' };
      }
      if (allowChain && (openPrs.length > 0 || dirtiedMergeGroups > 0)) {
        const next = await this.store.claimNext(this.nowMs());
        if (next && next.leaseToken) {
          return await this.processClaimedItem(next, false);
        }
      }
      return { processed: true, key: item.key };
    } catch {
      const backoff = this.computeBackoffMs(item.invalidationAttempts);
      if (this.store.releaseForInvalidationRetry) {
        await this.store.releaseForInvalidationRetry(item.key, leaseToken, backoff, this.nowMs());
      } else {
        await this.store.releaseWithRetry(item.key, leaseToken, backoff, this.nowMs());
      }
      return { processed: true, key: item.key, conclusion: 'requeued' };
    }
  }

  private async processClaimedItem(item: OutboxItem, allowChain: boolean): Promise<ProcessOutboxResult> {
    const leaseToken = item.leaseToken!;
    if (item.taskKind === 'pr_lookup') {
      return await this.processPrLookupItem(item, leaseToken, allowChain);
    }
    if (item.taskKind === 'repo_fanout') {
      return await this.processRepoFanoutItem(item, leaseToken, allowChain);
    }

    let token: string | null = null;
    let checkRunId: number | null = item.needsInvalidation ? null : item.checkRunId;

    // 階段 1：取得最小權限安裝權杖並確保預讀 POST in_progress Check Run 已落地；若失敗絕不可刪除 Outbox 項目。
    // 若活躍 merge_group 先前因外部 CI 尚在 PENDING 而延後保留 in_progress Check Run，僅在非 needsInvalidation 時原子領出（pop）沿用；
    // 領出同時即清除持久化欄位，避免過期租約回收或後續失敗路徑誤沿用舊／已完成 Check Run。
    try {
      token = await this.client.createScopedInstallationToken(item.installationId, item.repository);
      if (item.targetKind === 'merge_group') {
        let poppedPendingId: number | null = null;
        if (this.store.takePendingMergeGroupCheckRun) {
          poppedPendingId = await this.store.takePendingMergeGroupCheckRun(item.repository, item.headSha, this.nowMs());
        } else if (this.store.getActiveMergeGroup) {
          const activeMg = await this.store.getActiveMergeGroup(item.repository, item.headSha, this.nowMs());
          if (
            activeMg?.pendingCheckRunId !== undefined
            && activeMg.pendingCheckRunId !== null
            && Number.isSafeInteger(activeMg.pendingCheckRunId)
            && activeMg.pendingCheckRunId >= 1
          ) {
            poppedPendingId = activeMg.pendingCheckRunId;
          }
          if (poppedPendingId !== null && this.store.setPendingMergeGroupCheckRun) {
            await this.store.setPendingMergeGroupCheckRun(item.repository, item.headSha, null, this.nowMs());
          }
        }
        if (!item.needsInvalidation && checkRunId === null && poppedPendingId !== null) {
          checkRunId = poppedPendingId;
        }
      }
      if (checkRunId === null) {
        checkRunId = await this.client.createCheckRunInProgress({
          repo: item.repository,
          token,
          headSha: item.headSha,
          checkName: this.checkName,
        });
      }
      if (this.store.recordInProgress) {
        const recorded = await this.store.recordInProgress(
          item.key,
          leaseToken,
          checkRunId,
          item.dirtySeq,
          this.nowMs(),
        );
        if (!recorded) {
          // 租約已過期或被其他 Worker 接手，立刻中止且絕不發送未受圍欄保護的 Check Run 寫入。
          return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
        }
      }
    } catch {
      const backoff = this.computeBackoffMs(item.invalidationAttempts);
      if (this.store.releaseForInvalidationRetry) {
        await this.store.releaseForInvalidationRetry(item.key, leaseToken, backoff, this.nowMs());
      } else {
        await this.store.releaseWithRetry(item.key, leaseToken, backoff, this.nowMs());
      }
      return { processed: true, key: item.key, conclusion: 'requeued' };
    }

    // 階段 2：從預設分支載入政策（支援 .github/reviewlatch.json 回退），無效或缺失政策直接 fail closed。
    let policy: Policy;
    try {
      policy = await this.client.fetchDefaultBranchPolicy(item.repository, token);
    } catch (err) {
      const isDeterministicPolicyError =
        err instanceof InputError || (err instanceof GitHubApiError && err.status === 404);
      if (isDeterministicPolicyError) {
        const fence = await this.verifyFence(item, leaseToken, checkRunId);
        if (fence !== 'ok') {
          return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
        }
        try {
          await this.client.completeCheckRun({
            repo: item.repository,
            token,
            checkRunId,
            failureSummary: 'Invalid or missing default-branch policy (reviewlatch.json / .github/reviewlatch.json).',
          });
        } catch {
          await this.store.releaseWithRetry(item.key, leaseToken, this.computeBackoffMs(item.snapshotAttempts), this.nowMs());
          return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
        }
        const completed = await this.ackOrEnqueueLateWriteRepair(item, leaseToken);
        return {
          processed: true,
          key: item.key,
          conclusion: completed ? 'failure' : 'requeued',
          checkRunId,
        };
      }
      return await this.handleTransientSnapshotFailure(item, leaseToken, token, checkRunId);
    }

    // 階段 3：透過唯讀 AsyncForgeReader 抓取最新 PR 快照並執行純核心 evaluate()，完成前必須通過雙階段租約圍欄檢查。
    let resolvedConclusion: 'success' | 'failure' = 'failure';
    try {
      const reader: AsyncForgeReader = this.client.createReadOnlyForgeReader(token);
      const prNumbers = await this.client.listOpenPullNumbersForHead(item.repository, item.headSha, token);
      const fallbackPrs = item.prNumbers.length > 0
        ? [...item.prNumbers]
        : item.prNumber !== undefined
          ? [item.prNumber]
          : [];
      // merge_group 模式下必須聯集 fallbackPrs（佇列綁定的原始 PR），防止他人另開共用同一合成 head.sha 的開放 PR 遮蔽佇列中的目標 PR。
      const targetPrs = item.targetKind === 'merge_group'
        ? [...new Set([...prNumbers, ...fallbackPrs])]
        : prNumbers.length > 0
          ? prNumbers
          : fallbackPrs;

      let finalDecision: Decision | null = null;
      let gateFailureTitle: string | null = null;
      let gateFailureSummary: string | null = null;
      const normalizedTargetSha = item.headSha.toLowerCase();

      if (targetPrs.length === 0) {
        if (item.targetKind === 'merge_group') {
          gateFailureTitle = 'ReviewLatch gate blocked (merge_group_unresolvable)';
          gateFailureSummary =
            'not_ready: merge_group_unresolvable (unable to resolve pull request number from merge_group commit or head_ref).';
        } else {
          finalDecision = { ready: false, reasons: [{ code: 'closed' }], reviewers: [] };
        }
      } else {
        const decisions: Array<{ decision: Decision; checks: readonly Check[] }> = [];
        let supersededInMergeGroup = false;
        let unverifiedInMergeGroup = false;
        // merge_group 合成合併提交的 requiredChecks 跑在 item.headSha 上而非原 PR head；必須以 item.headSha 的檢查狀態做放行裁決。
        const mergeGroupChecks = item.targetKind === 'merge_group'
          ? await this.client.listCombinedChecksForCommit(item.repository, item.headSha, token)
          : null;
        const expectedBase = item.expectedBaseSha ?? item.expectedBaseShaPrefix ?? null;

        for (const prNum of targetPrs) {
          const rawSnapshot = await reader.collectSnapshot(item.repository, prNum, policy, {
            includeDependents: true,
          });
          // GitHub 在背景尚未完成 mergeable 計算時會暫時回傳 mergeable: null（UNKNOWN）；允許有限度退避重試，耗盡後仍 fail closed。
          if (
            rawSnapshot.state === 'OPEN'
            && !rawSnapshot.draft
            && rawSnapshot.mergeable === 'UNKNOWN'
            && item.snapshotAttempts + 1 < this.maxAttempts
          ) {
            throw new Error('snapshot_mergeable_unknown');
          }
          if (item.targetKind !== 'merge_group') {
            if (rawSnapshot.head.toLowerCase() !== normalizedTargetSha) {
              if (prNumbers.length > 0) {
                // listOpenPullNumbersForHead 剛看到該 PR 位於 targetSha，毫秒內又推進至新 HEAD，拋出例外觸發暫時性重試重新列舉。
                throw new Error('snapshot_head_changed_during_eval');
              }
              // fallbackPrs 中的 PR 已推進至新 HEAD（例如 BBBB），絕不可拿新 HEAD 的通過快照去認證舊歷史祖先 commit（AAAA）。
              continue;
            }
            const evalSnapshot = this.prepareSnapshotForGateEvaluation(rawSnapshot, false);
            decisions.push({
              decision: evaluate(evalSnapshot, policy, { purpose: 'merge', releaseAuthorized: false }),
              checks: evalSnapshot.checks,
            });
          } else {
            const snapshotPrHeadSha = rawSnapshot.head.toLowerCase();
            const pinnedPrSha = item.pinnedPrShas?.[prNum]?.toLowerCase();
            if (pinnedPrSha && snapshotPrHeadSha !== pinnedPrSha) {
              // 同一 merge_group 提交先前已釘選特定 PR HEAD SHA，PR 推進後必須立即以 head_superseded fail closed。
              supersededInMergeGroup = true;
              break;
            }
            const binding = await this.client.verifyMergeGroupCommitBinding(
              item.repository,
              prNum,
              item.headSha,
              expectedBase,
              snapshotPrHeadSha,
              token,
            );
            if (binding === 'unverified') {
              unverifiedInMergeGroup = true;
              break;
            }
            if (binding !== 'verified') {
              supersededInMergeGroup = true;
              break;
            }
            if (this.store.pinMergeGroupPrSha) {
              const pinnedOk = await this.store.pinMergeGroupPrSha(
                item.repository,
                item.headSha,
                prNum,
                snapshotPrHeadSha,
                this.nowMs(),
              );
              if (!pinnedOk) {
                // 併發期間該 PR 已被釘選至其他 SHA 或 merge_group 已被銷毀，維持 fail closed 不予放行。
                supersededInMergeGroup = true;
                break;
              }
            }
            const snapshotForMergeGroup: Snapshot =
              mergeGroupChecks !== null && snapshotPrHeadSha !== normalizedTargetSha
                ? { ...rawSnapshot, checks: mergeGroupChecks }
                : rawSnapshot;
            const evalSnapshot = this.prepareSnapshotForGateEvaluation(snapshotForMergeGroup, true);
            decisions.push({
              decision: evaluate(evalSnapshot, policy, { purpose: 'merge', releaseAuthorized: false }),
              checks: evalSnapshot.checks,
            });
          }
        }

        if (unverifiedInMergeGroup) {
          gateFailureTitle = 'ReviewLatch gate blocked (merge_group_unverified)';
          gateFailureSummary =
            'not_ready: merge_group_unverified (unable to verify merge_group commit parent binding).';
        } else if (supersededInMergeGroup || decisions.length === 0) {
          gateFailureTitle = 'ReviewLatch gate blocked (head_superseded)';
          gateFailureSummary =
            'not_ready: head_superseded (pull request head moved past evaluated commit).';
        } else {
          const mergedReviewers = [...new Set(decisions.flatMap((entry) => entry.decision.reviewers))].sort();
          // 多個開放 PR 共用同一 headSha 時，任何一個被阻擋即整體 fail closed。
          const blocked = decisions.filter((entry) => !entry.decision.ready);
          if (blocked.length === 0) {
            finalDecision = { ready: true, reasons: [], reviewers: mergedReviewers };
          } else if (
            item.targetKind === 'merge_group'
            && blocked.every((entry) => isOnlyPendingOrMissingChecks(entry.decision, entry.checks, policy))
          ) {
            // 在 GitHub Merge Queue 上若於外部 CI 仍在 PENDING / 尚未啟動時 PATCH conclusion: failure，會立即將 PR 踢出佇列；
            // 所有非檢查閘門皆已通過時改為維持 in_progress 並紀錄 checkRunId，等待 check_run.completed / status 或對帳重評。
            const fence = await this.verifyFence(item, leaseToken, checkRunId);
            if (fence !== 'ok') {
              return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
            }
            if (this.store.setPendingMergeGroupCheckRun) {
              await this.store.setPendingMergeGroupCheckRun(item.repository, item.headSha, checkRunId, this.nowMs());
            }
            const completed = await this.ackOrEnqueueLateWriteRepair(item, leaseToken);
            return {
              processed: true,
              key: item.key,
              conclusion: completed ? 'deferred' : 'requeued',
              checkRunId,
            };
          } else {
            const combinedReasons: Reason[] = [];
            for (const b of blocked) combinedReasons.push(...b.decision.reasons);
            finalDecision = { ready: false, reasons: combinedReasons, reviewers: mergedReviewers };
          }
        }
      }

      // 雙階段圍欄檢查：送出 PATCH completeCheckRun 前原子確認仍持有有效租約且 dirtySeq 未推進；
      // 若租約已失落或 dirtySeq 已更新，絕不呼叫 completeCheckRun，亦絕不在釋放租約後無圍欄呼叫 createCheckRunInProgress。
      const fence = await this.verifyFence(item, leaseToken, checkRunId);
      if (fence !== 'ok') {
        return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
      }

      if (gateFailureSummary !== null) {
        await this.client.completeCheckRun({
          repo: item.repository,
          token,
          checkRunId,
          failureTitle: gateFailureTitle ?? 'ReviewLatch gate failed closed',
          failureSummary: gateFailureSummary,
        });
        resolvedConclusion = 'failure';
      } else if (finalDecision !== null) {
        await this.client.completeCheckRun({
          repo: item.repository,
          token,
          checkRunId,
          decision: finalDecision,
        });
        resolvedConclusion = finalDecision.ready ? 'success' : 'failure';
      }
    } catch {
      return await this.handleTransientSnapshotFailure(item, leaseToken, token, checkRunId);
    }

    // pendingCheckRunId 已在階段 1 原子領出（僅於 deferred 分支重新寫回），完成後直接執行 ack / 遲到寫入修復。
    const completed = await this.ackOrEnqueueLateWriteRepair(item, leaseToken);
    if (!completed) {
      // ackOrEnqueueLateWriteRepair 已確保 store 內保留或補入 needsInvalidation = true 的重評項目，交由下一位持有租約者發送 in_progress。
      return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
    }

    return {
      processed: true,
      key: item.key,
      conclusion: resolvedConclusion,
      checkRunId,
    };
  }

  private async handleTransientSnapshotFailure(
    item: OutboxItem,
    leaseToken: string,
    token: string,
    checkRunId: number,
  ): Promise<ProcessOutboxResult> {
    const nextSnapshotAttempts = item.snapshotAttempts + 1;
    if (nextSnapshotAttempts >= this.maxAttempts) {
      const fence = await this.verifyFence(item, leaseToken, checkRunId);
      if (fence !== 'ok') {
        return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
      }
      try {
        await this.client.completeCheckRun({
          repo: item.repository,
          token,
          checkRunId,
          failureSummary: 'Gate failed closed due to remote API or snapshot validation error after maximum retries.',
        });
      } catch {
        // 若 PATCH failure 本身也遭遇暫時性網路錯誤，保留 Outbox 項目與 in_progress Check Run 繼續退避重試。
        await this.store.releaseWithRetry(item.key, leaseToken, this.computeBackoffMs(nextSnapshotAttempts), this.nowMs());
        return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
      }
      const completed = await this.ackOrEnqueueLateWriteRepair(item, leaseToken);
      return {
        processed: true,
        key: item.key,
        conclusion: completed ? 'failure' : 'requeued',
        checkRunId,
      };
    }

    await this.store.releaseWithRetry(item.key, leaseToken, this.computeBackoffMs(nextSnapshotAttempts - 1), this.nowMs());
    return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
  }

  public async reconcileOpenPulls(installationId: number, repo: string): Promise<number> {
    // 定期對帳掃描：分頁列舉所有活躍開放 PR 並納入 pr.number 合成唯一 UUID，避免共用 headSha 的不同 PR 碰撞漏列。
    const token = await this.client.createScopedInstallationToken(installationId, repo);
    const openPrs = await this.client.listRecentOpenPulls(repo, token);
    const now = this.nowMs();
    let enqueued = 0;
    for (const pr of openPrs) {
      const syntheticDelivery = buildReconcileDeliveryUuid(repo, pr.number, pr.headSha, now);
      const res = await this.store.enqueueDirty(
        {
          taskKind: 'evaluate_head',
          targetKind: 'pull_request_head',
          installationId,
          repository: repo,
          headSha: pr.headSha,
          prNumber: pr.number,
          prNumbers: [pr.number],
          event: 'reconcile',
        },
        syntheticDelivery,
        now,
        // 定期對帳已有佇列狀態去重，不寫入 24h deliveries 快取以免大量開放 PR 排擠真實 Webhook 配額。
        { ephemeralDelivery: true },
      );
      if (!res.deduplicated) {
        enqueued += 1;
      }
    }
    if (this.store.listActiveMergeGroups) {
      // 定期對帳同時補排活躍 merge_group，以修復遺漏的 Webhook 或新開啟的堆疊依賴 PR，且絕不復活已銷毀的紀錄。
      const activeMergeGroups = await this.store.listActiveMergeGroups(repo, now);
      for (const mg of activeMergeGroups) {
        const mgSyntheticDelivery = buildReconcileDeliveryUuid(repo, mg.prNumbers[0] ?? 0, mg.headSha, now);
        const res = await this.store.enqueueDirty(
          {
            taskKind: 'evaluate_head',
            targetKind: 'merge_group',
            installationId: mg.installationId,
            repository: mg.repository,
            headSha: mg.headSha,
            prNumber: mg.prNumbers[0],
            prNumbers: mg.prNumbers,
            baseBranch: mg.baseBranch,
            expectedBaseSha: mg.expectedBaseSha,
            expectedBaseShaPrefix: mg.expectedBaseShaPrefix,
            pinnedPrShas: mg.pinnedPrShas,
            event: 'reconcile',
          },
          mgSyntheticDelivery,
          now,
          { ephemeralDelivery: true, onlyIfActiveMergeGroup: true },
        );
        if (!res.deduplicated) {
          enqueued += 1;
        }
      }
    }
    return enqueued;
  }

  public async pollAndRedeliverFailedWebhooks(maxAgeMs = DEFAULT_RECOVERY_WINDOW_MS): Promise<number> {
    const deliveries = await this.client.listRecentDeliveries();
    const now = this.nowMs();
    const knownOutboxGuids = this.store.getKnownDeliveryIds
      ? await this.store.getKnownDeliveryIds(now)
      : new Set<string>();
    // 透過純規劃器過濾永久性 4xx（400/401/403/404/410/413/422）、已成功或已入列之 GUID，以及達重送上限之 GUID。
    const plan = planWebhookDeliveryRecovery({
      deliveries,
      knownOutboxGuids,
      nowMs: now,
      retentionWindowMs: maxAgeMs,
    });
    if (
      this.onRecoveryAlert
      && (plan.permanentFailureAlerts.length > 0 || plan.exhaustedGuids.length > 0)
    ) {
      this.onRecoveryAlert({
        permanentFailureAlerts: plan.permanentFailureAlerts,
        exhaustedGuids: plan.exhaustedGuids,
      });
    }
    let retried = 0;
    for (const deliveryId of plan.redeliverDeliveryIds) {
      await this.client.redeliverAppDelivery(deliveryId);
      retried += 1;
    }
    return retried;
  }
}

function hasDuplicateSecurityHeader(rawHeaders: readonly string[]): boolean {
  const seen = new Set<string>();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]?.toLowerCase();
    if (!name || !SECURITY_HEADER_NAMES.has(name)) continue;
    if (seen.has(name)) return true;
    seen.add(name);
  }
  return false;
}

export function createWebhookHttpServer(app: Pick<ServerGateApp, 'handleHttpWebhook'>): http.Server {
  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';

    if (method === 'GET' && url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (method !== 'POST' || url !== '/webhook') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    if (Array.isArray(req.rawHeaders) && hasDuplicateSecurityHeader(req.rawHeaders)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'duplicate_security_header' }));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('error', () => {
      aborted = true;
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'request_stream_error' }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_WEBHOOK_BYTES) {
        aborted = true;
        // 必須等待 413 回應完整送出後再銷毀底層連線，避免同步 req.destroy() 發送 TCP RST 截斷回應主體。
        res.once('finish', () => req.destroy());
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload_too_large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers[k.toLowerCase()] = v;
        else if (Array.isArray(v)) headers[k.toLowerCase()] = v[0];
      }
      void app
        .handleHttpWebhook(Buffer.concat(chunks), headers)
        .then((result) => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(result.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result.body));
        })
        .catch(() => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal_error' }));
        });
    });
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  return server;
}
