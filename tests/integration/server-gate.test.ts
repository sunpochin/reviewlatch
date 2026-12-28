// 檔案用途：驗證 Server-Side GitHub App Gate 之 HMAC-SHA256 驗簽、202 前 Outbox 寫入、單飛 dirtySeq 搶佔、預設分支政策隔離、SSRF 防禦與唯讀 AsyncForgeReader 邊界；所在層：整合測試；主要關聯：src/server/webhook.ts、src/server/check-run.ts、src/server/app.ts、src/adapters/http.ts。
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { isPlainObject, object, parseStrictJson } from '../../src/model.ts';
import { isGlobalPublicUnicastIp, StrictHttpClient } from '../../src/adapters/http.ts';
import { createWebhookHttpServer, ServerGateApp } from '../../src/server/app.ts';
import { GitHubAppClient, signGitHubAppJwt } from '../../src/server/check-run.ts';
import { FileOutboxStore, InMemoryOutboxStore, verifyWebhookSignature, type OutboxStore } from '../../src/server/webhook.ts';

const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BASE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SECRET = 'synthetic-webhook-secret-0123456789';
const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function signBody(body: Buffer, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function makePrWebhookBody(headSha = HEAD_SHA, prNumber = 7): Buffer {
  return Buffer.from(
    JSON.stringify({
      action: 'synchronize',
      installation: { id: 9001 },
      repository: { full_name: 'acme-corp/checkout-svc' },
      pull_request: {
        number: prNumber,
        head: { sha: headSha },
      },
    }),
    'utf8',
  );
}

describe('Server-Gate SSRF & HTTP Transport Hardening', () => {
  test('blocks private, loopback, IMDS, CGNAT, NAT64, and IPv4-mapped IPv6 addresses while allowing global unicast', () => {
    for (const blocked of [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '168.63.129.16',
      '192.0.0.192',
      '100.100.100.200',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:0:127.0.0.1',
      '64:ff9b::10.0.0.1',
      '64:ff9b:1::1',
      '100::1',
      '2001::1',
      '2001:2::1',
      '2001:20::1',
      '2001:db8::1',
      '3fff::1',
      '2002:7f00:0001::1',
    ]) {
      expect(isGlobalPublicUnicastIp(blocked)).toBe(false);
    }
    expect(isGlobalPublicUnicastIp('140.82.114.4')).toBe(true);
    expect(isGlobalPublicUnicastIp('2606:4700:4700::1111')).toBe(true);
  });

  test('StrictHttpClient rejects DNS rebinding to private IP and blocks 3xx redirects', async () => {
    const client = new StrictHttpClient({
      allowedHosts: ['api.github.com'],
      resolveHost: async () => ['169.254.169.254'],
    });
    await expect(client.request({ host: 'api.github.com', path: '/zen' })).rejects.toThrow('Resolved non-public IP');

    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
    const addr = redirectServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const loopbackClient = new StrictHttpClient({
        allowedHosts: ['gitea.example.test'],
        allowInsecureTestLoopback: true,
      });
      await expect(
        loopbackClient.request({ host: '127.0.0.1', port, path: '/api/v1/version' }),
      ).rejects.toThrow('HTTP redirect 302 blocked');
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
    }
  });
});

describe('Server-Gate Webhook, Outbox, Single-Flight & Policy Isolation', () => {
  test('verifies HMAC-SHA256 on raw bytes, deduplicates deliveries, and fails 503 when outbox write fails', async () => {
    const raw = makePrWebhookBody();
    expect(verifyWebhookSignature(raw, signBody(raw), SECRET)).toBe(true);
    expect(verifyWebhookSignature(raw, 'sha1=deadbeef', SECRET)).toBe(false);
    expect(verifyWebhookSignature(Buffer.from(`${raw.toString('utf8')} `), signBody(raw), SECRET)).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'rl-outbox-'));
    try {
      const store = new FileOutboxStore(join(dir, 'outbox.json'));
      const client = new GitHubAppClient({
        appId: 4242,
        privateKeyPem: TEST_PEM,
        transport: async () => ({ status: 200, headers: {}, body: '{}' }),
      });
      const app = new ServerGateApp({ store, client, webhookSecret: SECRET });

      const headers = {
        'x-github-event': 'pull_request',
        'x-github-delivery': '11111111-2222-4333-8444-555555555555',
        'x-hub-signature-256': signBody(raw),
      };
      const first = await app.handleHttpWebhook(raw, headers);
      expect(first.status).toBe(202);
      expect(first.body.deduplicated).toBe(false);

      const dup = await app.handleHttpWebhook(raw, headers);
      expect(dup.status).toBe(202);
      expect(dup.body.deduplicated).toBe(true);

      const badSig = await app.handleHttpWebhook(raw, { ...headers, 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) });
      expect(badSig.status).toBe(401);

      // 若 Outbox 寫入失敗，絕不可回傳 202 Accepted（必須回 503）。
      const brokenStore: OutboxStore = {
        enqueueDirty: async () => { throw new Error('disk_full'); },
        claimNext: async () => null,
        getDirtySeq: async () => null,
        ackComplete: async () => false,
        releaseWithRetry: async () => {},
      };
      const brokenApp = new ServerGateApp({ store: brokenStore, client, webhookSecret: SECRET });
      const failRes = await brokenApp.handleHttpWebhook(raw, headers);
      expect(failRes.status).toBe(503);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reads policy strictly from default branch, posts in_progress before PATCH complete, and fails closed on dirtySeq preempt', async () => {
    const store = new InMemoryOutboxStore();
    const policyCalls: string[] = [];
    const checkRunWrites: Array<{ method: string; body: Record<string, unknown> }> = [];
    let simulateNewWebhookDuringEval = true;

    const defaultPolicy = {
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    };

    const client = new GitHubAppClient({
      appId: 4242,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          const parsed = object(parseStrictJson(body ?? '{}'));
          const perms = isPlainObject(parsed.permissions) ? parsed.permissions : {};
          expect(parsed.repositories).toEqual(['checkout-svc']);
          expect(perms.contents).toBe('read');
          expect(perms.pull_requests).toBe('read');
          expect(perms.checks).toBe('write');
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_synthetic_scoped_token' }) };
        }
        if (method === 'POST' && path === '/repos/acme-corp/checkout-svc/check-runs') {
          const parsed = object(parseStrictJson(body ?? '{}'));
          checkRunWrites.push({ method, body: parsed });
          return { status: 201, headers: {}, body: JSON.stringify({ id: 700 + checkRunWrites.length }) };
        }
        if (method === 'PATCH' && path.startsWith('/repos/acme-corp/checkout-svc/check-runs/')) {
          const parsed = object(parseStrictJson(body ?? '{}'));
          checkRunWrites.push({ method, body: parsed });
          return { status: 200, headers: {}, body: JSON.stringify({ id: 701 }) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/contents/reviewlatch.json')) {
          policyCalls.push(path);
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              encoding: 'base64',
              content: Buffer.from(JSON.stringify(defaultPolicy), 'utf8').toString('base64'),
            }),
          };
        }
        if (method === 'GET' && path === `/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/pulls`) {
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, state: 'open' }]) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/7') {
          if (simulateNewWebhookDuringEval) {
            simulateNewWebhookDuringEval = false;
            await store.enqueueDirty(
              { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request_review' },
              '22222222-2222-4333-8444-555555555555',
            );
          }
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: HEAD_SHA, ref: 'feat/x', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              { user: { login: 'alice-reviewer' }, state: 'APPROVED', commit_id: HEAD_SHA, submitted_at: '2026-12-28T10:00:00Z', body: '' },
            ]),
          };
        }
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/check-runs`)) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ total_count: 1, check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }] }),
          };
        }
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/status`)) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/7/comments')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/issues/7/events')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls?state=open')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const app = new ServerGateApp({ store, client, webhookSecret: SECRET });
    const raw = makePrWebhookBody();
    const res = await app.handleHttpWebhook(raw, {
      'x-github-event': 'pull_request',
      'x-github-delivery': '11111111-2222-4333-8444-555555555555',
      'x-hub-signature-256': signBody(raw),
    });
    expect(res.status).toBe(202);

    // 第一次處理：途中偵測到新事件，必須重排為 in_progress 而不可蓋上過時 success。
    const round1 = await app.processNextOutboxItem();
    expect(round1.conclusion).toBe('requeued');
    expect(checkRunWrites.every((w) => w.method === 'POST' && w.body.status === 'in_progress')).toBe(true);

    // 第二次處理：無新事件搶佔，正常完成 PATCH completed/success。
    const round2 = await app.processNextOutboxItem();
    expect(round2.conclusion).toBe('success');
    expect(policyCalls.every((p) => p.includes('ref=main'))).toBe(true);
    const lastWrite = checkRunWrites[checkRunWrites.length - 1]!;
    expect(lastWrite.method).toBe('PATCH');
    expect(lastWrite.body.conclusion).toBe('success');
    expect(store.snapshotCount()).toBe(0);

    // 驗證 JWT 格式正確（header.payload.sig）與 HTTP 伺服器 /healthz 端點。
    expect(signGitHubAppJwt(4242, TEST_PEM).split('.').length).toBe(3);
    const srv = createWebhookHttpServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const srvAddr = srv.address();
    const srvPort = typeof srvAddr === 'object' && srvAddr ? srvAddr.port : 0;
    try {
      const healthResp = await fetch(`http://127.0.0.1:${srvPort}/healthz`);
      expect(healthResp.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
