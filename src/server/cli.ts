// 檔案用途：伺服器端 GitHub App Gate 獨立啟動入口（支援 node >= 22.6 strip-types 與 bun），不與本機 CLI src/cli.ts 混用；所在層：伺服器啟動層（不匯入至 src/index.ts）；主要關聯：src/server/app.ts、deploy/Dockerfile.server-gate。
import { readFileSync } from 'node:fs';
import { GitHubAppClient } from './check-run.ts';
import { createWebhookHttpServer, ServerGateApp } from './app.ts';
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

function parsePositiveIntervalMs(raw: string | undefined, fallbackMs: number, name: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallbackMs;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid positive interval in ${name}`);
  }
  return Math.floor(num);
}

const defaultScheduleInterval: IntervalScheduleFn = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  // 呼叫 unref() 確保背景排程計時器在測試或優雅關機期間不會獨自阻擋執行緒退出。
  handle.unref?.();
  return () => {
    clearInterval(handle);
  };
};

export function startServerFromEnv(overrides: StartServerDependencies = {}): { close: () => void } {
  const env = overrides.env ?? process.env;
  const host = (env.REVIEWLATCH_GITHUB_HOST ?? 'github.com').trim();
  const port = Number(env.PORT ?? '8787');
  const checkName = (env.REVIEWLATCH_CHECK_NAME ?? 'reviewlatch/gate').trim();
  const recoveryIntervalMs = parsePositiveIntervalMs(
    env.REVIEWLATCH_RECOVERY_INTERVAL_MS,
    60_000,
    'REVIEWLATCH_RECOVERY_INTERVAL_MS',
  );
  const reconcileIntervalMs = parsePositiveIntervalMs(
    env.REVIEWLATCH_RECONCILE_INTERVAL_MS,
    300_000,
    'REVIEWLATCH_RECONCILE_INTERVAL_MS',
  );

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
      });
    clientRef = clientRef ?? concreteClient;
    appRef = builtApp;
  }

  const client = clientRef;
  const app = appRef;
  const log = overrides.log ?? ((line: string) => console.log(line));
  const server = overrides.server ?? createWebhookHttpServer(app);

  server.listen(port, '0.0.0.0', () => {
    log(JSON.stringify({ event: 'reviewlatch_server_gate_listening', port, host }));
  });

  const schedule = overrides.scheduleInterval ?? defaultScheduleInterval;

  const stopWorkerTimer = schedule(() => {
    void app.processNextOutboxItem().catch(() => {
      // Worker 失敗已由 Outbox 租約與重試接手，此處不印出敏感環境資訊。
    });
  }, 1_000);

  let recoveryInFlight = false;
  const stopRecoveryTimer = schedule(() => {
    if (recoveryInFlight) return;
    recoveryInFlight = true;
    void app
      .pollAndRedeliverFailedWebhooks()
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

const isDirectEntry = typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]?.endsWith('cli.ts');
if (isDirectEntry) {
  startServerFromEnv();
}
