// 檔案用途：協調 Outbox 單飛租約、預設分支政策讀取、純核心 evaluate() 裁決、Check Run 寫入、Webhook 補送輪詢與 HTTP 入口；所在層：伺服器端閘門層（不匯入至 src/index.ts）；主要關聯：src/server/webhook.ts、src/server/check-run.ts、src/gate.ts、docs/rfc-github-app-server-gate.md。
import http from 'node:http';
import { evaluate, type Decision, type Reason } from '../gate.ts';
import type { AsyncForgeReader } from '../adapters/contract.ts';
import { DEFAULT_CHECK_NAME, GitHubAppClient } from './check-run.ts';
import { handleWebhookRequest, MAX_WEBHOOK_BYTES, type OutboxItem, type OutboxStore } from './webhook.ts';

export const MAX_OUTBOX_ATTEMPTS = 3;

export type ServerGateOptions = {
  readonly store: OutboxStore;
  readonly client: GitHubAppClient;
  readonly webhookSecret: string;
  readonly checkName?: string;
  readonly maxAttempts?: number;
  readonly retryBackoffMs?: number;
  readonly nowMs?: () => number;
};

export type ProcessOutboxResult = {
  readonly processed: boolean;
  readonly key?: string;
  readonly conclusion?: 'success' | 'failure' | 'requeued';
  readonly checkRunId?: number;
};

export class ServerGateApp {
  private readonly store: OutboxStore;
  private readonly client: GitHubAppClient;
  private readonly webhookSecret: string;
  private readonly checkName: string;
  private readonly maxAttempts: number;
  private readonly retryBackoffMs: number;
  private readonly nowMs: () => number;

  constructor(options: ServerGateOptions) {
    this.store = options.store;
    this.client = options.client;
    this.webhookSecret = options.webhookSecret;
    this.checkName = options.checkName ?? DEFAULT_CHECK_NAME;
    this.maxAttempts = options.maxAttempts ?? MAX_OUTBOX_ATTEMPTS;
    this.retryBackoffMs = options.retryBackoffMs ?? 5_000;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public async handleHttpWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>) {
    return await handleWebhookRequest({
      rawBody,
      headers,
      secret: this.webhookSecret,
      store: this.store,
      nowMs: this.nowMs(),
    });
  }

  public async processNextOutboxItem(): Promise<ProcessOutboxResult> {
    const item = await this.store.claimNext(this.nowMs());
    if (!item || !item.leaseToken) {
      return { processed: false };
    }
    return await this.processClaimedItem(item);
  }

  private async processClaimedItem(item: OutboxItem): Promise<ProcessOutboxResult> {
    const leaseToken = item.leaseToken!;
    let token: string | null = null;
    let checkRunId: number | null = null;

    try {
      token = await this.client.createScopedInstallationToken(item.installationId, item.repository);
      // 步驟 1：立即 POST 全新 in_progress Check Run，使該 headSha 上先前的 completed/success 失效。
      checkRunId = await this.client.createCheckRunInProgress({
        repo: item.repository,
        token,
        headSha: item.headSha,
        checkName: this.checkName,
      });

      // 步驟 2：嚴格從預設分支讀取政策（不受 PR head 竄改），並使用唯讀 AsyncForgeReader 抓取授權 PR 狀態。
      const policy = await this.client.fetchDefaultBranchPolicy(item.repository, token);
      const reader: AsyncForgeReader = this.client.createReadOnlyForgeReader(token);

      const prNumbers = await this.client.listOpenPullNumbersForHead(item.repository, item.headSha, token);
      const targetPrs = prNumbers.length > 0
        ? prNumbers
        : item.prNumber !== undefined
          ? [item.prNumber]
          : [];

      let finalDecision: Decision;
      if (targetPrs.length === 0) {
        finalDecision = { ready: false, reasons: [{ code: 'closed' }] };
      } else {
        const decisions: Decision[] = [];
        for (const prNum of targetPrs) {
          const snapshot = await reader.collectSnapshot(item.repository, prNum, policy, {
            includeDependents: true,
          });
          decisions.push(evaluate(snapshot, policy, { purpose: 'merge', releaseAuthorized: false }));
        }
        // 多個開放 PR 共用同一 headSha 時，任何一個被阻擋即整體 fail closed。
        const blocked = decisions.filter((d) => !d.ready);
        if (blocked.length === 0) {
          finalDecision = { ready: true, reasons: [] };
        } else {
          const combinedReasons: Reason[] = [];
          for (const b of blocked) combinedReasons.push(...b.reasons);
          finalDecision = { ready: false, reasons: combinedReasons };
        }
      }

      // 步驟 3：送出完成結果前複查 dirtySeq，防止在評估飛行途中收到新事件而蓋上過時綠燈。
      const latestSeq = await this.store.getDirtySeq(item.key);
      if (latestSeq !== null && latestSeq !== item.dirtySeq) {
        await this.client.createCheckRunInProgress({
          repo: item.repository,
          token,
          headSha: item.headSha,
          checkName: this.checkName,
        });
        await this.store.ackComplete(item.key, leaseToken, item.dirtySeq);
        return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
      }

      await this.client.completeCheckRun({
        repo: item.repository,
        token,
        checkRunId,
        decision: finalDecision,
      });

      const completed = await this.store.ackComplete(item.key, leaseToken, item.dirtySeq);
      if (!completed) {
        // 完成寫入期間 dirtySeq 又被推升：立即補發一筆 in_progress 避免過時 success 留存。
        await this.client.createCheckRunInProgress({
          repo: item.repository,
          token,
          headSha: item.headSha,
          checkName: this.checkName,
        });
        return { processed: true, key: item.key, conclusion: 'requeued', checkRunId };
      }

      return {
        processed: true,
        key: item.key,
        conclusion: finalDecision.ready ? 'success' : 'failure',
        checkRunId,
      };
    } catch {
      // 任何 API 失敗、分頁截斷或無效政策一律 fail closed：重試耗盡時必須將該次 Check Run 標為 failure。
      if (item.attempts >= this.maxAttempts) {
        if (token && checkRunId !== null) {
          try {
            await this.client.completeCheckRun({
              repo: item.repository,
              token,
              checkRunId,
              failureSummary: 'Gate failed closed due to invalid default-branch policy or remote API error.',
            });
          } catch {
            // 無法更新 Check Run 時保留已開啟的 in_progress（不讓舊 success 生效）。
          }
        }
        await this.store.ackComplete(item.key, leaseToken, item.dirtySeq);
        return { processed: true, key: item.key, conclusion: 'failure', checkRunId: checkRunId ?? undefined };
      }
      await this.store.releaseWithRetry(item.key, leaseToken, this.retryBackoffMs, this.nowMs());
      return { processed: true, key: item.key, conclusion: 'requeued', checkRunId: checkRunId ?? undefined };
    }
  }

  public async reconcileOpenPulls(installationId: number, repo: string): Promise<number> {
    // 定期對帳掃描：針對所有活躍開放 PR 排入重新評估（涵蓋先前已 completed/success 的 PR），防堵 Outbox 暫停漏單。
    const token = await this.client.createScopedInstallationToken(installationId, repo);
    const openPrs = await this.client.listRecentOpenPulls(repo, token, 30);
    let enqueued = 0;
    for (const pr of openPrs) {
      const syntheticDelivery = `00000000-0000-4000-8000-${String(pr.number).padStart(12, '0')}`;
      await this.store.enqueueDirty(
        {
          installationId,
          repository: repo,
          headSha: pr.headSha,
          prNumber: pr.number,
          event: 'reconcile',
        },
        `${syntheticDelivery.slice(0, 24)}${pr.headSha.slice(0, 12)}`,
        this.nowMs(),
      );
      enqueued += 1;
    }
    return enqueued;
  }

  public async pollAndRedeliverFailedWebhooks(maxAgeMs = 60 * 60 * 1000): Promise<number> {
    const deliveries = await this.client.listRecentDeliveries();
    const now = this.nowMs();
    let retried = 0;
    for (const d of deliveries) {
      if (d.statusCode >= 400 && now - d.deliveredAtMs <= maxAgeMs) {
        await this.client.redeliverAppDelivery(d.id);
        retried += 1;
      }
    }
    return retried;
  }
}

export function createWebhookHttpServer(app: ServerGateApp): http.Server {
  return http.createServer((req, res) => {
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

    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_WEBHOOK_BYTES) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'payload_too_large' }));
        req.destroy();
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
          res.writeHead(result.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result.body));
        })
        .catch(() => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal_error' }));
        });
    });
  });
}
