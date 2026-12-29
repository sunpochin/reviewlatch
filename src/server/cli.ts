// 檔案用途：伺服器端 GitHub App Gate 獨立啟動入口（支援 node >= 22.6 strip-types 與 bun），不與本機 CLI src/cli.ts 混用；所在層：伺服器啟動層（不匯入至 src/index.ts）；主要關聯：src/server/app.ts、deploy/Dockerfile.server-gate。
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GitHubAppClient } from './check-run.ts';
import { createWebhookHttpServer, DEFAULT_RECOVERY_WINDOW_MS, ServerGateApp } from './app.ts';
import { FileOutboxStore, type OutboxStore } from './webhook.ts';

export type IntervalCancelFn = () => void;
export type IntervalScheduleFn = (callback: () => void, intervalMs: number) => IntervalCancelFn;

export type StartServerDependencies = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readPrivateKey?: (keyPath: string) => string;
  readonly store?: OutboxStore;
  readonly client?: Pick<GitHubAppClient, 'listInstallationRepositories'>;
  readonly app?: Pick<
    ServerGateApp,
    'handleHttpWebhook' | 'processNextOutboxItem' | 'pollAndRedeliverFailedWebhooks' | 'reconcileOpenPulls'
  >;
  readonly server?: {
    readonly listen: (port: number, host: string, onListen?: () => void) => void;
    readonly close: () => void;
  };
  readonly scheduleInterval?: IntervalScheduleFn;
  readonly log?: (line: string) => void;
};

function requiredEnv(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const val = env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 8787;
  const trimmed = raw.trim();
  // 嚴格驗證 PORT 為純十進位數字且介於 1..65535，拒絕空字串、0（系統隨機埠）或非數字輸入。
  if (!/^\d+$/.test(trimmed)) {
    throw new Error('Invalid PORT: must be digits in 1..65535');
  }
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Invalid PORT: must be digits in 1..65535');
  }
  return port;
}

function parsePositiveIntervalMs(raw: string | undefined, fallbackMs: number, name: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallbackMs;
  // 嚴格驗證純正整數十進位字串並確認為安全整數，防止 "0.5" 遭 Math.floor 截斷為 0 ms。
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`Invalid positive interval in ${name}`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid positive interval in ${name}`);
  }
  return num;
}

const defaultScheduleInterval: IntervalScheduleFn = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  // 呼叫 unref() 確保背景排程計時器在測試或優雅關機期間不會獨自阻擋執行緒退出。
  handle.unref?.();
  return () => {
    clearInterval(handle);
  };
};

const MAX_WORKER_DRAIN_PER_TICK = 10;
const MAX_RECOVERY_WINDOW_MS = 72 * 60 * 60 * 1_000;

function parseRecoveryWindowMs(raw: string | undefined): number {
  const value = parsePositiveIntervalMs(raw, DEFAULT_RECOVERY_WINDOW_MS, 'REVIEWLATCH_RECOVERY_WINDOW_MS');
  return Math.min(value, MAX_RECOVERY_WINDOW_MS);
}

export function startServerFromEnv(overrides: StartServerDependencies = {}): { close: () => void } {
  const env = overrides.env ?? process.env;
  const host = (env.REVIEWLATCH_GITHUB_HOST ?? 'github.com').trim();
  const port = parsePort(env.PORT);
  const checkName = (env.REVIEWLATCH_CHECK_NAME ?? 'reviewlatch/gate').trim();
  const recoveryIntervalMs = parsePositiveIntervalMs(
    env.REVIEWLATCH_RECOVERY_INTERVAL_MS,
    60_000,
    'REVIEWLATCH_RECOVERY_INTERVAL_MS',
  );
  const recoveryWindowMs = parseRecoveryWindowMs(env.REVIEWLATCH_RECOVERY_WINDOW_MS);
  const reconcileIntervalMs = parsePositiveIntervalMs(
    env.REVIEWLATCH_RECONCILE_INTERVAL_MS,
    300_000,
    'REVIEWLATCH_RECONCILE_INTERVAL_MS',
  );
  const log = overrides.log ?? ((line: string) => console.log(line));

  let clientRef = overrides.client;
  let appRef = overrides.app;

  if (!clientRef || !appRef) {
    const webhookSecret = requiredEnv(env, 'REVIEWLATCH_WEBHOOK_SECRET');
    const store =
      overrides.store
      ?? new FileOutboxStore((env.REVIEWLATCH_OUTBOX_PATH ?? '/var/lib/reviewlatch/outbox.json').trim());

    let concreteClient: GitHubAppClient;
    if (clientRef instanceof GitHubAppClient) {
      concreteClient = clientRef;
    } else {
      const appId = Number(requiredEnv(env, 'REVIEWLATCH_APP_ID'));
      const keyPath = requiredEnv(env, 'REVIEWLATCH_PRIVATE_KEY_PATH');
      const privateKeyPem = overrides.readPrivateKey
        ? overrides.readPrivateKey(keyPath)
        : readFileSync(keyPath, 'utf8');
      const allowedHosts = (env.REVIEWLATCH_ALLOWED_HOSTS ?? host)
        .split(',')
        .map((h) => h.trim())
        .filter(Boolean);
      concreteClient = new GitHubAppClient({
        appId,
        privateKeyPem,
        host,
        allowedHosts,
      });
    }

    const builtApp =
      appRef
      ?? new ServerGateApp({
        store,
        client: concreteClient,
        webhookSecret,
        checkName,
        onRecoveryAlert: ({ permanentFailureAlerts, exhaustedGuids }) => {
          // 僅輸出非機密的交付識別碼與 HTTP 狀態碼，協助維運人員立即察覺 401/403/413 或重送耗盡告警。
          log(JSON.stringify({
            event: 'reviewlatch_webhook_recovery_alert',
            permanentFailureCount: permanentFailureAlerts.length,
            permanentFailures: permanentFailureAlerts.map((a) => ({
              guid: a.guid,
              statusCode: a.statusCode,
            })),
            exhaustedGuids,
          }));
        },
      });
    clientRef = clientRef ?? concreteClient;
    appRef = builtApp;
  }

  const client = clientRef;
  const app = appRef;
  const server = overrides.server ?? createWebhookHttpServer(app);

  server.listen(port, '0.0.0.0', () => {
    log(JSON.stringify({ event: 'reviewlatch_server_gate_listening', port, host }));
  });

  const schedule = overrides.scheduleInterval ?? defaultScheduleInterval;

  let workerInFlight = false;
  const stopWorkerTimer = schedule(() => {
    // 單飛防護避免慢速 API 呼叫期間每秒重入堆疊多個併發 Worker；每次 tick 有上限地排空佇列以降低 fanout 積壓。
    if (workerInFlight) return;
    workerInFlight = true;
    void (async () => {
      for (let i = 0; i < MAX_WORKER_DRAIN_PER_TICK; i++) {
        const res = await app.processNextOutboxItem();
        if (!res.processed) break;
      }
    })()
      .catch(() => {
        // Worker 失敗已由 Outbox 租約與重試接手，此處不印出敏感環境資訊。
      })
      .finally(() => {
        workerInFlight = false;
      });
  }, 1_000);

  let recoveryInFlight = false;
  const stopRecoveryTimer = schedule(() => {
    if (recoveryInFlight) return;
    recoveryInFlight = true;
    void app
      .pollAndRedeliverFailedWebhooks(recoveryWindowMs)
      .catch(() => {
        // 補發輪詢遇網路波動時靜默等待下一週期重試，避免洩漏憑證或中斷程序。
      })
      .finally(() => {
        recoveryInFlight = false;
      });
  }, recoveryIntervalMs);

  let reconcileInFlight = false;
  const stopReconcileTimer = schedule(() => {
    if (reconcileInFlight) return;
    reconcileInFlight = true;
    void (async () => {
      const repos = await client.listInstallationRepositories();
      for (const inst of repos) {
        try {
          await app.reconcileOpenPulls(inst.installationId, inst.repository);
        } catch {
          // 單一儲存庫對帳失敗不得阻斷同批次其他安裝與儲存庫的開放 PR 對帳。
        }
      }
    })()
      .catch(() => {
        // 安裝列舉暫時失敗時保留至下一週期再試。
      })
      .finally(() => {
        reconcileInFlight = false;
      });
  }, reconcileIntervalMs);

  return {
    close: () => {
      stopWorkerTimer();
      stopRecoveryTimer();
      stopReconcileTimer();
      server.close();
    },
  };
}

function isDirectEntrypoint(): boolean {
  if (typeof process === 'undefined' || !Array.isArray(process.argv)) return false;
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // 透過 realpathSync + fileURLToPath(import.meta.url) 精確比對真實檔案路徑，避免本機 src/cli.ts 或同名腳本意外啟動 HTTP 監聽。
    const currentFile = realpathSync(fileURLToPath(import.meta.url));
    return realpathSync(entry) === currentFile;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  const running = startServerFromEnv();
  // 容器 PID 1 不會自動回應 SIGTERM；註冊單次關機監聽以停止計時器並優雅關閉 HTTP 伺服器。
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    running.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
