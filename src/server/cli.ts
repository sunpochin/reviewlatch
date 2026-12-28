// 檔案用途：伺服器端 GitHub App Gate 獨立啟動入口（支援 node >= 22.6 strip-types 與 bun），不與本機 CLI src/cli.ts 混用；所在層：伺服器啟動層（不匯入至 src/index.ts）；主要關聯：src/server/app.ts、deploy/Dockerfile.server-gate。
import { readFileSync } from 'node:fs';
import { GitHubAppClient } from './check-run.ts';
import { createWebhookHttpServer, ServerGateApp } from './app.ts';
import { FileOutboxStore } from './webhook.ts';

function requiredEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

export function startServerFromEnv(): { close: () => void } {
  const appId = Number(requiredEnv('REVIEWLATCH_APP_ID'));
  const webhookSecret = requiredEnv('REVIEWLATCH_WEBHOOK_SECRET');
  const keyPath = requiredEnv('REVIEWLATCH_PRIVATE_KEY_PATH');
  const privateKeyPem = readFileSync(keyPath, 'utf8');
  const host = (process.env.REVIEWLATCH_GITHUB_HOST ?? 'github.com').trim();
  const allowedHosts = (process.env.REVIEWLATCH_ALLOWED_HOSTS ?? host)
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  const outboxPath = (process.env.REVIEWLATCH_OUTBOX_PATH ?? '/var/lib/reviewlatch/outbox.json').trim();
  const port = Number(process.env.PORT ?? '8787');
  const checkName = (process.env.REVIEWLATCH_CHECK_NAME ?? 'reviewlatch/gate').trim();

  const store = new FileOutboxStore(outboxPath);
  const client = new GitHubAppClient({
    appId,
    privateKeyPem,
    host,
    allowedHosts,
  });
  const app = new ServerGateApp({
    store,
    client,
    webhookSecret,
    checkName,
  });

  const server = createWebhookHttpServer(app);
  server.listen(port, '0.0.0.0', () => {
    console.log(JSON.stringify({ event: 'reviewlatch_server_gate_listening', port, host }));
  });

  const timer = setInterval(() => {
    void app.processNextOutboxItem().catch(() => {
      // Worker 失敗已由 Outbox 租約與重試接手，此處不印出敏感環境資訊。
    });
  }, 1_000);

  return {
    close: () => {
      clearInterval(timer);
      server.close();
    },
  };
}

const isDirectEntry = typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]?.endsWith('cli.ts');
if (isDirectEntry) {
  startServerFromEnv();
}
