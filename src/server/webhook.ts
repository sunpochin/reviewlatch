// 檔案用途：實作 GitHub App Webhook HMAC-SHA256 驗簽、自我迴圈攔截分類、202 前 fsync 持久寫前 Outbox、雙階段租約圍欄與 24 小時去重；所在層：伺服器端閘門層（不匯入至 src/index.ts）；主要關聯：docs/rfc-github-app-server-gate.md、src/adapters/webhook-gate.ts、src/server/app.ts、src/adapters/contract.ts。
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { validateRepositoryPath } from '../adapters/contract.ts';
import {
  classifyGitHubWebhook,
  DEFAULT_MAX_WEBHOOK_BODY_BYTES,
  DEFAULT_SEEN_DELIVERY_CAPACITY,
  makeMergeGroupMappingKey,
  verifyGitHubWebhookSignature,
  type ActiveMergeGroupMapping,
  type DirtyTargetKind,
  type WebhookClassification,
  type WebhookCryptoHooks,
} from '../adapters/webhook-gate.ts';
import {
  InputError,
  integer,
  isPlainObject,
  nonBlankString,
  object,
  parseStrictJson,
  sha,
  UNKNOWN_COMMIT_SHA,
} from '../model.ts';

// 與純核心 DEFAULT_MAX_WEBHOOK_BODY_BYTES（5 MiB）對齊，避免合法的大型 push/check_run Webhook 遭提前 413 拒收。
export const MAX_WEBHOOK_BYTES = DEFAULT_MAX_WEBHOOK_BODY_BYTES;
export const DEFAULT_DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LEASE_TTL_MS = 60_000;
export const COMPLETION_WRITE_WINDOW_MS = 30_000;

export type ActiveMergeGroupRecord = ActiveMergeGroupMapping;
export const makeMergeGroupKey = makeMergeGroupMappingKey;

const SHA256_HEADER_RE = /^sha256=([0-9a-f]{64})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPECTED_BASE_SHA_PREFIX_RE = /^[0-9a-f]{7,64}$/i;
const FULL_SHA40_RE = /^[0-9a-f]{40}$/i;

const NATIVE_CRYPTO_HOOKS: WebhookCryptoHooks = {
  hmacSha256: (secretBytes, messageBytes) =>
    Uint8Array.from(createHmac('sha256', secretBytes).update(messageBytes).digest()),
  timingSafeEqual: (a, b) => a.byteLength === b.byteLength && timingSafeEqual(a, b),
};

export type OutboxTaskKind = 'evaluate_head' | 'pr_lookup' | 'repo_fanout';

export type DirtyTarget = {
  readonly installationId: number;
  readonly repository: string;
  readonly headSha: string;
  readonly prNumber?: number;
  readonly prNumbers?: readonly number[];
  readonly baseBranch?: string | null;
  readonly expectedBaseSha?: string | null;
  readonly expectedBaseShaPrefix?: string | null;
  readonly pinnedPrShas?: Readonly<Record<number, string>>;
  readonly supersededHeadSha?: string | null;
  readonly triggerRepoFanout?: boolean;
  readonly taskKind?: OutboxTaskKind;
  readonly targetKind?: DirtyTargetKind;
  readonly event: string;
};

export type OutboxItem = {
  readonly key: string;
  readonly taskKind: OutboxTaskKind;
  readonly targetKind: DirtyTargetKind;
  readonly installationId: number;
  readonly repository: string;
  readonly headSha: string;
  readonly prNumber?: number;
  readonly prNumbers: readonly number[];
  readonly expectedBaseSha?: string | null;
  readonly expectedBaseShaPrefix?: string | null;
  readonly pinnedPrShas?: Readonly<Record<number, string>>;
  readonly dirtySeq: number;
  readonly attempts: number;
  readonly invalidationAttempts: number;
  readonly snapshotAttempts: number;
  readonly needsInvalidation: boolean;
  readonly checkRunId: number | null;
  readonly snapshotSeq: number | null;
  readonly updatedAtMs: number;
  readonly processingUntilMs: number;
  readonly leaseEpoch: number;
  readonly leaseToken: string | null;
};

export type FenceCheckOutcome = 'ok' | 'dirty_advanced' | 'stale_lease';

export type EnqueueDirtyOptions = {
  // 於同一筆 Outbox 原子交易內同步使包含指定 PR 的活躍 merge_group 失效重評，且絕不新建或復活已銷毀的 state.mergeGroups 紀錄。
  readonly crossInvalidatePrNumbers?: readonly number[];
  // 為 true 時於同一筆交易內失效該儲存庫全部活躍 merge_group 與進行中 evaluate_head 項目（供預設分支政策變更 fanout 使用）。
  readonly crossInvalidateAllForRepo?: boolean;
  // 為 true 時僅在 state.mergeGroups 仍存在該紀錄時才入列，防止背景扇出或遲到寫入修復在併發銷毀後復活 merge_group。
  readonly onlyIfActiveMergeGroup?: boolean;
  // 為 true 時不讀寫 24h deliveries 去重快取（供內部定期 reconcileOpenPulls 使用），避免大量開放 PR 耗盡 65,536 筆外部 Webhook 容量。
  readonly ephemeralDelivery?: boolean;
  // 預設 true；為 false 時跳過 24h deliveries 快取讀寫但仍強制遞增 dirtySeq，避免內部扇出與遲到寫入修復耗盡外部 Webhook 去重容量或因滿載拋錯。
  readonly recordDelivery?: boolean;
};

export type EnqueueDirtyResult = {
  readonly deduplicated: boolean;
  readonly dirtySeq: number;
  readonly key: string;
  readonly invalidatedMergeGroups?: readonly ActiveMergeGroupRecord[];
};

export interface OutboxStore {
  enqueueDirty(
    target: DirtyTarget,
    deliveryId: string,
    nowMs?: number,
    options?: EnqueueDirtyOptions,
  ): Promise<EnqueueDirtyResult>;
  claimNext(nowMs?: number, leaseTtlMs?: number): Promise<OutboxItem | null>;
  getDirtySeq(key: string): Promise<number | null>;
  ackComplete(key: string, leaseToken: string, expectedDirtySeq: number): Promise<boolean>;
  releaseWithRetry(key: string, leaseToken: string, backoffMs: number, nowMs?: number): Promise<void>;
  recordInProgress?(
    key: string,
    leaseToken: string,
    checkRunId: number,
    snapshotSeq: number,
    nowMs?: number,
  ): Promise<boolean>;
  verifyFenceBeforeComplete?(
    key: string,
    leaseToken: string,
    expectedDirtySeq: number,
    checkRunId: number,
    nowMs?: number,
  ): Promise<FenceCheckOutcome>;
  releaseForInvalidationRetry?(
    key: string,
    leaseToken: string,
    backoffMs: number,
    nowMs?: number,
  ): Promise<void>;
  getKnownDeliveryIds?(nowMs?: number): Promise<ReadonlySet<string>>;
  registerMergeGroup?(record: ActiveMergeGroupRecord, nowMs?: number): Promise<void>;
  pinMergeGroupPrSha?(
    repository: string,
    headSha: string,
    prNumber: number,
    prHeadSha: string,
    nowMs?: number,
  ): Promise<boolean>;
  setPendingMergeGroupCheckRun?(
    repository: string,
    headSha: string,
    checkRunId: number | null,
    nowMs?: number,
  ): Promise<boolean>;
  // 原子讀取並清除暫掛的 merge_group Check Run ID，防止過期租約接手或失敗路徑重複沿用已完成 Check Run。
  takePendingMergeGroupCheckRun?(
    repository: string,
    headSha: string,
    nowMs?: number,
  ): Promise<number | null>;
  destroyMergeGroup?(
    repository: string,
    headSha: string,
    deliveryId: string,
    nowMs?: number,
  ): Promise<{ deduplicated: boolean; removed: boolean }>;
  getActiveMergeGroup?(repository: string, headSha: string, nowMs?: number): Promise<ActiveMergeGroupRecord | null>;
  listActiveMergeGroups?(repository: string, nowMs?: number): Promise<readonly ActiveMergeGroupRecord[]>;
}

export function makeTargetKey(
  repository: string,
  headSha: string,
  taskKind: OutboxTaskKind = 'evaluate_head',
  prNumber?: number,
): string {
  const repoLower = repository.toLowerCase();
  if (taskKind === 'pr_lookup') {
    const num = integer(prNumber, 'prNumber', 1);
    return `${repoLower}#pr:${num}`;
  }
  if (taskKind === 'repo_fanout') {
    return `${repoLower}#fanout:open_prs`;
  }
  // 以 (repository, headSha) 作為唯一鎖定鍵，符合 docs/rfc-github-app-server-gate.md 對靜態 Ruleset Check Run 的多 PR 隔離要求。
  return `${repoLower}#${headSha.toLowerCase()}`;
}

export function verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!secret || typeof signatureHeader !== 'string') return false;
  const match = SHA256_HEADER_RE.exec(signatureHeader);
  if (!match) return false;
  // 僅針對原始位元組計算 HMAC-SHA256，嚴格忽略舊版 SHA-1 X-Hub-Signature。
  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const actualBuf = Buffer.from(match[1]!, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return timingSafeEqual(expectedBuf, actualBuf);
}

export function parseDeliveryId(header: string | undefined): string {
  if (typeof header !== 'string' || !UUID_RE.test(header.trim())) {
    throw new InputError('deliveryId');
  }
  return header.trim().toLowerCase();
}

function mergePrNumbers(
  existing: readonly number[],
  incomingList: readonly number[] | undefined,
  incomingSingle: number | undefined,
): number[] {
  const merged = new Set<number>(existing);
  if (incomingList) {
    for (const n of incomingList) {
      merged.add(integer(n, 'prNumber', 1));
    }
  }
  if (incomingSingle !== undefined) {
    merged.add(integer(incomingSingle, 'prNumber', 1));
  }
  return [...merged].sort((a, b) => a - b);
}

function sanitizeExpectedBaseSha(raw: unknown): string | null {
  if (typeof raw !== 'string' || !FULL_SHA40_RE.test(raw)) return null;
  return raw.toLowerCase();
}

function sanitizeExpectedBaseShaPrefix(raw: unknown): string | null {
  if (typeof raw !== 'string' || !EXPECTED_BASE_SHA_PREFIX_RE.test(raw)) return null;
  return raw.toLowerCase();
}

function sanitizePinnedPrShas(raw: unknown): Record<number, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<number, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[1-9]\d*$/.test(k)) continue;
    const prNum = Number(k);
    if (
      Number.isSafeInteger(prNum)
      && prNum >= 1
      && typeof v === 'string'
      && FULL_SHA40_RE.test(v)
    ) {
      out[prNum] = v.toLowerCase();
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function mergeExpectedBasePair(
  ...sources: ReadonlyArray<{ expectedBaseSha?: string | null; expectedBaseShaPrefix?: string | null } | undefined>
): { expectedBaseSha: string | null; expectedBaseShaPrefix: string | null } {
  let mergedBase: string | null = null;
  let mergedPrefix: string | null = null;
  for (const src of sources) {
    if (!src) continue;
    if (src.expectedBaseSha !== undefined && src.expectedBaseSha !== null) {
      const validated = sha(src.expectedBaseSha, 'expectedBaseSha');
      if (mergedBase !== null && mergedBase !== validated) {
        throw new InputError('expectedBaseSha');
      }
      mergedBase = validated;
    }
    if (src.expectedBaseShaPrefix !== undefined && src.expectedBaseShaPrefix !== null) {
      if (typeof src.expectedBaseShaPrefix !== 'string' || !EXPECTED_BASE_SHA_PREFIX_RE.test(src.expectedBaseShaPrefix)) {
        throw new InputError('expectedBaseShaPrefix');
      }
      const norm = src.expectedBaseShaPrefix.toLowerCase();
      if (mergedPrefix !== null && !mergedPrefix.startsWith(norm) && !norm.startsWith(mergedPrefix)) {
        throw new InputError('expectedBaseShaPrefix');
      }
      if (mergedPrefix === null || norm.length > mergedPrefix.length) {
        mergedPrefix = norm;
      }
    }
  }
  if (mergedBase !== null) {
    if (mergedPrefix !== null && !mergedBase.startsWith(mergedPrefix)) {
      throw new InputError('expectedBaseShaPrefix');
    }
    mergedPrefix = mergedBase;
  }
  return { expectedBaseSha: mergedBase, expectedBaseShaPrefix: mergedPrefix };
}

function mergePinnedPrShas(
  ...sources: ReadonlyArray<Readonly<Record<number, string>> | undefined>
): Record<number, string> | undefined {
  const out: Record<number, string> = {};
  let count = 0;
  // 先寫入的釘選 PR HEAD SHA 優先且不可被後續事件覆寫，確保舊 merge_group 提交不會因 PR force-push 被誤認證。
  for (const src of sources) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      const prNum = Number(k);
      if (
        Number.isSafeInteger(prNum)
        && prNum >= 1
        && !Object.hasOwn(out, prNum)
        && typeof v === 'string'
        && FULL_SHA40_RE.test(v)
      ) {
        out[prNum] = v.toLowerCase();
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function hasAllIncomingPrs(
  existing: OutboxItem | undefined,
  target: DirtyTarget,
  taskKind: OutboxTaskKind,
): boolean {
  if (!existing || taskKind !== 'evaluate_head') return false;
  if (existing.headSha.toLowerCase() !== target.headSha.toLowerCase()) return false;
  const incomingPrs = mergePrNumbers([], target.prNumbers, target.prNumber);
  if (incomingPrs.length === 0) return true;
  return incomingPrs.every((prNum) => existing.prNumbers.includes(prNum));
}

function buildUpdatedMergeGroupRecord(
  existing: ActiveMergeGroupRecord | undefined,
  input: {
    readonly repository: string;
    readonly installationId: number;
    readonly headSha: string;
    readonly prNumbers?: readonly number[];
    readonly prNumber?: number;
    readonly baseBranch?: string | null;
    readonly expectedBaseSha?: string | null;
    readonly expectedBaseShaPrefix?: string | null;
    readonly pinnedPrShas?: Readonly<Record<number, string>>;
  },
  nowMs: number,
): ActiveMergeGroupRecord {
  const repository = validateRepositoryPath('github', input.repository, 'repository');
  const headSha = sha(input.headSha, 'headSha');
  const installationId = integer(input.installationId, 'installationId', 1);
  const prNumbers = mergePrNumbers(existing?.prNumbers ?? [], input.prNumbers, input.prNumber);
  const baseBranch = input.baseBranch !== undefined ? input.baseBranch : (existing?.baseBranch ?? null);
  const basePair = mergeExpectedBasePair(existing, input);
  const pinnedPrShas = mergePinnedPrShas(existing?.pinnedPrShas, input.pinnedPrShas);
  const pendingCheckRunId =
    existing?.pendingCheckRunId !== undefined ? existing.pendingCheckRunId : null;
  return {
    repository,
    installationId,
    headSha,
    prNumbers,
    baseBranch,
    expectedBaseSha: basePair.expectedBaseSha,
    expectedBaseShaPrefix: basePair.expectedBaseShaPrefix,
    ...(pinnedPrShas ? { pinnedPrShas } : {}),
    ...(pendingCheckRunId !== null ? { pendingCheckRunId } : {}),
    updatedAtMs: nowMs,
  };
}

function buildNextEnqueuedItem(
  key: string,
  target: DirtyTarget,
  existing: OutboxItem | undefined,
  activeMergeGroup: ActiveMergeGroupRecord | null,
  nowMs: number,
): OutboxItem {
  const taskKind: OutboxTaskKind = target.taskKind ?? existing?.taskKind ?? 'evaluate_head';
  const incomingTargetKind: DirtyTargetKind = target.targetKind ?? 'pull_request_head';
  const isKnownMergeGroup = activeMergeGroup !== null || existing?.targetKind === 'merge_group';
  // 只要此 headSha 仍屬於佇列中或 state.mergeGroups 內的活躍 merge_group，任何共用該 headSha 的後續事件（含外部 CI 或誘餌 PR 的 pull_request_head）
  // 均不得把 targetKind 降級為 pull_request_head，並保留原始關聯 PR、expectedBase 與已釘選 PR SHA，防止遮蔽受阻擋的佇列 PR。
  const targetKind: DirtyTargetKind = isKnownMergeGroup ? 'merge_group' : incomingTargetKind;
  const basePrNumbers = mergePrNumbers(existing?.prNumbers ?? [], activeMergeGroup?.prNumbers, undefined);
  const prNumbers = mergePrNumbers(basePrNumbers, target.prNumbers, target.prNumber);
  const firstPr = prNumbers[0] ?? target.prNumber ?? existing?.prNumber;
  const acceptIncomingMergeGroupMeta = !isKnownMergeGroup || incomingTargetKind === 'merge_group';
  const basePair = mergeExpectedBasePair(
    existing,
    activeMergeGroup ?? undefined,
    acceptIncomingMergeGroupMeta ? target : undefined,
  );
  const pinnedPrShas = mergePinnedPrShas(
    existing?.pinnedPrShas,
    activeMergeGroup?.pinnedPrShas,
    acceptIncomingMergeGroupMeta ? target.pinnedPrShas : undefined,
  );
  const includeBaseFields =
    targetKind === 'merge_group'
    || basePair.expectedBaseSha !== null
    || basePair.expectedBaseShaPrefix !== null;
  const dirtySeq = (existing?.dirtySeq ?? 0) + 1;
  const invAttempts = existing?.invalidationAttempts ?? 0;
  const snapAttempts = existing?.snapshotAttempts ?? 0;

  return {
    key,
    taskKind,
    targetKind,
    installationId: integer(target.installationId, 'installationId', 1),
    repository: validateRepositoryPath('github', target.repository, 'repository'),
    headSha: taskKind === 'evaluate_head' ? sha(target.headSha, 'headSha') : UNKNOWN_COMMIT_SHA,
    prNumber: firstPr,
    prNumbers,
    ...(includeBaseFields ? basePair : {}),
    ...(pinnedPrShas ? { pinnedPrShas } : {}),
    dirtySeq,
    // 禁止在 enqueueDirty 時歸零重試計數，避免持續失敗期間收到新事件導致無限重試而無法進入 fail-closed failure。
    attempts: existing ? Math.max(existing.attempts, invAttempts + snapAttempts) : 0,
    invalidationAttempts: invAttempts,
    snapshotAttempts: snapAttempts,
    needsInvalidation: true,
    checkRunId: existing?.checkRunId ?? null,
    snapshotSeq: existing?.snapshotSeq ?? null,
    updatedAtMs: nowMs,
    // 保留未過期的飛行租約，靠 dirtySeq 遞增與雙階段圍欄阻止舊 Worker 覆寫結果。
    processingUntilMs: existing?.processingUntilMs ?? 0,
    leaseEpoch: existing?.leaseEpoch ?? 0,
    leaseToken: existing?.leaseToken ?? null,
  };
}

function selectBestClaimable(items: Iterable<OutboxItem>, nowMs: number): OutboxItem | null {
  let best: OutboxItem | null = null;
  for (const item of items) {
    if (item.processingUntilMs > nowMs) continue;
    if (!best) {
      best = item;
      continue;
    }
    // 尚未落地 POST in_progress 失效通知的項目優先取得租約，防止舊綠燈滯留。
    if (item.needsInvalidation !== best.needsInvalidation) {
      if (item.needsInvalidation) best = item;
      continue;
    }
    if (item.updatedAtMs < best.updatedAtMs) {
      best = item;
    }
  }
  return best;
}

function parseTaskKind(raw: unknown): OutboxTaskKind {
  if (raw === 'pr_lookup' || raw === 'repo_fanout' || raw === 'evaluate_head') return raw;
  return 'evaluate_head';
}

function parseTargetKind(raw: unknown): DirtyTargetKind {
  if (raw === 'commit_head' || raw === 'merge_group' || raw === 'pull_request_head') return raw;
  return 'pull_request_head';
}

type PersistedState = {
  items: Record<string, OutboxItem>;
  deliveries: Record<string, number>;
  mergeGroups: Record<string, ActiveMergeGroupRecord>;
};

export class InMemoryOutboxStore implements OutboxStore {
  private readonly items = new Map<string, OutboxItem>();
  private readonly deliveries = new Map<string, number>();
  private readonly mergeGroups = new Map<string, ActiveMergeGroupRecord>();
  private readonly retentionMs: number;
  private readonly maxDeliveries: number;

  constructor(retentionMs = DEFAULT_DELIVERY_RETENTION_MS, maxDeliveries = DEFAULT_SEEN_DELIVERY_CAPACITY) {
    this.retentionMs = retentionMs;
    this.maxDeliveries = integer(maxDeliveries, 'maxDeliveries', 1);
  }

  private pruneDeliveries(nowMs: number): void {
    for (const [id, ts] of this.deliveries.entries()) {
      if (nowMs - ts > this.retentionMs) {
        this.deliveries.delete(id);
      }
    }
    for (const [mgKey, rec] of this.mergeGroups.entries()) {
      if (nowMs - rec.updatedAtMs > this.retentionMs) {
        this.mergeGroups.delete(mgKey);
      }
    }
  }

  public async enqueueDirty(
    target: DirtyTarget,
    deliveryId: string,
    nowMs = Date.now(),
    options?: EnqueueDirtyOptions,
  ): Promise<EnqueueDirtyResult> {
    this.pruneDeliveries(nowMs);
    const normDeliveryId = parseDeliveryId(deliveryId);
    const taskKind = target.taskKind ?? 'evaluate_head';
    const key = makeTargetKey(target.repository, target.headSha, taskKind, target.prNumber);
    const ephemeral = options?.ephemeralDelivery === true;
    const shouldRecordDelivery = !ephemeral && options?.recordDelivery !== false;

    if (ephemeral) {
      // 定期對帳不佔用外部 Webhook 24h 去重快取，改以現有開放佇列項目與 PR 清單避免無謂重排。
      const existingOpen = this.items.get(key);
      if (hasAllIncomingPrs(existingOpen, target, taskKind)) {
        return { deduplicated: true, dirtySeq: existingOpen!.dirtySeq, key, invalidatedMergeGroups: [] };
      }
    } else if (shouldRecordDelivery) {
      if (this.deliveries.has(normDeliveryId)) {
        const existing = this.items.get(key);
        return { deduplicated: true, dirtySeq: existing?.dirtySeq ?? 0, key, invalidatedMergeGroups: [] };
      }
      // 24h 去重視窗達硬上限（預設 65,536）時必須直接 fail closed，禁止靜默驅逐尚未過期的 deliveryId。
      if (this.deliveries.size >= this.maxDeliveries) {
        throw new InputError('seenDeliveries.capacityExceeded');
      }
    }

    let nextMgEntry: { mgKey: string; record: ActiveMergeGroupRecord } | null = null;
    let activeMg: ActiveMergeGroupRecord | null = null;
    if (taskKind === 'evaluate_head') {
      const mgKey = makeMergeGroupKey(target.repository, target.headSha);
      const existingMg = this.mergeGroups.get(mgKey);
      if (options?.onlyIfActiveMergeGroup && target.targetKind === 'merge_group' && !existingMg) {
        return { deduplicated: false, dirtySeq: 0, key, invalidatedMergeGroups: [] };
      }
      if (target.targetKind === 'merge_group') {
        if (options?.onlyIfActiveMergeGroup && existingMg) {
          activeMg = existingMg;
        } else {
          const updatedMg = buildUpdatedMergeGroupRecord(existingMg, target, nowMs);
          nextMgEntry = { mgKey, record: updatedMg };
          activeMg = updatedMg;
        }
      } else {
        activeMg = existingMg ?? null;
      }
    }

    const existing = this.items.get(key);
    const item = buildNextEnqueuedItem(key, target, existing, activeMg, nowMs);

    // 在記錄 deliveryId 前於同一同步交易內交叉失效目前仍活躍的 merge_group，且絕不寫入或復活 mergeGroups 表。
    const crossUpdatedItems: OutboxItem[] = [];
    const invalidatedMergeGroups: ActiveMergeGroupRecord[] = [];
    const crossPrNumbers = options?.crossInvalidatePrNumbers;
    const crossAllForRepo = options?.crossInvalidateAllForRepo === true;
    const invalidatedItemKeys = new Set<string>();
    if ((crossPrNumbers && crossPrNumbers.length > 0) || crossAllForRepo) {
      const crossPrSet = new Set<number>();
      if (crossPrNumbers) {
        for (const n of crossPrNumbers) {
          crossPrSet.add(integer(n, 'prNumber', 1));
        }
      }
      const repoLower = item.repository.toLowerCase();
      for (const mg of this.mergeGroups.values()) {
        if (mg.repository.toLowerCase() !== repoLower) continue;
        if (!crossAllForRepo && !mg.prNumbers.some((prNum) => crossPrSet.has(prNum))) continue;
        const mgItemKey = makeTargetKey(mg.repository, mg.headSha, 'evaluate_head');
        if (mgItemKey === key) continue;
        const nextMgItem = buildNextEnqueuedItem(
          mgItemKey,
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
            event: target.event,
          },
          this.items.get(mgItemKey),
          mg,
          nowMs,
        );
        crossUpdatedItems.push(nextMgItem);
        invalidatedMergeGroups.push(mg);
        invalidatedItemKeys.add(mgItemKey);
      }
      if (crossAllForRepo) {
        for (const existingItem of this.items.values()) {
          if (existingItem.key === key || invalidatedItemKeys.has(existingItem.key)) continue;
          if (existingItem.taskKind !== 'evaluate_head') continue;
          if (existingItem.repository.toLowerCase() !== repoLower) continue;
          crossUpdatedItems.push({
            ...existingItem,
            dirtySeq: existingItem.dirtySeq + 1,
            needsInvalidation: true,
            checkRunId: null,
            snapshotSeq: null,
            attempts: 0,
            invalidationAttempts: 0,
            snapshotAttempts: 0,
            updatedAtMs: nowMs,
          });
          invalidatedItemKeys.add(existingItem.key);
        }
      }
    }

    if (nextMgEntry) {
      this.mergeGroups.set(nextMgEntry.mgKey, nextMgEntry.record);
    }
    this.items.set(key, item);
    for (const mgItem of crossUpdatedItems) {
      this.items.set(mgItem.key, mgItem);
    }
    // pull_request.synchronize 推進 head 時，同步將 supersededHeadSha（payload.before）標記為髒並遞增 dirtySeq，
    // 防止 force-push 退回舊 commit 時暫時沿用先前的 completed/success Check Run。
    if (
      taskKind === 'evaluate_head'
      && typeof target.supersededHeadSha === 'string'
      && FULL_SHA40_RE.test(target.supersededHeadSha)
    ) {
      const supersededSha = target.supersededHeadSha.toLowerCase();
      if (supersededSha !== UNKNOWN_COMMIT_SHA && supersededSha !== item.headSha.toLowerCase()) {
        const oldKey = makeTargetKey(item.repository, supersededSha, 'evaluate_head');
        const oldMg = this.mergeGroups.get(makeMergeGroupKey(item.repository, supersededSha)) ?? null;
        this.items.set(
          oldKey,
          buildNextEnqueuedItem(
            oldKey,
            {
              taskKind: 'evaluate_head',
              targetKind: oldMg ? 'merge_group' : 'pull_request_head',
              installationId: item.installationId,
              repository: item.repository,
              headSha: supersededSha,
              prNumber: item.prNumber,
              prNumbers: item.prNumbers,
              baseBranch: oldMg?.baseBranch ?? target.baseBranch,
              expectedBaseSha: oldMg?.expectedBaseSha,
              expectedBaseShaPrefix: oldMg?.expectedBaseShaPrefix,
              pinnedPrShas: oldMg?.pinnedPrShas,
              event: target.event,
            },
            this.items.get(oldKey),
            oldMg,
            nowMs,
          ),
        );
      }
    }
    // 堆疊 PR 開啟、重開或改動目標分支時，於同一原子交易內補入 repo_fanout 使父 PR 與活躍 merge_group 一併重評。
    if (target.triggerRepoFanout === true) {
      const fanoutKey = makeTargetKey(item.repository, UNKNOWN_COMMIT_SHA, 'repo_fanout');
      this.items.set(
        fanoutKey,
        buildNextEnqueuedItem(
          fanoutKey,
          {
            taskKind: 'repo_fanout',
            targetKind: 'pull_request_head',
            installationId: item.installationId,
            repository: item.repository,
            headSha: UNKNOWN_COMMIT_SHA,
            event: target.event,
          },
          this.items.get(fanoutKey),
          null,
          nowMs,
        ),
      );
    }
    if (shouldRecordDelivery) {
      this.deliveries.set(normDeliveryId, nowMs);
    }
    return { deduplicated: false, dirtySeq: item.dirtySeq, key, invalidatedMergeGroups };
  }

  public async registerMergeGroup(record: ActiveMergeGroupRecord, nowMs = Date.now()): Promise<void> {
    this.pruneDeliveries(nowMs);
    const mgKey = makeMergeGroupKey(record.repository, record.headSha);
    const updated = buildUpdatedMergeGroupRecord(
      this.mergeGroups.get(mgKey),
      record,
      record.updatedAtMs || nowMs,
    );
    this.mergeGroups.set(mgKey, updated);
  }

  public async pinMergeGroupPrSha(
    repository: string,
    headSha: string,
    prNumber: number,
    prHeadSha: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    this.pruneDeliveries(nowMs);
    const repo = validateRepositoryPath('github', repository, 'repository');
    const mgSha = sha(headSha, 'headSha');
    const prNum = integer(prNumber, 'prNumber', 1);
    const pinnedSha = sha(prHeadSha, 'prHeadSha');
    const mgKey = makeMergeGroupKey(repo, mgSha);
    const existingMg = this.mergeGroups.get(mgKey);
    // 僅更新仍處於活躍狀態的 merge_group 映射，避免併發 destroyed 後重新復活已銷毀紀錄。
    if (!existingMg) return false;
    const prevPinned = existingMg.pinnedPrShas?.[prNum];
    if (prevPinned !== undefined) {
      return prevPinned.toLowerCase() === pinnedSha;
    }
    const nextPinned: Record<number, string> = { ...(existingMg.pinnedPrShas ?? {}), [prNum]: pinnedSha };
    this.mergeGroups.set(mgKey, { ...existingMg, pinnedPrShas: nextPinned });
    const itemKey = makeTargetKey(repo, mgSha, 'evaluate_head');
    const existingItem = this.items.get(itemKey);
    if (existingItem) {
      this.items.set(itemKey, {
        ...existingItem,
        pinnedPrShas: mergePinnedPrShas(existingItem.pinnedPrShas, nextPinned),
      });
    }
    return true;
  }

  public async setPendingMergeGroupCheckRun(
    repository: string,
    headSha: string,
    checkRunId: number | null,
    nowMs = Date.now(),
  ): Promise<boolean> {
    this.pruneDeliveries(nowMs);
    const repo = validateRepositoryPath('github', repository, 'repository');
    const mgSha = sha(headSha, 'headSha');
    const mgKey = makeMergeGroupKey(repo, mgSha);
    const existingMg = this.mergeGroups.get(mgKey);
    // 僅更新仍處於活躍狀態的 merge_group，避免併發 destroyed 後復活映射。
    if (!existingMg) return false;
    if (checkRunId === null) {
      const { pendingCheckRunId: _removed, ...rest } = existingMg;
      this.mergeGroups.set(mgKey, rest);
    } else {
      const validId = integer(checkRunId, 'checkRunId', 1);
      this.mergeGroups.set(mgKey, { ...existingMg, pendingCheckRunId: validId });
    }
    return true;
  }

  public async takePendingMergeGroupCheckRun(
    repository: string,
    headSha: string,
    nowMs = Date.now(),
  ): Promise<number | null> {
    this.pruneDeliveries(nowMs);
    const repo = validateRepositoryPath('github', repository, 'repository');
    const mgSha = sha(headSha, 'headSha');
    const mgKey = makeMergeGroupKey(repo, mgSha);
    const existingMg = this.mergeGroups.get(mgKey);
    if (!existingMg) return null;
    const pendingId =
      existingMg.pendingCheckRunId !== undefined
      && Number.isSafeInteger(existingMg.pendingCheckRunId)
      && existingMg.pendingCheckRunId >= 1
        ? existingMg.pendingCheckRunId
        : null;
    if (existingMg.pendingCheckRunId !== undefined) {
      const { pendingCheckRunId: _removed, ...rest } = existingMg;
      this.mergeGroups.set(mgKey, rest);
    }
    return pendingId;
  }

  public async destroyMergeGroup(
    repository: string,
    headSha: string,
    deliveryId: string,
    nowMs = Date.now(),
  ): Promise<{ deduplicated: boolean; removed: boolean }> {
    this.pruneDeliveries(nowMs);
    const normDeliveryId = parseDeliveryId(deliveryId);
    const repo = validateRepositoryPath('github', repository, 'repository');
    const targetSha = sha(headSha, 'headSha');
    if (this.deliveries.has(normDeliveryId)) {
      return { deduplicated: true, removed: false };
    }
    if (this.deliveries.size >= this.maxDeliveries) {
      throw new InputError('seenDeliveries.capacityExceeded');
    }
    this.deliveries.set(normDeliveryId, nowMs);
    const mgKey = makeMergeGroupKey(repo, targetSha);
    const removedMg = this.mergeGroups.delete(mgKey);
    const itemKey = makeTargetKey(repo, targetSha, 'evaluate_head');
    const removedItem = this.items.delete(itemKey);
    return { deduplicated: false, removed: removedMg || removedItem };
  }

  public async getActiveMergeGroup(
    repository: string,
    headSha: string,
    nowMs = Date.now(),
  ): Promise<ActiveMergeGroupRecord | null> {
    this.pruneDeliveries(nowMs);
    return this.mergeGroups.get(makeMergeGroupKey(repository, headSha)) ?? null;
  }

  public async listActiveMergeGroups(
    repository: string,
    nowMs = Date.now(),
  ): Promise<readonly ActiveMergeGroupRecord[]> {
    this.pruneDeliveries(nowMs);
    const repoLower = repository.toLowerCase();
    const out: ActiveMergeGroupRecord[] = [];
    for (const rec of this.mergeGroups.values()) {
      if (rec.repository.toLowerCase() === repoLower) {
        out.push(rec);
      }
    }
    return out;
  }

  public async claimNext(nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS): Promise<OutboxItem | null> {
    const best = selectBestClaimable(this.items.values(), nowMs);
    if (!best) return null;
    // 若重新領取逾時過期之租約（leaseToken !== null）或帶有上一世代殘留的 checkRunId，
    // 強制設為 needsInvalidation = true 與 checkRunId = null，確保新租約必定建立全新 Check Run ID。
    const hadPriorLeaseOrCheck = best.leaseToken !== null || best.checkRunId !== null;
    // 回收過期租約或舊 Check Run 時同步清除 merge_group 暫掛 ID，確保新租約必定簽發全新 Check Run 避免殭屍 Worker 覆寫成功。
    if (hadPriorLeaseOrCheck && best.targetKind === 'merge_group') {
      const mgKey = makeMergeGroupKey(best.repository, best.headSha);
      const existingMg = this.mergeGroups.get(mgKey);
      if (existingMg && existingMg.pendingCheckRunId !== undefined) {
        const { pendingCheckRunId: _removed, ...rest } = existingMg;
        this.mergeGroups.set(mgKey, rest);
      }
    }
    const claimed: OutboxItem = {
      ...best,
      needsInvalidation: best.needsInvalidation || hadPriorLeaseOrCheck,
      checkRunId: hadPriorLeaseOrCheck ? null : best.checkRunId,
      snapshotSeq: hadPriorLeaseOrCheck ? null : best.snapshotSeq,
      processingUntilMs: nowMs + leaseTtlMs,
      leaseEpoch: best.leaseEpoch + 1,
      leaseToken: randomUUID(),
    };
    this.items.set(claimed.key, claimed);
    return claimed;
  }

  public async recordInProgress(
    key: string,
    leaseToken: string,
    checkRunId: number,
    snapshotSeq: number,
    nowMs = Date.now(),
  ): Promise<boolean> {
    const current = this.items.get(key);
    if (!current || current.leaseToken !== leaseToken || current.processingUntilMs <= nowMs) {
      return false;
    }
    const stillMatchesSeq = current.dirtySeq === snapshotSeq;
    // POST in_progress 狀態轉換成功落地後，僅重置預讀失效重試計數（保留快照評估失敗計數）。
    this.items.set(key, {
      ...current,
      checkRunId,
      snapshotSeq,
      needsInvalidation: !stillMatchesSeq,
      invalidationAttempts: 0,
      attempts: current.snapshotAttempts,
    });
    return true;
  }

  public async verifyFenceBeforeComplete(
    key: string,
    leaseToken: string,
    expectedDirtySeq: number,
    checkRunId: number,
    nowMs = Date.now(),
  ): Promise<FenceCheckOutcome> {
    const current = this.items.get(key);
    if (
      !current
      || current.leaseToken !== leaseToken
      || current.processingUntilMs <= nowMs
      || current.checkRunId !== checkRunId
    ) {
      return 'stale_lease';
    }
    if (current.dirtySeq !== expectedDirtySeq) {
      // 評估途中收到新髒事件：禁止寫入過時結果，標記 needsInvalidation = true 並釋放租約交由下一輪重新發送 in_progress。
      this.items.set(key, {
        ...current,
        needsInvalidation: true,
        checkRunId: null,
        snapshotSeq: null,
        processingUntilMs: 0,
        leaseToken: null,
      });
      return 'dirty_advanced';
    }
    // 通過完成前圍欄檢查時，原子展延有界寫入視窗（30 秒），避免剛通過圍欄 1ms 租約即到期而被新 Worker 併發接手。
    const extendedUntilMs = Math.max(current.processingUntilMs, nowMs + COMPLETION_WRITE_WINDOW_MS);
    if (extendedUntilMs !== current.processingUntilMs) {
      this.items.set(key, {
        ...current,
        processingUntilMs: extendedUntilMs,
      });
    }
    return 'ok';
  }

  public async getDirtySeq(key: string): Promise<number | null> {
    return this.items.get(key)?.dirtySeq ?? null;
  }

  public async ackComplete(key: string, leaseToken: string, expectedDirtySeq: number): Promise<boolean> {
    const current = this.items.get(key);
    if (!current || current.leaseToken !== leaseToken) return false;
    if (current.dirtySeq !== expectedDirtySeq) {
      // PATCH 寫入期間 dirtySeq 又被推升：保留髒項目並標記 needsInvalidation = true，由下一位持有租約者補發 in_progress。
      this.items.set(key, {
        ...current,
        needsInvalidation: true,
        checkRunId: null,
        snapshotSeq: null,
        attempts: 0,
        invalidationAttempts: 0,
        snapshotAttempts: 0,
        processingUntilMs: 0,
        leaseToken: null,
      });
      return false;
    }
    this.items.delete(key);
    return true;
  }

  public async releaseForInvalidationRetry(
    key: string,
    leaseToken: string,
    backoffMs: number,
    nowMs = Date.now(),
  ): Promise<void> {
    const current = this.items.get(key);
    if (!current || current.leaseToken !== leaseToken) return;
    const nextInv = current.invalidationAttempts + 1;
    this.items.set(key, {
      ...current,
      needsInvalidation: true,
      invalidationAttempts: nextInv,
      attempts: nextInv + current.snapshotAttempts,
      processingUntilMs: nowMs + Math.max(0, backoffMs),
      leaseToken: null,
    });
  }

  public async releaseWithRetry(
    key: string,
    leaseToken: string,
    backoffMs: number,
    nowMs = Date.now(),
  ): Promise<void> {
    const current = this.items.get(key);
    if (!current || current.leaseToken !== leaseToken) return;
    const nextSnap = current.snapshotAttempts + 1;
    this.items.set(key, {
      ...current,
      snapshotAttempts: nextSnap,
      attempts: current.invalidationAttempts + nextSnap,
      processingUntilMs: nowMs + Math.max(0, backoffMs),
      leaseToken: null,
    });
  }

  public async getKnownDeliveryIds(nowMs = Date.now()): Promise<ReadonlySet<string>> {
    this.pruneDeliveries(nowMs);
    return new Set(this.deliveries.keys());
  }

  public snapshotCount(): number {
    return this.items.size;
  }
}

export class FileOutboxStore implements OutboxStore {
  private readonly filePath: string;
  private readonly retentionMs: number;
  private readonly maxDeliveries: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    retentionMs = DEFAULT_DELIVERY_RETENTION_MS,
    maxDeliveries = DEFAULT_SEEN_DELIVERY_CAPACITY,
  ) {
    this.filePath = nonBlankString(filePath, 'outboxPath');
    this.retentionMs = retentionMs;
    this.maxDeliveries = integer(maxDeliveries, 'maxDeliveries', 1);
  }

  private loadState(): PersistedState {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = object(parseStrictJson(raw, 'outbox'), 'outbox');
      // 嚴格驗證頂層區塊與每筆持久化紀錄結構；發現毀損時拋錯讓上游回 503，絕不靜默歸零覆寫 outbox.json 遺失待失效目標。
      if (!isPlainObject(parsed.items) || !isPlainObject(parsed.deliveries)) {
        throw new InputError('outbox');
      }
      if (parsed.mergeGroups !== undefined && !isPlainObject(parsed.mergeGroups)) {
        throw new InputError('outbox');
      }
      const itemsObj = parsed.items;
      const delivObj = parsed.deliveries;
      const mgObj = parsed.mergeGroups ?? {};
      const items: Record<string, OutboxItem> = {};
      for (const [k, v] of Object.entries(itemsObj)) {
        if (
          !isPlainObject(v)
          || typeof v.key !== 'string'
          || typeof v.dirtySeq !== 'number'
          || !Number.isSafeInteger(v.dirtySeq)
          || typeof v.repository !== 'string'
          || typeof v.headSha !== 'string'
          || typeof v.installationId !== 'number'
          || !Number.isSafeInteger(v.installationId)
        ) {
          throw new InputError('outbox');
        }
        const rawPrNumbers = Array.isArray(v.prNumbers)
          ? v.prNumbers.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1)
          : [];
        const singlePr = typeof v.prNumber === 'number' && Number.isSafeInteger(v.prNumber) && v.prNumber >= 1
          ? v.prNumber
          : undefined;
        const mergedPrs = mergePrNumbers([], rawPrNumbers, singlePr);
        // 刻意忽略舊版磁碟檔案中的 expectedPrShas（先前誤存 merge_group.head_ref 的 base_sha），僅還原新欄位。
        const expectedBaseSha = sanitizeExpectedBaseSha(v.expectedBaseSha);
        const expectedBaseShaPrefix = expectedBaseSha ?? sanitizeExpectedBaseShaPrefix(v.expectedBaseShaPrefix);
        const pinnedPrShas = sanitizePinnedPrShas(v.pinnedPrShas);
        const invAttempts = typeof v.invalidationAttempts === 'number' && Number.isSafeInteger(v.invalidationAttempts) ? v.invalidationAttempts : 0;
        const snapAttempts = typeof v.snapshotAttempts === 'number' && Number.isSafeInteger(v.snapshotAttempts) ? v.snapshotAttempts : 0;
        const baseAttempts = typeof v.attempts === 'number' && Number.isSafeInteger(v.attempts) ? v.attempts : 0;
        const targetKind = parseTargetKind(v.targetKind);
        const includeBaseFields =
          targetKind === 'merge_group' || expectedBaseSha !== null || expectedBaseShaPrefix !== null;

        items[k] = {
          key: v.key,
          taskKind: parseTaskKind(v.taskKind),
          targetKind,
          installationId: v.installationId,
          repository: v.repository,
          headSha: v.headSha,
          prNumber: mergedPrs[0] ?? singlePr,
          prNumbers: mergedPrs,
          ...(includeBaseFields ? { expectedBaseSha, expectedBaseShaPrefix } : {}),
          ...(pinnedPrShas ? { pinnedPrShas } : {}),
          dirtySeq: v.dirtySeq,
          attempts: Math.max(baseAttempts, invAttempts + snapAttempts),
          invalidationAttempts: invAttempts,
          snapshotAttempts: snapAttempts,
          needsInvalidation: typeof v.needsInvalidation === 'boolean' ? v.needsInvalidation : true,
          checkRunId: typeof v.checkRunId === 'number' ? v.checkRunId : null,
          snapshotSeq: typeof v.snapshotSeq === 'number' ? v.snapshotSeq : null,
          updatedAtMs: typeof v.updatedAtMs === 'number' && Number.isFinite(v.updatedAtMs) ? v.updatedAtMs : 0,
          processingUntilMs: typeof v.processingUntilMs === 'number' && Number.isFinite(v.processingUntilMs) ? v.processingUntilMs : 0,
          leaseEpoch: typeof v.leaseEpoch === 'number' && Number.isSafeInteger(v.leaseEpoch) ? v.leaseEpoch : 0,
          leaseToken: typeof v.leaseToken === 'string' ? v.leaseToken : null,
        };
      }
      const deliveries: Record<string, number> = {};
      for (const [k, v] of Object.entries(delivObj)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new InputError('outbox');
        }
        deliveries[k] = v;
      }
      const mergeGroups: Record<string, ActiveMergeGroupRecord> = {};
      for (const [k, v] of Object.entries(mgObj)) {
        if (
          !isPlainObject(v)
          || typeof v.repository !== 'string'
          || typeof v.headSha !== 'string'
          || typeof v.installationId !== 'number'
          || !Number.isSafeInteger(v.installationId)
        ) {
          throw new InputError('outbox');
        }
        const rawPrNumbers = Array.isArray(v.prNumbers)
          ? v.prNumbers.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1)
          : [];
        const expectedBaseSha = sanitizeExpectedBaseSha(v.expectedBaseSha);
        const expectedBaseShaPrefix = expectedBaseSha ?? sanitizeExpectedBaseShaPrefix(v.expectedBaseShaPrefix);
        const pinnedPrShas = sanitizePinnedPrShas(v.pinnedPrShas);
        const pendingCheckRunId =
          typeof v.pendingCheckRunId === 'number' && Number.isSafeInteger(v.pendingCheckRunId) && v.pendingCheckRunId >= 1
            ? v.pendingCheckRunId
            : null;
        mergeGroups[k] = {
          repository: v.repository,
          installationId: v.installationId,
          headSha: v.headSha.toLowerCase(),
          prNumbers: mergePrNumbers([], rawPrNumbers, undefined),
          baseBranch: typeof v.baseBranch === 'string' ? v.baseBranch : null,
          expectedBaseSha,
          expectedBaseShaPrefix,
          ...(pinnedPrShas ? { pinnedPrShas } : {}),
          ...(pendingCheckRunId !== null ? { pendingCheckRunId } : {}),
          updatedAtMs: typeof v.updatedAtMs === 'number' && Number.isFinite(v.updatedAtMs) ? v.updatedAtMs : 0,
        };
      }
      return { items, deliveries, mergeGroups };
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
        return { items: {}, deliveries: {}, mergeGroups: {} };
      }
      throw err;
    }
  }

  private saveState(state: PersistedState): void {
    // 寫入暫存檔後強制 fsync 檔案內容再執行原子 rename，並盡力 fsync 父目錄以防崩潰或斷電遺失 202 已收件紀錄。
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(state), { encoding: 'utf8' });
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.filePath);

    let dirFd: number | null = null;
    try {
      dirFd = openSync(dir, 'r');
      fsyncSync(dirFd);
    } catch {
      // 部分作業系統或檔案系統不允許對目錄 fd 執行 fsync，此處採 best-effort 處理。
    } finally {
      if (dirFd !== null) {
        try {
          closeSync(dirFd);
        } catch {
          // 忽略關閉目錄 fd 之次要錯誤。
        }
      }
    }
  }

  private runSerialized<T>(fn: () => T): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private pruneExpiredState(state: PersistedState, nowMs: number): boolean {
    let changed = false;
    for (const [id, ts] of Object.entries(state.deliveries)) {
      if (nowMs - ts > this.retentionMs) {
        delete state.deliveries[id];
        changed = true;
      }
    }
    for (const [mgKey, rec] of Object.entries(state.mergeGroups)) {
      if (nowMs - rec.updatedAtMs > this.retentionMs) {
        delete state.mergeGroups[mgKey];
        changed = true;
      }
    }
    return changed;
  }

  public enqueueDirty(
    target: DirtyTarget,
    deliveryId: string,
    nowMs = Date.now(),
    options?: EnqueueDirtyOptions,
  ): Promise<EnqueueDirtyResult> {
    return this.runSerialized(() => {
      const state = this.loadState();
      this.pruneExpiredState(state, nowMs);
      const normDeliveryId = parseDeliveryId(deliveryId);
      const taskKind = target.taskKind ?? 'evaluate_head';
      const key = makeTargetKey(target.repository, target.headSha, taskKind, target.prNumber);
      const ephemeral = options?.ephemeralDelivery === true;
      const shouldRecordDelivery = !ephemeral && options?.recordDelivery !== false;
      if (ephemeral) {
        const existingOpen = state.items[key];
        if (hasAllIncomingPrs(existingOpen, target, taskKind)) {
          return { deduplicated: true, dirtySeq: existingOpen!.dirtySeq, key, invalidatedMergeGroups: [] };
        }
      } else if (shouldRecordDelivery) {
        if (Object.hasOwn(state.deliveries, normDeliveryId)) {
          return { deduplicated: true, dirtySeq: state.items[key]?.dirtySeq ?? 0, key, invalidatedMergeGroups: [] };
        }
        if (Object.keys(state.deliveries).length >= this.maxDeliveries) {
          throw new InputError('seenDeliveries.capacityExceeded');
        }
      }
      let nextMgEntry: { mgKey: string; record: ActiveMergeGroupRecord } | null = null;
      let activeMg: ActiveMergeGroupRecord | null = null;
      if (taskKind === 'evaluate_head') {
        const mgKey = makeMergeGroupKey(target.repository, target.headSha);
        const existingMg = state.mergeGroups[mgKey];
        if (options?.onlyIfActiveMergeGroup && target.targetKind === 'merge_group' && !existingMg) {
          return { deduplicated: false, dirtySeq: 0, key, invalidatedMergeGroups: [] };
        }
        if (target.targetKind === 'merge_group') {
          if (options?.onlyIfActiveMergeGroup && existingMg) {
            activeMg = existingMg;
          } else {
            const updatedMg = buildUpdatedMergeGroupRecord(existingMg, target, nowMs);
            nextMgEntry = { mgKey, record: updatedMg };
            activeMg = updatedMg;
          }
        } else {
          activeMg = existingMg ?? null;
        }
      }
      const existing = state.items[key];
      const nextItem = buildNextEnqueuedItem(key, target, existing, activeMg, nowMs);

      // 於單一 loadState -> saveState 序列化交易內同步失效關聯的活躍 merge_group，不在交叉失效期間新建或復活 state.mergeGroups，
      // 並與 normDeliveryId 一併原子 fsync 落盤；若 saveState 失敗則整筆交易（含去重 deliveryId）均不生效，後續重試不會漏掉失效。
      const crossUpdatedItems: OutboxItem[] = [];
      const invalidatedMergeGroups: ActiveMergeGroupRecord[] = [];
      const crossPrNumbers = options?.crossInvalidatePrNumbers;
      const crossAllForRepo = options?.crossInvalidateAllForRepo === true;
      const invalidatedItemKeys = new Set<string>();
      if ((crossPrNumbers && crossPrNumbers.length > 0) || crossAllForRepo) {
        const crossPrSet = new Set<number>();
        if (crossPrNumbers) {
          for (const n of crossPrNumbers) {
            crossPrSet.add(integer(n, 'prNumber', 1));
          }
        }
        const repoLower = nextItem.repository.toLowerCase();
        for (const mg of Object.values(state.mergeGroups)) {
          if (mg.repository.toLowerCase() !== repoLower) continue;
          if (!crossAllForRepo && !mg.prNumbers.some((prNum) => crossPrSet.has(prNum))) continue;
          const mgItemKey = makeTargetKey(mg.repository, mg.headSha, 'evaluate_head');
          if (mgItemKey === key) continue;
          const nextMgItem = buildNextEnqueuedItem(
            mgItemKey,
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
              event: target.event,
            },
            state.items[mgItemKey],
            mg,
            nowMs,
          );
          crossUpdatedItems.push(nextMgItem);
          invalidatedMergeGroups.push(mg);
          invalidatedItemKeys.add(mgItemKey);
        }
        if (crossAllForRepo) {
          for (const existingItem of Object.values(state.items)) {
            if (existingItem.key === key || invalidatedItemKeys.has(existingItem.key)) continue;
            if (existingItem.taskKind !== 'evaluate_head') continue;
            if (existingItem.repository.toLowerCase() !== repoLower) continue;
            crossUpdatedItems.push({
              ...existingItem,
              dirtySeq: existingItem.dirtySeq + 1,
              needsInvalidation: true,
              checkRunId: null,
              snapshotSeq: null,
              attempts: 0,
              invalidationAttempts: 0,
              snapshotAttempts: 0,
              updatedAtMs: nowMs,
            });
            invalidatedItemKeys.add(existingItem.key);
          }
        }
      }

      if (nextMgEntry) {
        state.mergeGroups[nextMgEntry.mgKey] = nextMgEntry.record;
      }
      state.items[key] = nextItem;
      for (const mgItem of crossUpdatedItems) {
        state.items[mgItem.key] = mgItem;
      }
      if (
        taskKind === 'evaluate_head'
        && typeof target.supersededHeadSha === 'string'
        && FULL_SHA40_RE.test(target.supersededHeadSha)
      ) {
        const supersededSha = target.supersededHeadSha.toLowerCase();
        if (supersededSha !== UNKNOWN_COMMIT_SHA && supersededSha !== nextItem.headSha.toLowerCase()) {
          const oldKey = makeTargetKey(nextItem.repository, supersededSha, 'evaluate_head');
          const oldMg = state.mergeGroups[makeMergeGroupKey(nextItem.repository, supersededSha)] ?? null;
          state.items[oldKey] = buildNextEnqueuedItem(
            oldKey,
            {
              taskKind: 'evaluate_head',
              targetKind: oldMg ? 'merge_group' : 'pull_request_head',
              installationId: nextItem.installationId,
              repository: nextItem.repository,
              headSha: supersededSha,
              prNumber: nextItem.prNumber,
              prNumbers: nextItem.prNumbers,
              baseBranch: oldMg?.baseBranch ?? target.baseBranch,
              expectedBaseSha: oldMg?.expectedBaseSha,
              expectedBaseShaPrefix: oldMg?.expectedBaseShaPrefix,
              pinnedPrShas: oldMg?.pinnedPrShas,
              event: target.event,
            },
            state.items[oldKey],
            oldMg,
            nowMs,
          );
        }
      }
      if (target.triggerRepoFanout === true) {
        const fanoutKey = makeTargetKey(nextItem.repository, UNKNOWN_COMMIT_SHA, 'repo_fanout');
        state.items[fanoutKey] = buildNextEnqueuedItem(
          fanoutKey,
          {
            taskKind: 'repo_fanout',
            targetKind: 'pull_request_head',
            installationId: nextItem.installationId,
            repository: nextItem.repository,
            headSha: UNKNOWN_COMMIT_SHA,
            event: target.event,
          },
          state.items[fanoutKey],
          null,
          nowMs,
        );
      }
      if (shouldRecordDelivery) {
        state.deliveries[normDeliveryId] = nowMs;
      }
      this.saveState(state);
      return { deduplicated: false, dirtySeq: nextItem.dirtySeq, key, invalidatedMergeGroups };
    });
  }

  public registerMergeGroup(record: ActiveMergeGroupRecord, nowMs = Date.now()): Promise<void> {
    return this.runSerialized(() => {
      const state = this.loadState();
      this.pruneExpiredState(state, nowMs);
      const mgKey = makeMergeGroupKey(record.repository, record.headSha);
      state.mergeGroups[mgKey] = buildUpdatedMergeGroupRecord(
        state.mergeGroups[mgKey],
        record,
        record.updatedAtMs || nowMs,
      );
      this.saveState(state);
    });
  }

  public pinMergeGroupPrSha(
    repository: string,
    headSha: string,
    prNumber: number,
    prHeadSha: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    return this.runSerialized(() => {
      const state = this.loadState();
      this.pruneExpiredState(state, nowMs);
      const repo = validateRepositoryPath('github', repository, 'repository');
      const mgSha = sha(headSha, 'headSha');
      const prNum = integer(prNumber, 'prNumber', 1);
      const pinnedSha = sha(prHeadSha, 'prHeadSha');
      const mgKey = makeMergeGroupKey(repo, mgSha);
      const existingMg = state.mergeGroups[mgKey];
      if (!existingMg) return false;
      const prevPinned = existingMg.pinnedPrShas?.[prNum];
      if (prevPinned !== undefined) {
        return prevPinned.toLowerCase() === pinnedSha;
      }
      const nextPinned: Record<number, string> = { ...(existingMg.pinnedPrShas ?? {}), [prNum]: pinnedSha };
      state.mergeGroups[mgKey] = { ...existingMg, pinnedPrShas: nextPinned };
      const itemKey = makeTargetKey(repo, mgSha, 'evaluate_head');
      const existingItem = state.items[itemKey];
      if (existingItem) {
        state.items[itemKey] = {
          ...existingItem,
          pinnedPrShas: mergePinnedPrShas(existingItem.pinnedPrShas, nextPinned),
        };
      }
      this.saveState(state);
      return true;
    });
  }

  public setPendingMergeGroupCheckRun(
    repository: string,
    headSha: string,
    checkRunId: number | null,
    nowMs = Date.now(),
  ): Promise<boolean> {
    return this.runSerialized(() => {
      const state = this.loadState();
      this.pruneExpiredState(state, nowMs);
      const repo = validateRepositoryPath('github', repository, 'repository');
      const mgSha = sha(headSha, 'headSha');
      const mgKey = makeMergeGroupKey(repo, mgSha);
      const existingMg = state.mergeGroups[mgKey];
      if (!existingMg) return false;
      if (checkRunId === null) {
        const { pendingCheckRunId: _removed, ...rest } = existingMg;
        state.mergeGroups[mgKey] = rest;
      } else {
        const validId = integer(checkRunId, 'checkRunId', 1);
        state.mergeGroups[mgKey] = { ...existingMg, pendingCheckRunId: validId };
      }
      this.saveState(state);
      return true;
    });
  }

  public takePendingMergeGroupCheckRun(
    repository: string,
    headSha: string,
    nowMs = Date.now(),
  ): Promise<number | null> {
    return this.runSerialized(() => {
      const state = this.loadState();
      this.pruneExpiredState(state, nowMs);
      const repo = validateRepositoryPath('github', repository, 'repository');
      const mgSha = sha(headSha, 'headSha');
      const mgKey = makeMergeGroupKey(repo, mgSha);
      const existingMg = state.mergeGroups[mgKey];
      if (!existingMg) return null;
      const pendingId =
        existingMg.pendingCheckRunId !== undefined
        && Number.isSafeInteger(existingMg.pendingCheckRunId)
        && existingMg.pendingCheckRunId >= 1
          ? existingMg.pendingCheckRunId
          : null;
      if (existingMg.pendingCheckRunId !== undefined) {
        const { pendingCheckRunId: _removed, ...rest } = existingMg;
        state.mergeGroups[mgKey] = rest;
        this.saveState(state);
      }
      return pendingId;
    });
  }

  public destroyMergeGroup(
    repository: string,
    headSha: string,
    deliveryId: string,
    nowMs = Date.now(),
  ): Promise<{ deduplicated: boolean; removed: boolean }> {
    return this.runSerialized(() => {
      const state = this.loadState();
      this.pruneExpiredState(state, nowMs);
      const normDeliveryId = parseDeliveryId(deliveryId);
      const repo = validateRepositoryPath('github', repository, 'repository');
      const targetSha = sha(headSha, 'headSha');
      if (Object.hasOwn(state.deliveries, normDeliveryId)) {
        return { deduplicated: true, removed: false };
      }
      if (Object.keys(state.deliveries).length >= this.maxDeliveries) {
        throw new InputError('seenDeliveries.capacityExceeded');
      }
      state.deliveries[normDeliveryId] = nowMs;
      const mgKey = makeMergeGroupKey(repo, targetSha);
      const hadMg = Object.hasOwn(state.mergeGroups, mgKey);
      delete state.mergeGroups[mgKey];
      const itemKey = makeTargetKey(repo, targetSha, 'evaluate_head');
      const hadItem = Object.hasOwn(state.items, itemKey);
      delete state.items[itemKey];
      this.saveState(state);
      return { deduplicated: false, removed: hadMg || hadItem };
    });
  }

  public getActiveMergeGroup(
    repository: string,
    headSha: string,
    nowMs = Date.now(),
  ): Promise<ActiveMergeGroupRecord | null> {
    return this.runSerialized(() => {
      const state = this.loadState();
      if (this.pruneExpiredState(state, nowMs)) {
        this.saveState(state);
      }
      return state.mergeGroups[makeMergeGroupKey(repository, headSha)] ?? null;
    });
  }

  public listActiveMergeGroups(
    repository: string,
    nowMs = Date.now(),
  ): Promise<readonly ActiveMergeGroupRecord[]> {
    return this.runSerialized(() => {
      const state = this.loadState();
      if (this.pruneExpiredState(state, nowMs)) {
        this.saveState(state);
      }
      const repoLower = repository.toLowerCase();
      return Object.values(state.mergeGroups).filter((rec) => rec.repository.toLowerCase() === repoLower);
    });
  }

  public claimNext(nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS): Promise<OutboxItem | null> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const best = selectBestClaimable(Object.values(state.items), nowMs);
      if (!best) return null;
      const hadPriorLeaseOrCheck = best.leaseToken !== null || best.checkRunId !== null;
      // 與記憶體版本一致：過期租約回收時原子清除 merge_group 暫掛 ID，確保新世代租約與殭屍 Worker 的 Check Run 完全隔離。
      if (hadPriorLeaseOrCheck && best.targetKind === 'merge_group') {
        const mgKey = makeMergeGroupKey(best.repository, best.headSha);
        const existingMg = state.mergeGroups[mgKey];
        if (existingMg && existingMg.pendingCheckRunId !== undefined) {
          const { pendingCheckRunId: _removed, ...rest } = existingMg;
          state.mergeGroups[mgKey] = rest;
        }
      }
      const claimed: OutboxItem = {
        ...best,
        needsInvalidation: best.needsInvalidation || hadPriorLeaseOrCheck,
        checkRunId: hadPriorLeaseOrCheck ? null : best.checkRunId,
        snapshotSeq: hadPriorLeaseOrCheck ? null : best.snapshotSeq,
        processingUntilMs: nowMs + leaseTtlMs,
        leaseEpoch: best.leaseEpoch + 1,
        leaseToken: randomUUID(),
      };
      state.items[claimed.key] = claimed;
      this.saveState(state);
      return claimed;
    });
  }

  public recordInProgress(
    key: string,
    leaseToken: string,
    checkRunId: number,
    snapshotSeq: number,
    nowMs = Date.now(),
  ): Promise<boolean> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const current = state.items[key];
      if (!current || current.leaseToken !== leaseToken || current.processingUntilMs <= nowMs) {
        return false;
      }
      const stillMatchesSeq = current.dirtySeq === snapshotSeq;
      state.items[key] = {
        ...current,
        checkRunId,
        snapshotSeq,
        needsInvalidation: !stillMatchesSeq,
        invalidationAttempts: 0,
        attempts: current.snapshotAttempts,
      };
      this.saveState(state);
      return true;
    });
  }

  public verifyFenceBeforeComplete(
    key: string,
    leaseToken: string,
    expectedDirtySeq: number,
    checkRunId: number,
    nowMs = Date.now(),
  ): Promise<FenceCheckOutcome> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const current = state.items[key];
      if (
        !current
        || current.leaseToken !== leaseToken
        || current.processingUntilMs <= nowMs
        || current.checkRunId !== checkRunId
      ) {
        return 'stale_lease';
      }
      if (current.dirtySeq !== expectedDirtySeq) {
        state.items[key] = {
          ...current,
          needsInvalidation: true,
          checkRunId: null,
          snapshotSeq: null,
          processingUntilMs: 0,
          leaseToken: null,
        };
        this.saveState(state);
        return 'dirty_advanced';
      }
      const extendedUntilMs = Math.max(current.processingUntilMs, nowMs + COMPLETION_WRITE_WINDOW_MS);
      if (extendedUntilMs !== current.processingUntilMs) {
        state.items[key] = {
          ...current,
          processingUntilMs: extendedUntilMs,
        };
        this.saveState(state);
      }
      return 'ok';
    });
  }

  public getDirtySeq(key: string): Promise<number | null> {
    return this.runSerialized(() => {
      const state = this.loadState();
      return state.items[key]?.dirtySeq ?? null;
    });
  }

  public ackComplete(key: string, leaseToken: string, expectedDirtySeq: number): Promise<boolean> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const current = state.items[key];
      if (!current || current.leaseToken !== leaseToken) return false;
      if (current.dirtySeq !== expectedDirtySeq) {
        state.items[key] = {
          ...current,
          needsInvalidation: true,
          checkRunId: null,
          snapshotSeq: null,
          attempts: 0,
          invalidationAttempts: 0,
          snapshotAttempts: 0,
          processingUntilMs: 0,
          leaseToken: null,
        };
        this.saveState(state);
        return false;
      }
      delete state.items[key];
      this.saveState(state);
      return true;
    });
  }

  public releaseForInvalidationRetry(
    key: string,
    leaseToken: string,
    backoffMs: number,
    nowMs = Date.now(),
  ): Promise<void> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const current = state.items[key];
      if (!current || current.leaseToken !== leaseToken) return;
      const nextInv = current.invalidationAttempts + 1;
      state.items[key] = {
        ...current,
        needsInvalidation: true,
        invalidationAttempts: nextInv,
        attempts: nextInv + current.snapshotAttempts,
        processingUntilMs: nowMs + Math.max(0, backoffMs),
        leaseToken: null,
      };
      this.saveState(state);
    });
  }

  public releaseWithRetry(key: string, leaseToken: string, backoffMs: number, nowMs = Date.now()): Promise<void> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const current = state.items[key];
      if (!current || current.leaseToken !== leaseToken) return;
      const nextSnap = current.snapshotAttempts + 1;
      state.items[key] = {
        ...current,
        snapshotAttempts: nextSnap,
        attempts: current.invalidationAttempts + nextSnap,
        processingUntilMs: nowMs + Math.max(0, backoffMs),
        leaseToken: null,
      };
      this.saveState(state);
    });
  }

  public getKnownDeliveryIds(nowMs = Date.now()): Promise<ReadonlySet<string>> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const valid = new Set<string>();
      for (const [id, ts] of Object.entries(state.deliveries)) {
        if (nowMs - ts <= this.retentionMs) {
          valid.add(id);
        }
      }
      return valid;
    });
  }
}

export type WebhookHttpResult = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

export async function handleWebhookRequest(input: {
  rawBody: Buffer;
  headers: Readonly<Record<string, string | undefined>>;
  secret: string;
  store: OutboxStore;
  ownAppId: number;
  nowMs?: number;
}): Promise<WebhookHttpResult> {
  // 先驗證 payload 大小與 HMAC-SHA256 簽章，再檢查 X-GitHub-Delivery UUID，確保未授權探測一律回傳 401。
  const verified = verifyGitHubWebhookSignature({
    secret: input.secret,
    rawBody: input.rawBody,
    signature256Header: input.headers['x-hub-signature-256'],
    deliveryIdHeader: input.headers['x-github-delivery'],
    maxBodyBytes: MAX_WEBHOOK_BYTES,
    cryptoHooks: NATIVE_CRYPTO_HOOKS,
  });
  if (!verified.ok) {
    return { status: verified.status, body: { error: verified.code } };
  }

  const event = (input.headers['x-github-event'] ?? '').trim();
  if (!event) {
    return { status: 400, body: { error: 'missing_event' } };
  }

  let classified: WebhookClassification;
  try {
    classified = classifyGitHubWebhook({
      eventName: event,
      deliveryId: verified.deliveryId,
      rawBody: input.rawBody,
      ownAppId: input.ownAppId,
    });
  } catch {
    return { status: 400, body: { error: 'invalid_payload' } };
  }

  if (classified.kind === 'ignore') {
    // 自身 App 簽發之 check_run / check_suite 事件直接於入口無副作用丟棄，徹底阻斷無限自我重觸發迴圈。
    const reason = classified.reason === 'self_app_event' ? 'self_check_ignored' : classified.reason;
    return {
      status: 202,
      body: {
        ok: true,
        ignored: true,
        noop: true,
        reason,
        event: classified.eventName,
      },
    };
  }

  const nowMs = input.nowMs ?? Date.now();

  if (classified.kind === 'destroy_merge_group') {
    try {
      const key = makeTargetKey(classified.repository, classified.headSha, 'evaluate_head');
      const destroyed = input.store.destroyMergeGroup
        ? await input.store.destroyMergeGroup(
            classified.repository,
            classified.headSha,
            verified.deliveryId,
            nowMs,
          )
        : { deduplicated: false, removed: false };
      return {
        status: 202,
        body: {
          ok: true,
          destroyed: true,
          deduplicated: destroyed.deduplicated,
          removed: destroyed.removed,
          key,
        },
      };
    } catch {
      return { status: 503, body: { error: 'outbox_unavailable' } };
    }
  }

  let target: DirtyTarget;
  let crossDirtyPrNumbers: readonly number[] = [];
  let crossInvalidateAllForRepo = false;
  if (classified.kind === 'enqueue_dirty') {
    target = {
      taskKind: 'evaluate_head',
      targetKind: classified.target.targetKind,
      installationId: classified.target.installationId,
      repository: classified.target.repository,
      headSha: classified.target.headSha,
      prNumber: classified.target.prNumbers[0],
      prNumbers: classified.target.prNumbers,
      baseBranch: classified.target.baseBranch,
      expectedBaseSha: classified.target.expectedBaseSha,
      expectedBaseShaPrefix: classified.target.expectedBaseShaPrefix,
      pinnedPrShas: classified.target.pinnedPrShas,
      supersededHeadSha: classified.target.supersededHeadSha,
      triggerRepoFanout: classified.target.triggerRepoFanout,
      event: classified.eventName,
    };
    if (
      classified.eventName === 'pull_request'
      || classified.eventName === 'pull_request_review'
      || classified.eventName === 'pull_request_review_comment'
      || classified.eventName === 'pull_request_review_thread'
    ) {
      crossDirtyPrNumbers = classified.target.prNumbers;
    }
  } else if (classified.kind === 'enqueue_pr_lookup') {
    // PR issue_comment 是 Codex 摘要與 AI bot 配額／失敗訊號的主要管道；入列 pr_lookup 同時必須原子交叉失效關聯的活躍 merge_group。
    crossDirtyPrNumbers = [classified.prNumber];
    target = {
      taskKind: 'pr_lookup',
      targetKind: 'pull_request_head',
      installationId: classified.installationId,
      repository: classified.repository,
      headSha: UNKNOWN_COMMIT_SHA,
      prNumber: classified.prNumber,
      prNumbers: [classified.prNumber],
      event: classified.eventName,
    };
  } else {
    if (classified.kind === 'fanout_dependent_prs') {
      crossDirtyPrNumbers = [classified.changedPrNumber];
    } else if (classified.kind === 'fanout_default_branch_policy') {
      // 預設分支政策變更須於同一交易原子推升全部活躍 merge_group 與進行中 evaluate_head 的 dirtySeq，避免執行中 Worker 在 202 後仍寫入 success。
      crossInvalidateAllForRepo = true;
    }
    target = {
      taskKind: 'repo_fanout',
      targetKind: 'pull_request_head',
      installationId: classified.installationId,
      repository: classified.repository,
      headSha: UNKNOWN_COMMIT_SHA,
      event: classified.eventName,
    };
  }

  // 於單一原子 Outbox 交易內一併寫入主目標、交叉失效包含該 PR 的活躍 merge_group 與 verified.deliveryId 後才回 202 Accepted；
  // 寫入失敗時整筆交易不生效並回 503，確保重試相同 deliveryId 時絕不漏掉 merge_group 失效，亦絕不在併發銷毀後復活 merge_group。
  try {
    const queued = await input.store.enqueueDirty(
      target,
      verified.deliveryId,
      nowMs,
      crossDirtyPrNumbers.length > 0 || crossInvalidateAllForRepo
        ? {
            ...(crossDirtyPrNumbers.length > 0 ? { crossInvalidatePrNumbers: crossDirtyPrNumbers } : {}),
            ...(crossInvalidateAllForRepo ? { crossInvalidateAllForRepo: true } : {}),
          }
        : undefined,
    );
    return {
      status: 202,
      body: {
        ok: true,
        deduplicated: queued.deduplicated,
        key: queued.key,
        dirtySeq: queued.dirtySeq,
      },
    };
  } catch {
    return { status: 503, body: { error: 'outbox_unavailable' } };
  }
}
