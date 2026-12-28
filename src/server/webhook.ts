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
  verifyGitHubWebhookSignature,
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

export const MAX_WEBHOOK_BYTES = 1_048_576;
export const DEFAULT_DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LEASE_TTL_MS = 60_000;

const SHA256_HEADER_RE = /^sha256=([0-9a-f]{64})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export interface OutboxStore {
  enqueueDirty(
    target: DirtyTarget,
    deliveryId: string,
    nowMs?: number,
  ): Promise<{ deduplicated: boolean; dirtySeq: number; key: string }>;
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

function buildNextEnqueuedItem(
  key: string,
  target: DirtyTarget,
  existing: OutboxItem | undefined,
  nowMs: number,
): OutboxItem {
  const taskKind: OutboxTaskKind = target.taskKind ?? existing?.taskKind ?? 'evaluate_head';
  const incomingTargetKind: DirtyTargetKind = target.targetKind ?? 'pull_request_head';
  const targetKind: DirtyTargetKind =
    existing?.targetKind === 'merge_group' && incomingTargetKind === 'commit_head'
      ? 'merge_group'
      : incomingTargetKind;
  const prNumbers = mergePrNumbers(existing?.prNumbers ?? [], target.prNumbers, target.prNumber);
  const firstPr = prNumbers[0] ?? target.prNumber ?? existing?.prNumber;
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
};

export class InMemoryOutboxStore implements OutboxStore {
  private readonly items = new Map<string, OutboxItem>();
  private readonly deliveries = new Map<string, number>();
  private readonly retentionMs: number;

  constructor(retentionMs = DEFAULT_DELIVERY_RETENTION_MS) {
    this.retentionMs = retentionMs;
  }

  private pruneDeliveries(nowMs: number): void {
    for (const [id, ts] of this.deliveries.entries()) {
      if (nowMs - ts > this.retentionMs) {
        this.deliveries.delete(id);
      }
    }
  }

  public async enqueueDirty(
    target: DirtyTarget,
    deliveryId: string,
    nowMs = Date.now(),
  ): Promise<{ deduplicated: boolean; dirtySeq: number; key: string }> {
    this.pruneDeliveries(nowMs);
    const normDeliveryId = parseDeliveryId(deliveryId);
    const taskKind = target.taskKind ?? 'evaluate_head';
    const key = makeTargetKey(target.repository, target.headSha, taskKind, target.prNumber);

    if (this.deliveries.has(normDeliveryId)) {
      const existing = this.items.get(key);
      return { deduplicated: true, dirtySeq: existing?.dirtySeq ?? 0, key };
    }

    const existing = this.items.get(key);
    const item = buildNextEnqueuedItem(key, target, existing, nowMs);
    this.items.set(key, item);
    this.deliveries.set(normDeliveryId, nowMs);
    return { deduplicated: false, dirtySeq: item.dirtySeq, key };
  }

  public async claimNext(nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS): Promise<OutboxItem | null> {
    const best = selectBestClaimable(this.items.values(), nowMs);
    if (!best) return null;
    const claimed: OutboxItem = {
      ...best,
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
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string, retentionMs = DEFAULT_DELIVERY_RETENTION_MS) {
    this.filePath = nonBlankString(filePath, 'outboxPath');
    this.retentionMs = retentionMs;
  }

  private loadState(): PersistedState {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = object(parseStrictJson(raw, 'outbox'), 'outbox');
      const itemsObj = isPlainObject(parsed.items) ? parsed.items : {};
      const delivObj = isPlainObject(parsed.deliveries) ? parsed.deliveries : {};
      const items: Record<string, OutboxItem> = {};
      for (const [k, v] of Object.entries(itemsObj)) {
        if (isPlainObject(v) && typeof v.key === 'string' && typeof v.dirtySeq === 'number') {
          const rawPrNumbers = Array.isArray(v.prNumbers)
            ? v.prNumbers.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1)
            : [];
          const singlePr = typeof v.prNumber === 'number' && Number.isSafeInteger(v.prNumber) && v.prNumber >= 1
            ? v.prNumber
            : undefined;
          const mergedPrs = mergePrNumbers([], rawPrNumbers, singlePr);
          const invAttempts = typeof v.invalidationAttempts === 'number' ? Number(v.invalidationAttempts) : 0;
          const snapAttempts = typeof v.snapshotAttempts === 'number' ? Number(v.snapshotAttempts) : 0;
          const baseAttempts = typeof v.attempts === 'number' ? Number(v.attempts) : 0;

          items[k] = {
            key: v.key,
            taskKind: parseTaskKind(v.taskKind),
            targetKind: parseTargetKind(v.targetKind),
            installationId: Number(v.installationId),
            repository: String(v.repository),
            headSha: String(v.headSha),
            prNumber: mergedPrs[0] ?? singlePr,
            prNumbers: mergedPrs,
            dirtySeq: Number(v.dirtySeq),
            attempts: Math.max(baseAttempts, invAttempts + snapAttempts),
            invalidationAttempts: invAttempts,
            snapshotAttempts: snapAttempts,
            needsInvalidation: typeof v.needsInvalidation === 'boolean' ? v.needsInvalidation : true,
            checkRunId: typeof v.checkRunId === 'number' ? v.checkRunId : null,
            snapshotSeq: typeof v.snapshotSeq === 'number' ? v.snapshotSeq : null,
            updatedAtMs: Number(v.updatedAtMs ?? 0),
            processingUntilMs: Number(v.processingUntilMs ?? 0),
            leaseEpoch: typeof v.leaseEpoch === 'number' ? Number(v.leaseEpoch) : 0,
            leaseToken: typeof v.leaseToken === 'string' ? v.leaseToken : null,
          };
        }
      }
      const deliveries: Record<string, number> = {};
      for (const [k, v] of Object.entries(delivObj)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          deliveries[k] = v;
        }
      }
      return { items, deliveries };
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
        return { items: {}, deliveries: {} };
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

  public enqueueDirty(
    target: DirtyTarget,
    deliveryId: string,
    nowMs = Date.now(),
  ): Promise<{ deduplicated: boolean; dirtySeq: number; key: string }> {
    return this.runSerialized(() => {
      const state = this.loadState();
      for (const [id, ts] of Object.entries(state.deliveries)) {
        if (nowMs - ts > this.retentionMs) {
          delete state.deliveries[id];
        }
      }
      const normDeliveryId = parseDeliveryId(deliveryId);
      const taskKind = target.taskKind ?? 'evaluate_head';
      const key = makeTargetKey(target.repository, target.headSha, taskKind, target.prNumber);
      if (Object.hasOwn(state.deliveries, normDeliveryId)) {
        return { deduplicated: true, dirtySeq: state.items[key]?.dirtySeq ?? 0, key };
      }
      const existing = state.items[key];
      const nextItem = buildNextEnqueuedItem(key, target, existing, nowMs);
      state.items[key] = nextItem;
      state.deliveries[normDeliveryId] = nowMs;
      this.saveState(state);
      return { deduplicated: false, dirtySeq: nextItem.dirtySeq, key };
    });
  }

  public claimNext(nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS): Promise<OutboxItem | null> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const best = selectBestClaimable(Object.values(state.items), nowMs);
      if (!best) return null;
      const claimed: OutboxItem = {
        ...best,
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

  let target: DirtyTarget;
  if (classified.kind === 'enqueue_dirty') {
    target = {
      taskKind: 'evaluate_head',
      targetKind: classified.target.targetKind,
      installationId: classified.target.installationId,
      repository: classified.target.repository,
      headSha: classified.target.headSha,
      prNumber: classified.target.prNumbers[0],
      prNumbers: classified.target.prNumbers,
      event: classified.eventName,
    };
  } else if (classified.kind === 'enqueue_pr_lookup') {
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
    target = {
      taskKind: 'repo_fanout',
      targetKind: 'pull_request_head',
      installationId: classified.installationId,
      repository: classified.repository,
      headSha: UNKNOWN_COMMIT_SHA,
      event: classified.eventName,
    };
  }

  // 先完成持久寫前 Outbox 寫入才回 202 Accepted；持久寫入失敗時回 503，不提前向 GitHub 確認已收件。
  try {
    const queued = await input.store.enqueueDirty(target, verified.deliveryId, input.nowMs);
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
