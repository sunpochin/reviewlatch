// 檔案用途：實作 GitHub App Webhook HMAC-SHA256 驗簽、202 前持久寫前 Outbox 與 X-GitHub-Delivery 24 小時去重；所在層：伺服器端閘門層（不匯入至 src/index.ts）；主要關聯：docs/rfc-github-app-server-gate.md、src/server/app.ts、src/adapters/contract.ts。
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { validateRepositoryPath } from '../adapters/contract.ts';
import { InputError, integer, isPlainObject, nonBlankString, object, parseStrictJson, sha } from '../model.ts';

export const MAX_WEBHOOK_BYTES = 1_048_576;
export const DEFAULT_DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LEASE_TTL_MS = 60_000;

const SHA256_HEADER_RE = /^sha256=([0-9a-f]{64})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DirtyTarget = {
  readonly installationId: number;
  readonly repository: string;
  readonly headSha: string;
  readonly prNumber?: number;
  readonly event: string;
};

export type OutboxItem = {
  readonly key: string;
  readonly installationId: number;
  readonly repository: string;
  readonly headSha: string;
  readonly prNumber?: number;
  readonly dirtySeq: number;
  readonly attempts: number;
  readonly updatedAtMs: number;
  readonly processingUntilMs: number;
  readonly leaseToken: string | null;
};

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
}

export function makeTargetKey(repository: string, headSha: string): string {
  // 以 (repository, headSha) 作為唯一鎖定鍵，符合 docs/rfc-github-app-server-gate.md 對靜態 Ruleset Check Run 的多 PR 隔離要求。
  return `${repository.toLowerCase()}#${headSha}`;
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

export function extractDirtyTarget(event: string, payloadObj: unknown): DirtyTarget | null {
  const payload = object(payloadObj, 'webhook.payload');
  const inst = object(payload.installation, 'webhook.installation');
  const installationId = integer(inst.id, 'webhook.installation.id', 1);
  const repoObj = object(payload.repository, 'webhook.repository');
  const repository = validateRepositoryPath('github', repoObj.full_name, 'webhook.repository.full_name');

  // Webhook 本體僅作為「髒通知」定位目標，絕不信任本體中的審查結論或合併狀態。
  if (event === 'pull_request' || event === 'pull_request_review' || event === 'pull_request_review_thread') {
    const pr = object(payload.pull_request, 'webhook.pull_request');
    const prNumber = integer(pr.number, 'webhook.pull_request.number', 1);
    const headObj = object(pr.head, 'webhook.pull_request.head');
    const headSha = sha(headObj.sha, 'webhook.pull_request.head.sha');
    return { installationId, repository, headSha, prNumber, event };
  }

  if (event === 'check_run') {
    const cr = object(payload.check_run, 'webhook.check_run');
    const headSha = sha(cr.head_sha, 'webhook.check_run.head_sha');
    const prs = Array.isArray(cr.pull_requests) ? cr.pull_requests : [];
    const firstPr = prs.length > 0 && isPlainObject(prs[0]) && typeof prs[0].number === 'number'
      ? integer(prs[0].number, 'webhook.check_run.pull_requests[0].number', 1)
      : undefined;
    return { installationId, repository, headSha, prNumber: firstPr, event };
  }

  if (event === 'check_suite') {
    const cs = object(payload.check_suite, 'webhook.check_suite');
    const headSha = sha(cs.head_sha, 'webhook.check_suite.head_sha');
    return { installationId, repository, headSha, event };
  }

  if (event === 'status') {
    const headSha = sha(payload.sha, 'webhook.status.sha');
    return { installationId, repository, headSha, event };
  }

  if (event === 'merge_group') {
    const mg = object(payload.merge_group, 'webhook.merge_group');
    const headSha = sha(mg.head_sha, 'webhook.merge_group.head_sha');
    return { installationId, repository, headSha, event };
  }

  if (event === 'ping') {
    return null;
  }

  return null;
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
    const key = makeTargetKey(target.repository, target.headSha);
    if (this.deliveries.has(deliveryId)) {
      const existing = this.items.get(key);
      return { deduplicated: true, dirtySeq: existing?.dirtySeq ?? 0, key };
    }

    const existing = this.items.get(key);
    const dirtySeq = (existing?.dirtySeq ?? 0) + 1;
    const item: OutboxItem = {
      key,
      installationId: target.installationId,
      repository: target.repository,
      headSha: target.headSha,
      prNumber: target.prNumber ?? existing?.prNumber,
      dirtySeq,
      attempts: 0,
      updatedAtMs: nowMs,
      // 保留既有的未過期 processingUntilMs 租約，同時靠遞增 dirtySeq 讓處理中的 Worker 偵測並重排檢查。
      processingUntilMs: existing?.processingUntilMs ?? 0,
      leaseToken: existing?.leaseToken ?? null,
    };
    this.items.set(key, item);
    this.deliveries.set(deliveryId, nowMs);
    return { deduplicated: false, dirtySeq, key };
  }

  public async claimNext(nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS): Promise<OutboxItem | null> {
    let best: OutboxItem | null = null;
    for (const item of this.items.values()) {
      if (item.processingUntilMs > nowMs) continue;
      if (!best || item.updatedAtMs < best.updatedAtMs) {
        best = item;
      }
    }
    if (!best) return null;
    const claimed: OutboxItem = {
      ...best,
      attempts: best.attempts + 1,
      processingUntilMs: nowMs + leaseTtlMs,
      leaseToken: randomUUID(),
    };
    this.items.set(claimed.key, claimed);
    return claimed;
  }

  public async getDirtySeq(key: string): Promise<number | null> {
    return this.items.get(key)?.dirtySeq ?? null;
  }

  public async ackComplete(key: string, leaseToken: string, expectedDirtySeq: number): Promise<boolean> {
    const current = this.items.get(key);
    if (!current || current.leaseToken !== leaseToken) return false;
    if (current.dirtySeq !== expectedDirtySeq) {
      // 若飛行期間有新 webhook 推升了 dirtySeq，絕不可清掉紀錄；立即釋放租約讓下一輪立即重新評估。
      this.items.set(key, { ...current, processingUntilMs: 0, leaseToken: null });
      return false;
    }
    this.items.delete(key);
    return true;
  }

  public async releaseWithRetry(key: string, leaseToken: string, backoffMs: number, nowMs = Date.now()): Promise<void> {
    const current = this.items.get(key);
    if (!current || current.leaseToken !== leaseToken) return;
    this.items.set(key, {
      ...current,
      processingUntilMs: nowMs + Math.max(0, backoffMs),
      leaseToken: null,
    });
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
          items[k] = {
            key: v.key,
            installationId: Number(v.installationId),
            repository: String(v.repository),
            headSha: String(v.headSha),
            prNumber: typeof v.prNumber === 'number' ? v.prNumber : undefined,
            dirtySeq: Number(v.dirtySeq),
            attempts: Number(v.attempts ?? 0),
            updatedAtMs: Number(v.updatedAtMs ?? 0),
            processingUntilMs: Number(v.processingUntilMs ?? 0),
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
    // 透過同目錄寫入暫存檔後原子 rename，確保伺服器崩潰時不損毀既有的 Outbox 狀態。
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.filePath);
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
      const key = makeTargetKey(target.repository, target.headSha);
      if (Object.hasOwn(state.deliveries, deliveryId)) {
        return { deduplicated: true, dirtySeq: state.items[key]?.dirtySeq ?? 0, key };
      }
      const existing = state.items[key];
      const dirtySeq = (existing?.dirtySeq ?? 0) + 1;
      state.items[key] = {
        key,
        installationId: target.installationId,
        repository: target.repository,
        headSha: target.headSha,
        prNumber: target.prNumber ?? existing?.prNumber,
        dirtySeq,
        attempts: 0,
        updatedAtMs: nowMs,
        processingUntilMs: existing?.processingUntilMs ?? 0,
        leaseToken: existing?.leaseToken ?? null,
      };
      state.deliveries[deliveryId] = nowMs;
      this.saveState(state);
      return { deduplicated: false, dirtySeq, key };
    });
  }

  public claimNext(nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS): Promise<OutboxItem | null> {
    return this.runSerialized(() => {
      const state = this.loadState();
      let best: OutboxItem | null = null;
      for (const item of Object.values(state.items)) {
        if (item.processingUntilMs > nowMs) continue;
        if (!best || item.updatedAtMs < best.updatedAtMs) best = item;
      }
      if (!best) return null;
      const claimed: OutboxItem = {
        ...best,
        attempts: best.attempts + 1,
        processingUntilMs: nowMs + leaseTtlMs,
        leaseToken: randomUUID(),
      };
      state.items[claimed.key] = claimed;
      this.saveState(state);
      return claimed;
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
        state.items[key] = { ...current, processingUntilMs: 0, leaseToken: null };
        this.saveState(state);
        return false;
      }
      delete state.items[key];
      this.saveState(state);
      return true;
    });
  }

  public releaseWithRetry(key: string, leaseToken: string, backoffMs: number, nowMs = Date.now()): Promise<void> {
    return this.runSerialized(() => {
      const state = this.loadState();
      const current = state.items[key];
      if (!current || current.leaseToken !== leaseToken) return;
      state.items[key] = {
        ...current,
        processingUntilMs: nowMs + Math.max(0, backoffMs),
        leaseToken: null,
      };
      this.saveState(state);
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
  nowMs?: number;
}): Promise<WebhookHttpResult> {
  if (input.rawBody.length > MAX_WEBHOOK_BYTES) {
    return { status: 413, body: { error: 'payload_too_large' } };
  }
  if (!verifyWebhookSignature(input.rawBody, input.headers['x-hub-signature-256'], input.secret)) {
    return { status: 401, body: { error: 'invalid_signature' } };
  }
  let deliveryId: string;
  try {
    deliveryId = parseDeliveryId(input.headers['x-github-delivery']);
  } catch {
    return { status: 400, body: { error: 'invalid_delivery_id' } };
  }
  const event = (input.headers['x-github-event'] ?? '').trim();
  if (!event) {
    return { status: 400, body: { error: 'missing_event' } };
  }

  let payload: unknown;
  try {
    payload = parseStrictJson(input.rawBody.toString('utf8'), 'webhook.body');
  } catch {
    return { status: 400, body: { error: 'invalid_json' } };
  }

  let target: DirtyTarget | null;
  try {
    target = extractDirtyTarget(event, payload);
  } catch {
    return { status: 400, body: { error: 'invalid_target' } };
  }

  if (!target) {
    return { status: 202, body: { ok: true, ignored: true, event } };
  }

  // 先完成持久寫前 Outbox 寫入才回 202 Accepted；持久寫入失敗時回 503，不提前向 GitHub 確認已收件。
  try {
    const queued = await input.store.enqueueDirty(target, deliveryId, input.nowMs);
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
