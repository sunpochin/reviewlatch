// 檔案用途：驗證 Server-Side GitHub App Gate 之 HMAC-SHA256 驗簽、自我迴圈防護、雙階段租約圍欄、GraphQL 討論串、頂層與行內評論、SSRF 硬化與補發規劃；所在層：整合測試；主要關聯：src/server/webhook.ts、src/server/check-run.ts、src/server/app.ts、src/adapters/http.ts。
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { InputError, isPlainObject, object, parseStrictJson, UNKNOWN_COMMIT_SHA } from '../../src/model.ts';
import { OperationError } from '../../src/github.ts';
import { parsePolicy } from '../../src/policy.ts';
import { isGlobalPublicUnicastIp, StrictHttpClient } from '../../src/adapters/http.ts';
import { createWebhookHttpServer, ServerGateApp } from '../../src/server/app.ts';
import { DEFAULT_CHECK_NAME, GitHubAppClient, signGitHubAppJwt } from '../../src/server/check-run.ts';
import { startServerFromEnv } from '../../src/server/cli.ts';
import { upsertDirtyTarget } from '../../src/adapters/webhook-gate.ts';
import { FileOutboxStore, InMemoryOutboxStore, verifyWebhookSignature, type OutboxStore } from '../../src/server/webhook.ts';

const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_SHA_2 = 'cccccccccccccccccccccccccccccccccccccccc';
const MERGE_GROUP_SHA = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const BASE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OWN_APP_ID = 4242;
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
        head: { sha: headSha, repo: { id: 100 } },
        base: { ref: 'main', repo: { id: 100 } },
      },
    }),
    'utf8',
  );
}

function makeGraphqlThreadsResponse(
  threads: ReadonlyArray<{ id: string; isResolved: boolean; path: string }> = [],
  hasNextPage = false,
  endCursor: string | null = null,
  prNumber = 7,
): string {
  return JSON.stringify({
    data: {
      repository: {
        nameWithOwner: 'acme-corp/checkout-svc',
        pullRequest: {
          number: prNumber,
          reviewThreads: {
            pageInfo: { hasNextPage, endCursor },
            nodes: threads,
          },
        },
      },
    },
  });
}

describe('Server-Gate SSRF & HTTP Transport Hardening', () => {
  test('blocks private, loopback, IMDS, IPv6 zone IDs, and all IPv6 transition prefixes unconditionally while allowing global unicast', () => {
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
      'fe80::1%eth0',
      '2606:4700:4700::1111%lo0',
      '2606:4700:4700::1111%eth0',
      ' 140.82.114.4 ',
      'fc00::1',
      'ff02::1',
      '::140.82.114.4',
      '::ffff:127.0.0.1',
      '::ffff:140.82.114.4',
      '::ffff:169.254.169.254',
      '::ffff:0:127.0.0.1',
      '::ffff:0:140.82.114.4',
      '64:ff9b::10.0.0.1',
      '64:ff9b::140.82.114.4',
      '64:ff9b:1::1',
      '64:ff9b:1::140.82.114.4',
      '100::1',
      '2001::1',
      '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
      '2001:2::1',
      '2001:20::1',
      '2001:db8::1',
      '3fff::1',
      '2002:7f00:0001::1',
      '2002:8c52:7204::1',
    ]) {
      expect(isGlobalPublicUnicastIp(blocked)).toBe(false);
    }
    expect(isGlobalPublicUnicastIp('140.82.114.4')).toBe(true);
    expect(isGlobalPublicUnicastIp('2606:4700:4700::1111')).toBe(true);
  });

  test('StrictHttpClient enforces port 443 default, validates port range, strips spoofed Host headers, rejects DNS rebinding, and blocks 3xx redirects', async () => {
    const client = new StrictHttpClient({
      allowedHosts: ['api.github.com'],
      resolveHost: async () => ['140.82.114.4'],
    });
    await expect(client.request({ host: 'api.github.com', port: 0, path: '/zen' })).rejects.toThrow(InputError);
    await expect(client.request({ host: 'api.github.com', port: 70_000, path: '/zen' })).rejects.toThrow(InputError);
    await expect(client.request({ host: 'api.github.com', port: 8443, path: '/zen' })).rejects.toThrow('Disallowed outbound port 8443');

    const rebindClient = new StrictHttpClient({
      allowedHosts: ['api.github.com'],
      resolveHost: async () => ['169.254.169.254'],
    });
    await expect(rebindClient.request({ host: 'api.github.com', path: '/zen' })).rejects.toThrow('Resolved non-public IP');

    let observedHostHeader = '';
    const testServer = http.createServer((req, res) => {
      observedHostHeader = String(req.headers.host ?? '');
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const addr = testServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const loopbackClient = new StrictHttpClient({
        allowedHosts: ['gitea.example.test'],
        allowInsecureTestLoopback: true,
      });
      await expect(
        loopbackClient.request({ host: '127.0.0.1', port, path: '/redirect' }),
      ).rejects.toThrow('HTTP redirect 302 blocked');

      const okRes = await loopbackClient.request({
        host: '127.0.0.1',
        port,
        path: '/api/v1/version',
        headers: { host: 'evil.internal', HOST: 'spoofed.internal', 'X-Test': '1' },
      });
      expect(okRes.status).toBe(200);
      expect(observedHostHeader).toBe(`127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => testServer.close(() => resolve()));
    }
  });
});

describe('Server-Gate Webhook, Outbox, Two-Phase Fencing, GraphQL Threads & Policy Isolation', () => {
  test('verifies HMAC-SHA256 before deliveryId (401 on unauthenticated probes), drops self check_run loops, and fails 503 when outbox write fails', async () => {
    const raw = makePrWebhookBody();
    expect(verifyWebhookSignature(raw, signBody(raw), SECRET)).toBe(true);
    expect(verifyWebhookSignature(raw, 'sha1=deadbeef', SECRET)).toBe(false);
    expect(verifyWebhookSignature(Buffer.from(`${raw.toString('utf8')} `), signBody(raw), SECRET)).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'rl-outbox-'));
    try {
      const store = new FileOutboxStore(join(dir, 'outbox.json'));
      const client = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async () => ({ status: 200, headers: {}, body: '{}' }),
      });
      const app = new ServerGateApp({ store, client, webhookSecret: SECRET });

      // 未帶簽章且同時未帶 X-GitHub-Delivery 的未授權探測必須回傳 401 而非 400
      const unauthProbe = await app.handleHttpWebhook(raw, { 'x-github-event': 'pull_request' });
      expect(unauthProbe.status).toBe(401);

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

      // 自身 App (appId: 4242) 發出的 check_run / check_suite 事件必須直接忽略，不得寫入 Outbox 造成自我重觸發迴圈
      const memStore = new InMemoryOutboxStore();
      const loopSafeApp = new ServerGateApp({ store: memStore, client, webhookSecret: SECRET });
      const selfCheckRunBody = Buffer.from(
        JSON.stringify({
          action: 'created',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          check_run: {
            app: { id: OWN_APP_ID },
            head_sha: HEAD_SHA,
            pull_requests: [{ number: 7 }],
          },
        }),
        'utf8',
      );
      const selfCheckRes = await loopSafeApp.handleHttpWebhook(selfCheckRunBody, {
        'x-github-event': 'check_run',
        'x-github-delivery': '99999999-2222-4333-8444-555555555555',
        'x-hub-signature-256': signBody(selfCheckRunBody),
      });
      expect(selfCheckRes.status).toBe(202);
      expect(selfCheckRes.body.noop).toBe(true);
      expect(selfCheckRes.body.reason).toBe('self_check_ignored');
      expect(memStore.snapshotCount()).toBe(0);

      // 若 Outbox 寫入失敗，絕不可回傳 202 Accepted（必須回 503）
      const brokenStore: OutboxStore = {
        enqueueDirty: async () => {
          throw new Error('disk_full');
        },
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

  test('supports .github/reviewlatch.json 404 fallback, avoids self-deadlock on BLOCKED mergeable_state while failing closed on DIRTY/draft, and enforces two-phase dirtySeq fencing', async () => {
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
      appId: OWN_APP_ID,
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
          return { status: 200, headers: {}, body: JSON.stringify({ id: 702 }) };
        }
        if (method === 'POST' && path === '/graphql') {
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([{ id: 'T_1', isResolved: true, path: 'src/a.ts' }]) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/contents/reviewlatch.json')) {
          policyCalls.push(path);
          return { status: 404, headers: {}, body: '{"message":"Not Found"}' };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/contents/.github/reviewlatch.json')) {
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
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/pulls`)) {
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, state: 'open', head: { sha: HEAD_SHA } }]) };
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
              // GitHub 在本 App 掛上 in_progress 必要檢查時會回傳 blocked，不可自我死結
              mergeable_state: 'blocked',
            }),
          };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              // user: null（已刪除 GitHub 帳號）必須安全映射為 ghost 不拋例外
              { id: 10, user: null, state: 'COMMENTED', commit_id: HEAD_SHA, submitted_at: '2026-12-28T09:00:00Z', body: 'old ghost note' },
              { id: 11, user: { login: 'alice-reviewer' }, state: 'APPROVED', commit_id: HEAD_SHA, submitted_at: '2026-12-28T10:00:00Z', body: '' },
            ]),
          };
        }
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/check-runs`)) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 2,
              check_runs: [
                { name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } },
                // 自身 in_progress Check Run 必須被排除，不可阻擋自己
                { name: DEFAULT_CHECK_NAME, status: 'in_progress', conclusion: null, app: { id: OWN_APP_ID } },
              ],
            }),
          };
        }
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/status`)) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/7/comments')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/issues/7/comments')) {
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

    // 第 1 輪：評估途中 dirtySeq 推進，雙階段圍欄必須中止 PATCH 且不發送無圍欄 POST，保留給下一輪持有租約者處理
    const round1 = await app.processNextOutboxItem();
    expect(round1.conclusion).toBe('requeued');
    expect(checkRunWrites.length).toBe(1);
    expect(checkRunWrites[0]?.method).toBe('POST');
    expect(checkRunWrites[0]?.body.status).toBe('in_progress');

    // 第 2 輪：新租約發送受圍欄保護之 POST in_progress 並完成 PATCH completed/success
    const round2 = await app.processNextOutboxItem();
    expect(round2.conclusion).toBe('success');
    expect(policyCalls.some((p) => p.includes('/contents/.github/reviewlatch.json?ref=main'))).toBe(true);
    const lastWrite = checkRunWrites[checkRunWrites.length - 1]!;
    expect(lastWrite.method).toBe('PATCH');
    expect(lastWrite.body.conclusion).toBe('success');
    expect(store.snapshotCount()).toBe(0);

    // 驗證 JWT 格式正確與 HTTP /healthz 端點
    expect(signGitHubAppJwt(OWN_APP_ID, TEST_PEM).split('.').length).toBe(3);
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

  test('queries GraphQL reviewThreads with pagination, computes inlineCommentCount for Gemini, and enforces Codex top-level issue_comment quota overrides', async () => {
    let prMergeable = true;
    let prMergeState = 'blocked';
    let prDraft = false;
    let unresolvedGraphqlThread = true;
    let inlinePullComments: Array<Record<string, unknown>> = [
      { id: 91, pull_request_review_id: 301, user: { login: 'gemini-code-assist[bot]' }, path: 'src/x.ts' },
    ];
    let issueComments: Array<Record<string, unknown>> = [];
    let currentPolicy: Record<string, unknown> = {
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'gemini', logins: ['gemini-code-assist[bot]'], minimum: 1 },
      mergeMethod: 'squash',
    };

    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_tok' }) };
        }
        if (method === 'POST' && path === '/repos/acme-corp/checkout-svc/check-runs') {
          return { status: 201, headers: {}, body: JSON.stringify({ id: 901 }) };
        }
        if (method === 'PATCH' && path.startsWith('/repos/acme-corp/checkout-svc/check-runs/')) {
          return { status: 200, headers: {}, body: JSON.stringify({ id: 901 }) };
        }
        if (method === 'POST' && path === '/graphql') {
          const parsed = object(parseStrictJson(body ?? '{}'));
          const vars = isPlainObject(parsed.variables) ? parsed.variables : {};
          if (!vars.cursor) {
            return {
              status: 200,
              headers: {},
              body: makeGraphqlThreadsResponse([{ id: 'T_PAGE1', isResolved: true, path: 'src/p1.ts' }], true, 'cur-2'),
            };
          }
          return {
            status: 200,
            headers: {},
            body: makeGraphqlThreadsResponse(
              [{ id: 'T_PAGE2', isResolved: !unresolvedGraphqlThread, path: 'src/p2.ts' }],
              false,
              null,
            ),
          };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/contents/reviewlatch.json')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              encoding: 'base64',
              content: Buffer.from(JSON.stringify(currentPolicy), 'utf8').toString('base64'),
            }),
          };
        }
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/pulls`)) {
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, state: 'open', head: { sha: HEAD_SHA } }]) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/7') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: prDraft,
              user: { login: 'bob-author' },
              head: { sha: HEAD_SHA, ref: 'feat/bot', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: prMergeable,
              mergeable_state: prMergeState,
            }),
          };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              {
                id: 301,
                user: { login: 'gemini-code-assist[bot]' },
                state: 'COMMENTED',
                commit_id: HEAD_SHA,
                submitted_at: '2026-12-28T10:00:00Z',
                body: '## Code Review\n\nLooks clean overall.',
              },
            ]),
          };
        }
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/check-runs`)) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/status`)) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/7/comments')) {
          return { status: 200, headers: {}, body: JSON.stringify(inlinePullComments) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/issues/7/comments')) {
          return { status: 200, headers: {}, body: JSON.stringify(issueComments) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/issues/7/events')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls?state=open')) {
          if (path.includes('&base=')) {
            return { status: 200, headers: {}, body: '[]' };
          }
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, head: { sha: HEAD_SHA } }]) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const store = new InMemoryOutboxStore();
    const app = new ServerGateApp({ store, client, webhookSecret: SECRET });

    // 1) GraphQL 未解決討論串 + Gemini inlineCommentCount === 1 -> 必須阻擋 failure
    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request' },
      '11111111-1111-4111-8111-111111111111',
    );
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');

    // 2) 解決 GraphQL 討論串且無行內評論 (inlineCommentCount === 0) -> 通過 success
    unresolvedGraphqlThread = false;
    inlinePullComments = [];
    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request_review_thread' },
      '11111111-1111-4111-8111-222222222222',
    );
    expect((await app.processNextOutboxItem()).conclusion).toBe('success');

    // 3) DIRTY 合併衝突或 draft PR 仍必須嚴格 fail closed
    prMergeable = false;
    prMergeState = 'dirty';
    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request' },
      '11111111-1111-4111-8111-333333333333',
    );
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');

    prMergeable = true;
    prMergeState = 'blocked';
    prDraft = true;
    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request' },
      '11111111-1111-4111-8111-444444444444',
    );
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');
    prDraft = false;

    // 4) Codex 模式：收到 issue_comment webhook 後查出 PR head 並採計頂層配額耗盡留言覆寫先前乾淨摘要
    currentPolicy = {
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'codex', logins: ['chatgpt-codex-connector[bot]'], minimum: 1 },
      mergeMethod: 'squash',
    };
    const cleanCodexState = JSON.stringify({
      code_review: {
        status: 'completed',
        commit_sha: HEAD_SHA,
        has_any_findings: false,
        has_unresolved_findings: false,
      },
      security_review: null,
    });
    issueComments = [
      {
        id: 1,
        user: { login: 'chatgpt-codex-connector[bot]' },
        created_at: '2026-12-28T10:00:00Z',
        updated_at: '2026-12-28T10:00:00Z',
        body: [
          '<!-- codex-pull-request-review-summary -->',
          `<!-- codex-review-state:v1 ${cleanCodexState} -->`,
          '| Job | Status | Commit |',
          '| --- | --- | --- |',
          `| **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-28T10:00:00Z">2026-12-28T10:00:00Z</relative-time> | \`${HEAD_SHA.slice(0, 7)}\` |`,
        ].join('\n'),
      },
      {
        id: 2,
        user: { login: 'chatgpt-codex-connector[bot]' },
        created_at: '2026-12-28T10:05:00Z',
        updated_at: '2026-12-28T10:05:00Z',
        body: 'You have reached your Codex usage limits for code reviews.',
      },
    ];

    const issueCommentWebhook = Buffer.from(
      JSON.stringify({
        action: 'created',
        installation: { id: 9001 },
        repository: { full_name: 'acme-corp/checkout-svc' },
        issue: { number: 7, pull_request: { url: 'https://api.github.com/repos/acme-corp/checkout-svc/pulls/7' } },
      }),
      'utf8',
    );
    const icRes = await app.handleHttpWebhook(issueCommentWebhook, {
      'x-github-event': 'issue_comment',
      'x-github-delivery': '11111111-1111-4111-8111-555555555555',
      'x-hub-signature-256': signBody(issueCommentWebhook),
    });
    expect(icRes.status).toBe(202);
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');

    // 5) 預設分支 push 修改 reviewlatch.json -> 扇出重驗所有開放 PR
    issueComments = [issueComments[0]!];
    const pushPolicyWebhook = Buffer.from(
      JSON.stringify({
        ref: 'refs/heads/main',
        after: BASE_SHA,
        forced: false,
        installation: { id: 9001 },
        repository: { full_name: 'acme-corp/checkout-svc', default_branch: 'main' },
        commits: [{ modified: ['.github/reviewlatch.json'], added: [], removed: [] }],
      }),
      'utf8',
    );
    const pushRes = await app.handleHttpWebhook(pushPolicyWebhook, {
      'x-github-event': 'push',
      'x-github-delivery': '11111111-1111-4111-8111-666666666666',
      'x-hub-signature-256': signBody(pushPolicyWebhook),
    });
    expect(pushRes.status).toBe(202);
    expect((await app.processNextOutboxItem()).conclusion).toBe('success');
  });

  test('never drops dirty outbox item when POST check-run fails, fences expired zombie leases, handles merge_group head_ref, preserves attempts, reconciles shared-head PRs, and filters webhook redeliveries', async () => {
    let nowClock = 10_000;
    let failCheckRunPost = true;
    let currentHeadForPr7: string | null = HEAD_SHA_2;
    const patchPayloads: Array<{ path: string; body: Record<string, unknown> }> = [];
    const redeliveredIds: number[] = [];

    const policy = {
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    };

    const guidPermanent401 = 'aaaaaaaa-1111-4111-8111-111111111111';
    const guidSucceeded = 'bbbbbbbb-2222-4222-8222-222222222222';
    const guidTransient503 = 'cccccccc-3333-4333-8333-333333333333';

    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_tok' }) };
        }
        if (method === 'POST' && path === '/repos/acme-corp/checkout-svc/check-runs') {
          if (failCheckRunPost) {
            return { status: 503, headers: {}, body: '{"message":"Service Unavailable"}' };
          }
          return { status: 201, headers: {}, body: JSON.stringify({ id: 950 }) };
        }
        if (method === 'PATCH' && path.startsWith('/repos/acme-corp/checkout-svc/check-runs/')) {
          patchPayloads.push({ path, body: object(parseStrictJson(body ?? '{}')) });
          return { status: 200, headers: {}, body: JSON.stringify({ id: 950 }) };
        }
        if (method === 'POST' && path === '/graphql') {
          const gqlBody = object(parseStrictJson(body ?? '{}'));
          const gqlVars = isPlainObject(gqlBody.variables) ? gqlBody.variables : {};
          const gqlPr = typeof gqlVars.pr === 'number' ? gqlVars.pr : 7;
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, gqlPr) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/contents/reviewlatch.json')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              encoding: 'base64',
              content: Buffer.from(JSON.stringify(policy), 'utf8').toString('base64'),
            }),
          };
        }
        if (method === 'GET' && path.includes('/commits/') && path.includes('/pulls')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path === `/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}`) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              sha: MERGE_GROUP_SHA,
              parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
            }),
          };
        }
        if (method === 'GET' && (path === '/repos/acme-corp/checkout-svc/pulls/7' || path === '/repos/acme-corp/checkout-svc/pulls/8')) {
          const num = path.endsWith('/8') ? 8 : 7;
          const prSha = currentHeadForPr7 && num === 7 ? currentHeadForPr7 : HEAD_SHA;
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: num,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: prSha, ref: `feat/p${num}`, repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && (path.includes('/pulls/7/reviews') || path.includes('/pulls/8/reviews'))) {
          const approved = path.includes('/pulls/7/reviews');
          const prSha = currentHeadForPr7 ?? HEAD_SHA;
          return {
            status: 200,
            headers: {},
            body: JSON.stringify(
              approved
                ? [{ id: 1, user: { login: 'alice-reviewer' }, state: 'APPROVED', commit_id: prSha, submitted_at: '2026-12-28T10:00:00Z', body: '' }]
                : [],
            ),
          };
        }
        if (method === 'GET' && path.includes('/check-runs')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && (path.includes('/comments') || path.includes('/events'))) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls?state=open')) {
          if (path.includes('&base=')) {
            return { status: 200, headers: {}, body: '[]' };
          }
          // 兩個開放 PR (#7 與 #8) 共用同一 HEAD_SHA：reconcileOpenPulls 絕不可因合成 UUID 碰撞而漏掉 #8
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              { number: 7, head: { sha: HEAD_SHA } },
              { number: 8, head: { sha: HEAD_SHA } },
            ]),
          };
        }
        if (method === 'GET' && path.startsWith('/app/hook/deliveries')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              { id: 10, guid: guidPermanent401, status_code: 401, delivered_at: '1970-01-01T00:00:05Z', redelivery: false },
              { id: 20, guid: guidSucceeded, status_code: 503, delivered_at: '1970-01-01T00:00:06Z', redelivery: false },
              { id: 21, guid: guidSucceeded, status_code: 202, delivered_at: '1970-01-01T00:00:07Z', redelivery: true },
              { id: 30, guid: guidTransient503, status_code: 503, delivered_at: '1970-01-01T00:00:08Z', redelivery: false },
            ]),
          };
        }
        if (method === 'POST' && path.startsWith('/app/hook/deliveries/') && path.endsWith('/attempts')) {
          const idPart = Number(path.split('/')[4]);
          redeliveredIds.push(idPart);
          return { status: 202, headers: {}, body: '{}' };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const dir = mkdtempSync(join(tmpdir(), 'rl-fenced-outbox-'));
    try {
      const fileStore = new FileOutboxStore(join(dir, 'outbox.json'));
      const app = new ServerGateApp({
        store: fileStore,
        client,
        webhookSecret: SECRET,
        maxAttempts: 2,
        retryBackoffMs: 100,
        nowMs: () => nowClock,
      });

      // 1) POST /check-runs 連續失敗超過 maxAttempts (2) 次時，絕不可刪除 Outbox 項目，且中間 enqueueDirty 不可把 attempts 歸零
      await fileStore.enqueueDirty(
        { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA_2, prNumber: 7, event: 'pull_request' },
        '33333333-1111-4111-8111-111111111111',
        nowClock,
      );
      for (let i = 1; i <= 4; i++) {
        const r = await app.processNextOutboxItem();
        expect(r.conclusion).toBe('requeued');
        nowClock += 100_000;
      }
      await fileStore.enqueueDirty(
        { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA_2, prNumber: 7, event: 'pull_request' },
        '33333333-1111-4111-8111-222222222222',
        nowClock,
      );
      const inspectClaim = await fileStore.claimNext(nowClock, 1_000);
      expect(inspectClaim).not.toBeNull();
      expect(inspectClaim!.attempts).toBeGreaterThanOrEqual(4);
      expect(inspectClaim!.needsInvalidation).toBe(true);
      // 讓剛才手動觀察的租約過期，恢復 POST check-runs 後即可順利完成
      nowClock += 5_000;
      failCheckRunPost = false;
      const recovered = await app.processNextOutboxItem();
      expect(recovered.conclusion).toBe('success');
      currentHeadForPr7 = null;

      // 2) merge_group：從 head_ref 解出 PR #7 並通過；若 head_ref 無法解析出 PR 編號則回報 merge_group_unresolvable 而非 closed
      const mgResolvedBody = Buffer.from(
        JSON.stringify({
          action: 'checks_requested',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: {
            head_sha: MERGE_GROUP_SHA,
            base_sha: BASE_SHA,
            base_ref: 'refs/heads/main',
            head_ref: `refs/heads/gh-readonly-queue/main/pr-7-${BASE_SHA}`,
          },
        }),
        'utf8',
      );
      await app.handleHttpWebhook(mgResolvedBody, {
        'x-github-event': 'merge_group',
        'x-github-delivery': '44444444-1111-4111-8111-111111111111',
        'x-hub-signature-256': signBody(mgResolvedBody),
      });
      expect((await app.processNextOutboxItem()).conclusion).toBe('success');

      const unresolvableMgSha = 'dddddddddddddddddddddddddddddddddddddddd';
      const mgUnresolvableBody = Buffer.from(
        JSON.stringify({
          action: 'checks_requested',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: {
            head_sha: unresolvableMgSha,
            base_ref: 'refs/heads/main',
            head_ref: 'refs/heads/unknown-queue-format',
          },
        }),
        'utf8',
      );
      await app.handleHttpWebhook(mgUnresolvableBody, {
        'x-github-event': 'merge_group',
        'x-github-delivery': '44444444-1111-4111-8111-222222222222',
        'x-hub-signature-256': signBody(mgUnresolvableBody),
      });
      patchPayloads.length = 0;
      expect((await app.processNextOutboxItem()).conclusion).toBe('failure');
      const mgPatchOut = isPlainObject(patchPayloads[0]?.body.output) ? patchPayloads[0]!.body.output : {};
      expect(String(mgPatchOut.summary ?? '')).toContain('merge_group_unresolvable');
      expect(String(mgPatchOut.summary ?? '')).not.toContain('Blocked reasons: closed');

      // 3) reconcileOpenPulls：PR #7 (已通過審查) 與 PR #8 (未審查) 共用同一 HEAD_SHA，加上 2 筆仍處於活躍狀態之 merge_group，共 4 筆不碰撞入列
      const enqueuedCount = await app.reconcileOpenPulls(9001, 'acme-corp/checkout-svc');
      expect(enqueuedCount).toBe(4);
      expect((await app.processNextOutboxItem()).conclusion).toBe('failure');

      // 4) pollAndRedeliverFailedWebhooks：僅重送暫時性 503 (id: 30)，跳過永久性 401 (id: 10) 與已 202 成功之 GUID (id: 20/21)
      nowClock = 20_000;
      const redelivered = await app.pollAndRedeliverFailedWebhooks(60_000);
      expect(redelivered).toBe(1);
      expect(redeliveredIds).toEqual([30]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fences expired zombie leases in OutboxStore, paginates open pulls and Link-cursor deliveries, and fails closed on GraphQL errors', async () => {
    const store = new InMemoryOutboxStore();
    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request' },
      '55555555-1111-4111-8111-111111111111',
      1_000,
    );
    const claim1 = await store.claimNext(1_000, 5_000);
    expect(claim1).not.toBeNull();
    expect(await store.recordInProgress(claim1!.key, claim1!.leaseToken!, 801, claim1!.dirtySeq, 1_500)).toBe(true);

    // 租約逾時後由第 2 位 Worker 接手；舊 Worker 的圍欄驗證必須回傳 stale_lease
    const claim2 = await store.claimNext(7_000, 5_000);
    expect(claim2).not.toBeNull();
    expect(claim2!.leaseEpoch).toBe(2);
    expect(
      await store.verifyFenceBeforeComplete(claim1!.key, claim1!.leaseToken!, claim1!.dirtySeq, 801, 7_500),
    ).toBe('stale_lease');

    const paginatedClient = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path }) => {
        if (method === 'GET' && path.includes('/pulls?state=open') && path.includes('page=1')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([{ number: 1, head: { sha: HEAD_SHA } }, { number: 2, head: { sha: HEAD_SHA_2 } }]),
          };
        }
        if (method === 'GET' && path.includes('/pulls?state=open') && path.includes('page=2')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([{ number: 3, head: { sha: MERGE_GROUP_SHA } }]),
          };
        }
        if (method === 'GET' && path === '/app/hook/deliveries?per_page=100') {
          return {
            status: 200,
            headers: { link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_next>; rel="next"' },
            body: JSON.stringify([
              { id: 101, guid: '66666666-1111-4111-8111-111111111111', status_code: 503, delivered_at: '2026-12-28T10:00:00Z', redelivery: false },
            ]),
          };
        }
        if (method === 'GET' && path === '/app/hook/deliveries?per_page=100&cursor=v1_next') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              { id: 102, guid: '66666666-1111-4111-8111-222222222222', status_code: 202, delivered_at: '2026-12-28T09:59:00Z', redelivery: false },
            ]),
          };
        }
        if (method === 'POST' && path === '/graphql') {
          return { status: 200, headers: {}, body: JSON.stringify({ errors: [{ message: 'GraphQL rate limited' }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ number: 7, state: 'open', merged: false, draft: false, user: { login: 'bob' }, head: { sha: HEAD_SHA, ref: 'f', repo: { full_name: 'acme-corp/checkout-svc' } }, base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } }, mergeable: true, mergeable_state: 'clean' }) };
      },
    });

    const openPulls = await paginatedClient.listRecentOpenPulls('acme-corp/checkout-svc', 'ghs_tok', 2);
    expect(openPulls.map((p) => p.number)).toEqual([1, 2, 3]);
    const deliveries = await paginatedClient.listRecentDeliveries();
    expect(deliveries.map((d) => d.id)).toEqual([101, 102]);
    await expect(paginatedClient.postGraphql('query { viewer { login } }', {}, 'ghs_tok')).rejects.toThrow();
  });

  test('fails closed on superseded ancestor PR heads, evaluates merge_group requiredChecks on merge_group SHA, isolates deleted ghost reviewers, and scopes reconcile UUIDs by repo', async () => {
    const policy = {
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    };
    const patchPayloads: Array<{ checkRunId: string; body: Record<string, unknown> }> = [];
    let mgCheckConclusion: 'success' | 'failure' = 'failure';
    let checkRunStatusForHead: 'completed' | 'in_progress' = 'completed';

    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_tok' }) };
        }
        if (method === 'POST' && path.endsWith('/check-runs')) {
          return { status: 201, headers: {}, body: JSON.stringify({ id: 991 }) };
        }
        if (method === 'PATCH' && path.includes('/check-runs/')) {
          const checkRunId = path.split('/').pop() ?? '';
          patchPayloads.push({ checkRunId, body: object(parseStrictJson(body ?? '{}')) });
          return { status: 200, headers: {}, body: JSON.stringify({ id: 991 }) };
        }
        if (method === 'POST' && path === '/graphql') {
          const gqlBody = object(parseStrictJson(body ?? '{}'));
          const gqlVars = isPlainObject(gqlBody.variables) ? gqlBody.variables : {};
          const repoOwner = typeof gqlVars.owner === 'string' ? gqlVars.owner : 'acme-corp';
          const repoName = typeof gqlVars.name === 'string' ? gqlVars.name : 'checkout-svc';
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: {
                repository: {
                  nameWithOwner: `${repoOwner}/${repoName}`,
                  pullRequest: {
                    number: 7,
                    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  },
                },
              },
            }),
          };
        }
        if (method === 'GET' && (path === '/repos/acme-corp/checkout-svc' || path === '/repos/acme-corp/billing-svc')) {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.includes('/contents/reviewlatch.json')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              encoding: 'base64',
              content: Buffer.from(JSON.stringify(policy), 'utf8').toString('base64'),
            }),
          };
        }
        // GitHub /commits/{OLD_SHA}/pulls 回傳已推進至 HEAD_SHA_2 的開放 PR #7（歷史祖先提交）
        if (method === 'GET' && path.includes(`/commits/${HEAD_SHA}/pulls`)) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([{ number: 7, state: 'open', head: { sha: HEAD_SHA_2 } }]),
          };
        }
        if (method === 'GET' && path.includes('/commits/') && path.includes('/pulls')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path === `/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}`) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              sha: MERGE_GROUP_SHA,
              parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA_2 }],
            }),
          };
        }
        if (method === 'GET' && path.endsWith('/pulls/7')) {
          const repoFullName = path.includes('/billing-svc/') ? 'acme-corp/billing-svc' : 'acme-corp/checkout-svc';
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: HEAD_SHA_2, ref: 'feat/p7', repo: { full_name: repoFullName } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: repoFullName } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && path.includes('/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              // 第 1 位已刪除帳號要求修改（id: 201），第 2 位已刪除帳號核准（id: 202）；兩者不可摺疊為同一 ghost 而洗白 CHANGES_REQUESTED
              { id: 201, user: null, state: 'CHANGES_REQUESTED', commit_id: HEAD_SHA_2, submitted_at: '2026-12-28T09:00:00Z', body: 'blocker' },
              { id: 202, user: null, state: 'APPROVED', commit_id: HEAD_SHA_2, submitted_at: '2026-12-28T09:30:00Z', body: 'lgtm from another deleted user' },
              { id: 203, user: { login: 'alice-reviewer' }, state: 'APPROVED', commit_id: HEAD_SHA_2, submitted_at: '2026-12-28T10:00:00Z', body: '' },
            ]),
          };
        }
        if (method === 'GET' && path.includes(`/commits/${MERGE_GROUP_SHA}/check-runs`)) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: mgCheckConclusion, app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/check-runs')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              // 若 status 非 completed，即使夾帶 conclusion: 'success' 也絕不可視為 SUCCESS
              check_runs: [{ name: 'ci/test', status: checkRunStatusForHead, conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && (path.includes('/comments') || path.includes('/events'))) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.includes('/pulls?state=open')) {
          if (path.includes('&base=')) return { status: 200, headers: {}, body: '[]' };
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, head: { sha: HEAD_SHA_2 } }]) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const store = new InMemoryOutboxStore();
    const app = new ServerGateApp({
      store,
      client,
      webhookSecret: SECRET,
      nowMs: () => 50_000,
    });

    // (a) 舊祖先 commit HEAD_SHA（即使 fallbackPrs 指向已推進至 HEAD_SHA_2 的開放 PR #7）絕不可被認證為 success
    const matchedOpenPrs = await client.listOpenPullNumbersForHead('acme-corp/checkout-svc', HEAD_SHA, 'ghs_tok');
    expect(matchedOpenPrs).toEqual([]);
    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, prNumbers: [7], event: 'pull_request' },
      '77777777-1111-4111-8111-111111111111',
      50_000,
    );
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');
    const staleOut = isPlainObject(patchPayloads[0]?.body.output) ? patchPayloads[0]!.body.output : {};
    expect(String(staleOut.summary ?? '')).toContain('head_superseded');

    // (b) 當前 HEAD_SHA_2 上：兩位已刪除帳號（id 201 CHANGES_REQUESTED + id 202 APPROVED）仍必須觸發 changesRequested，且 in_progress + conclusion: 'success' 不可視為通過
    patchPayloads.length = 0;
    checkRunStatusForHead = 'in_progress';
    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA_2, prNumber: 7, prNumbers: [7], event: 'pull_request' },
      '77777777-1111-4111-8111-222222222222',
      50_000,
    );
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');
    const ghostOut = isPlainObject(patchPayloads[0]?.body.output) ? patchPayloads[0]!.body.output : {};
    expect(String(ghostOut.summary ?? '')).toContain('changesRequested');
    expect(String(ghostOut.summary ?? '')).toContain('checkFailed');

    // (c) merge_group：PR HEAD_SHA_2 的 ci/test 已完成通過，但 MERGE_GROUP_SHA 上的 ci/test 失敗時，merge_group 閘門必須檢驗 MERGE_GROUP_SHA 並阻擋
    checkRunStatusForHead = 'completed';
    mgCheckConclusion = 'failure';
    patchPayloads.length = 0;
    const mgBody = Buffer.from(
      JSON.stringify({
        action: 'checks_requested',
        installation: { id: 9001 },
        repository: { full_name: 'acme-corp/checkout-svc' },
        merge_group: {
          head_sha: MERGE_GROUP_SHA,
          base_sha: BASE_SHA,
          base_ref: 'refs/heads/main',
          head_ref: `refs/heads/gh-readonly-queue/main/pr-7-${BASE_SHA}`,
        },
      }),
      'utf8',
    );
    await app.handleHttpWebhook(mgBody, {
      'x-github-event': 'merge_group',
      'x-github-delivery': '77777777-1111-4111-8111-333333333333',
      'x-hub-signature-256': signBody(mgBody),
    });
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');
    const mgOut = isPlainObject(patchPayloads[0]?.body.output) ? patchPayloads[0]!.body.output : {};
    expect(String(mgOut.summary ?? '')).toContain('checkFailed');

    // (d) 跨儲存庫同時間、同 PR 編號、同 HEAD_SHA 的 reconcileOpenPulls 合成 UUID 必須包含 repo；checkout-svc 含 1 筆活躍 merge_group 故共 2 筆
    expect(await app.reconcileOpenPulls(9001, 'acme-corp/checkout-svc')).toBe(2);
    expect(await app.reconcileOpenPulls(9001, 'acme-corp/billing-svc')).toBe(1);

    // (e) upsertDirtyTarget 收到新進 Webhook 時必須保留累積的 snapshotFailures，防止故障期間計數被洗回 0
    const initialDirty = upsertDirtyTarget(null, {
      deliveryId: '88888888-1111-4111-8111-111111111111',
      nowMs: 1_000,
      target: {
        targetKind: 'pull_request_head',
        installationId: 9001,
        repository: 'acme-corp/checkout-svc',
        headSha: HEAD_SHA_2,
        prNumbers: [7],
        supersededHeadSha: null,
        baseBranch: 'main',
        actorLogin: 'bob-author',
        isFork: false,
      },
    });
    const withSnapFailures = { ...initialDirty.state, snapshotFailures: 2 };
    const reDirtied = upsertDirtyTarget(withSnapFailures, {
      deliveryId: '88888888-1111-4111-8111-222222222222',
      nowMs: 2_000,
      target: {
        targetKind: 'pull_request_head',
        installationId: 9001,
        repository: 'acme-corp/checkout-svc',
        headSha: HEAD_SHA_2,
        prNumbers: [7],
        supersededHeadSha: null,
        baseBranch: 'main',
        actorLogin: 'bob-author',
        isFork: false,
      },
    });
    expect(reDirtied.state.snapshotFailures).toBe(2);
  });

  test('fails closed in ServerGateApp on Gemini COMMENTED reviews with Critical/Not ready for merge, mismatched Reviewed commit, or timeout', async () => {
    const geminiPolicy = {
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'gemini', logins: ['gemini-code-assist[bot]'], minimum: 1 },
      mergeMethod: 'squash',
    };
    let currentReviewBody = '## Code Review\n\nLooks clean.\n\n### Summary of Findings\nNone.';

    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_tok' }) };
        }
        if (method === 'POST' && path.endsWith('/check-runs')) {
          return { status: 201, headers: {}, body: JSON.stringify({ id: 1201 }) };
        }
        if (method === 'PATCH' && path.includes('/check-runs/')) {
          return { status: 200, headers: {}, body: JSON.stringify({ id: 1201 }) };
        }
        if (method === 'POST' && path === '/graphql') {
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, 7) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.includes('/contents/reviewlatch.json')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              encoding: 'base64',
              content: Buffer.from(JSON.stringify(geminiPolicy), 'utf8').toString('base64'),
            }),
          };
        }
        if (method === 'GET' && path.includes(`/commits/${HEAD_SHA}/pulls`)) {
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, state: 'open', head: { sha: HEAD_SHA } }]) };
        }
        if (method === 'GET' && path.endsWith('/pulls/7')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: HEAD_SHA, ref: 'feat/gem', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && path.includes('/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              {
                id: 301,
                user: { login: 'gemini-code-assist[bot]' },
                state: 'COMMENTED',
                commit_id: HEAD_SHA,
                submitted_at: '2026-12-28T10:00:00Z',
                body: currentReviewBody,
              },
            ]),
          };
        }
        if (method === 'GET' && path.includes('/check-runs')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && (path.includes('/comments') || path.includes('/events') || path.includes('/pulls?state=open'))) {
          return { status: 200, headers: {}, body: '[]' };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const store = new InMemoryOutboxStore();
    const app = new ServerGateApp({ store, client, webhookSecret: SECRET });

    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request_review' },
      '91111111-1111-4111-8111-111111111111',
    );
    expect((await app.processNextOutboxItem()).conclusion).toBe('success');

    const blockedBodies = [
      '## Code Review\n\n🔴 Critical: Unvalidated redirect.\nNot ready for merge.',
      `## Code Review\n\n**Reviewed commit:** \`${BASE_SHA}\`\n\n### Summary of Findings\nNone.`,
      '## Code Review\n\nCode review timed out while evaluating this pull request.',
    ];
    for (let idx = 0; idx < blockedBodies.length; idx++) {
      currentReviewBody = blockedBodies[idx]!;
      await store.enqueueDirty(
        { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request_review' },
        `91111111-1111-4111-8111-22222222222${idx}`,
      );
      expect((await app.processNextOutboxItem()).conclusion).toBe('failure');
    }
  });

  test('mints fresh Check Run ID on expired-lease reclaim, extends lease 30s on fence pass, and enqueues late_write_repair if stalled PATCH finishes after deletion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-fence-window-'));
    try {
      for (const store of [new InMemoryOutboxStore(), new FileOutboxStore(join(dir, 'outbox.json'))]) {
        await store.enqueueDirty(
          { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request' },
          '92222222-1111-4111-8111-111111111111',
          1_000,
        );
        const c1 = await store.claimNext(1_000, 5_000);
        expect(c1).not.toBeNull();
        expect(await store.recordInProgress(c1!.key, c1!.leaseToken!, 1001, c1!.dirtySeq, 1_500)).toBe(true);

        // 通過 verifyFenceBeforeComplete 時（距離原 6_000ms 到期僅剩 1ms）必須原子展延至少 30 秒（至 35_999ms）
        expect(
          await store.verifyFenceBeforeComplete(c1!.key, c1!.leaseToken!, c1!.dirtySeq, 1001, 5_999),
        ).toBe('ok');
        expect(await store.claimNext(10_000, 5_000)).toBeNull();

        // 超過 30 秒完成視窗（t = 36_500）後由新 Worker 接手：必須強制重設 needsInvalidation = true 與 checkRunId = null
        const c2 = await store.claimNext(36_500, 5_000);
        expect(c2).not.toBeNull();
        expect(c2!.needsInvalidation).toBe(true);
        expect(c2!.checkRunId).toBeNull();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 端到端模擬：Worker A 通過圍欄後 PATCH #2001 (success) 網路卡頓 > 30 秒；期間阻擋審查抵達，Worker B 建立 #2002 並 PATCH failure 後刪除 Outbox；
    // 當 Worker A 遲到的 PATCH #2001 終於返回時，ackComplete 為 false 且 getDirtySeq 為 null，必須自動補入 late_write_repair 以建立 #2003 (failure) 覆蓋。
    let nowClock = 1_000;
    let nextCheckId = 2000;
    let prApproved = true;
    let workerBExecutedDuringStall = false;
    const createdCheckIds: number[] = [];
    const patchedConclusions: Array<{ id: number; conclusion: unknown }> = [];
    const store = new InMemoryOutboxStore();

    const policy = {
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    };

    let appRef: ServerGateApp | null = null;
    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_tok' }) };
        }
        if (method === 'POST' && path.endsWith('/check-runs')) {
          nextCheckId += 1;
          createdCheckIds.push(nextCheckId);
          return { status: 201, headers: {}, body: JSON.stringify({ id: nextCheckId }) };
        }
        if (method === 'PATCH' && path.includes('/check-runs/')) {
          const id = Number(path.split('/').pop());
          const parsed = object(parseStrictJson(body ?? '{}'));
          if (id === 2001 && !workerBExecutedDuringStall && appRef !== null) {
            workerBExecutedDuringStall = true;
            // 模擬 PATCH #2001 在網路中滯留超過 30 秒圍欄視窗，期間新阻擋審查抵達並由 Worker B 完成且清空 Outbox
            nowClock += 95_000;
            prApproved = false;
            await store.enqueueDirty(
              { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request_review' },
              '92222222-1111-4111-8111-333333333333',
              nowClock,
            );
            const workerBRes = await appRef.processNextOutboxItem();
            expect(workerBRes.conclusion).toBe('failure');
            expect(workerBRes.checkRunId).toBe(2002);
            expect(store.snapshotCount()).toBe(0);
          }
          patchedConclusions.push({ id, conclusion: parsed.conclusion });
          return { status: 200, headers: {}, body: JSON.stringify({ id }) };
        }
        if (method === 'POST' && path === '/graphql') {
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, 7) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.includes('/contents/reviewlatch.json')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              encoding: 'base64',
              content: Buffer.from(JSON.stringify(policy), 'utf8').toString('base64'),
            }),
          };
        }
        if (method === 'GET' && path.includes(`/commits/${HEAD_SHA}/pulls`)) {
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, state: 'open', head: { sha: HEAD_SHA } }]) };
        }
        if (method === 'GET' && path.endsWith('/pulls/7')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: HEAD_SHA, ref: 'feat/race', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && path.includes('/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              {
                id: 1,
                user: { login: 'alice-reviewer' },
                state: prApproved ? 'APPROVED' : 'CHANGES_REQUESTED',
                commit_id: HEAD_SHA,
                submitted_at: '2026-12-28T10:00:00Z',
                body: prApproved ? '' : 'blocker',
              },
            ]),
          };
        }
        if (method === 'GET' && path.includes('/check-runs')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && (path.includes('/comments') || path.includes('/events') || path.includes('/pulls?state=open'))) {
          return { status: 200, headers: {}, body: '[]' };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const app = new ServerGateApp({
      store,
      client,
      webhookSecret: SECRET,
      nowMs: () => nowClock,
    });
    appRef = app;

    await store.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request' },
      '92222222-1111-4111-8111-222222222222',
      nowClock,
    );
    const workerARes = await app.processNextOutboxItem();
    expect(workerARes.conclusion).toBe('requeued');
    // Worker A 發現 Outbox 已空時自動補入修復項目
    expect(store.snapshotCount()).toBe(1);

    const repairRes = await app.processNextOutboxItem();
    expect(repairRes.conclusion).toBe('failure');
    expect(repairRes.checkRunId).toBe(2003);
    expect(createdCheckIds).toEqual([2001, 2002, 2003]);
    expect(patchedConclusions[patchedConclusions.length - 1]).toEqual({ id: 2003, conclusion: 'failure' });
  });

  test('persists active merge_group mappings across ackComplete, evaluates late CI on merge_group SHA, cross-invalidates on PR/comment/policy changes, fails closed on head_superseded, and prunes on destroyed', async () => {
    let nowClock = 10_000;
    let mgCiStatus: 'in_progress' | 'completed' = 'in_progress';
    let prHeadSha = HEAD_SHA;
    let prReviewState: 'APPROVED' | 'CHANGES_REQUESTED' = 'APPROVED';
    let minApprovals = 1;
    const checkPatches: Array<{ headSha: string; conclusion: unknown; summary: string }> = [];
    const checkIdToSha = new Map<number, string>();
    let seqCheckId = 3000;

    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_tok' }) };
        }
        if (method === 'POST' && path.endsWith('/check-runs')) {
          seqCheckId += 1;
          const parsed = object(parseStrictJson(body ?? '{}'));
          checkIdToSha.set(seqCheckId, String(parsed.head_sha ?? ''));
          return { status: 201, headers: {}, body: JSON.stringify({ id: seqCheckId }) };
        }
        if (method === 'PATCH' && path.includes('/check-runs/')) {
          const id = Number(path.split('/').pop());
          const parsed = object(parseStrictJson(body ?? '{}'));
          const out = isPlainObject(parsed.output) ? parsed.output : {};
          checkPatches.push({
            headSha: checkIdToSha.get(id) ?? '',
            conclusion: parsed.conclusion,
            summary: String(out.summary ?? ''),
          });
          return { status: 200, headers: {}, body: JSON.stringify({ id }) };
        }
        if (method === 'POST' && path === '/graphql') {
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, 7) };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.includes('/contents/reviewlatch.json')) {
          const dynPolicy = {
            schemaVersion: 1,
            baseBranches: ['main'],
            releaseBranches: [],
            requiredChecks: [{ name: 'ci/test', appId: 15368 }],
            review: { kind: 'approval', logins: ['alice-reviewer', 'carol-reviewer'], minimum: minApprovals },
            mergeMethod: 'squash',
          };
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              encoding: 'base64',
              content: Buffer.from(JSON.stringify(dynPolicy), 'utf8').toString('base64'),
            }),
          };
        }
        if (method === 'GET' && path.includes('/commits/') && path.includes('/pulls')) {
          if (path.includes(`/commits/${prHeadSha}/pulls`)) {
            return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, state: 'open', head: { sha: prHeadSha } }]) };
          }
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.endsWith('/pulls/7')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: prHeadSha, ref: 'feat/mg', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && path.includes('/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              {
                id: 1,
                user: { login: 'alice-reviewer' },
                state: prReviewState,
                commit_id: prHeadSha,
                submitted_at: '2026-12-28T10:00:00Z',
                body: '',
              },
            ]),
          };
        }
        if (method === 'GET' && path === `/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}`) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              sha: MERGE_GROUP_SHA,
              parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
            }),
          };
        }
        if (method === 'GET' && path.includes(`/commits/${MERGE_GROUP_SHA}/check-runs`)) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [
                {
                  name: 'ci/test',
                  status: mgCiStatus,
                  conclusion: mgCiStatus === 'completed' ? 'success' : null,
                  app: { id: 15368 },
                },
              ],
            }),
          };
        }
        if (method === 'GET' && path.includes('/check-runs')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && path.includes('/pulls?state=open')) {
          if (path.includes('&base=')) return { status: 200, headers: {}, body: '[]' };
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, head: { sha: prHeadSha } }]) };
        }
        if (method === 'GET' && (path.includes('/comments') || path.includes('/events'))) {
          return { status: 200, headers: {}, body: '[]' };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const dir = mkdtempSync(join(tmpdir(), 'rl-mg-persist-'));
    try {
      const store = new FileOutboxStore(join(dir, 'outbox.json'));
      const app = new ServerGateApp({ store, client, webhookSecret: SECRET, nowMs: () => nowClock });

      const drainAll = async () => {
        while ((await app.processNextOutboxItem()).processed) {
          // 排空佇列中所有待處理項目
        }
      };

      // 1) merge_group checks_requested 抵達時 CI 仍在執行且非檢查閘門已通過 -> 保留 in_progress（deferred）避免誤踢出 Merge Queue，並持久化保留 mergeGroups 映射與 pendingCheckRunId
      const mgReqBody = Buffer.from(
        JSON.stringify({
          action: 'checks_requested',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: {
            head_sha: MERGE_GROUP_SHA,
            base_ref: 'refs/heads/main',
            head_ref: `refs/heads/gh-readonly-queue/main/pr-7-${BASE_SHA.slice(0, 12)}`,
          },
        }),
        'utf8',
      );
      await app.handleHttpWebhook(mgReqBody, {
        'x-github-event': 'merge_group',
        'x-github-delivery': '93333333-1111-4111-8111-111111111111',
        'x-hub-signature-256': signBody(mgReqBody),
      });
      const deferredRes = await app.processNextOutboxItem();
      expect(deferredRes.conclusion).toBe('deferred');
      expect(checkPatches.length).toBe(0);
      expect(await store.getActiveMergeGroup('acme-corp/checkout-svc', MERGE_GROUP_SHA, nowClock)).toMatchObject({
        headSha: MERGE_GROUP_SHA,
        prNumbers: [7],
        expectedBaseSha: null,
        expectedBaseShaPrefix: BASE_SHA.slice(0, 12),
        pinnedPrShas: { 7: HEAD_SHA },
        pendingCheckRunId: deferredRes.checkRunId,
      });

      // 2) ackComplete 之後，MERGE_GROUP_SHA 上的外部 CI check_run 完成（pull_requests 為空陣列）：必須透過持久化映射還原為 merge_group 並通過
      mgCiStatus = 'completed';
      checkPatches.length = 0;
      const mgCheckBody = Buffer.from(
        JSON.stringify({
          action: 'completed',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          check_run: {
            app: { id: 15368 },
            head_sha: MERGE_GROUP_SHA,
            pull_requests: [],
          },
        }),
        'utf8',
      );
      await app.handleHttpWebhook(mgCheckBody, {
        'x-github-event': 'check_run',
        'x-github-delivery': '93333333-1111-4111-8111-222222222222',
        'x-hub-signature-256': signBody(mgCheckBody),
      });
      expect((await app.processNextOutboxItem()).conclusion).toBe('success');
      expect(checkPatches[0]?.headSha).toBe(MERGE_GROUP_SHA);
      expect(checkPatches[0]?.conclusion).toBe('success');

      // 3) PR #7 收到 CHANGES_REQUESTED 審查：必須同步跨目標失效 MERGE_GROUP_SHA 使其轉為 failure
      prReviewState = 'CHANGES_REQUESTED';
      checkPatches.length = 0;
      const reviewWebhookBody = Buffer.from(
        JSON.stringify({
          action: 'submitted',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          pull_request: {
            number: 7,
            head: { sha: HEAD_SHA, repo: { id: 100 } },
            base: { ref: 'main', repo: { id: 100 } },
          },
        }),
        'utf8',
      );
      await app.handleHttpWebhook(reviewWebhookBody, {
        'x-github-event': 'pull_request_review',
        'x-github-delivery': '93333333-1111-4111-8111-333333333333',
        'x-hub-signature-256': signBody(reviewWebhookBody),
      });
      await drainAll();
      expect(checkPatches.some((p) => p.headSha === MERGE_GROUP_SHA && p.conclusion === 'failure')).toBe(true);

      // 4) PR #7 恢復核准並透過 issue_comment (processPrLookupItem) 觸發跨目標重評 -> MERGE_GROUP_SHA 重新轉為 success
      prReviewState = 'APPROVED';
      checkPatches.length = 0;
      const issueCommentBody = Buffer.from(
        JSON.stringify({
          action: 'created',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          issue: { number: 7, pull_request: { url: 'https://api.github.com/repos/acme-corp/checkout-svc/pulls/7' } },
        }),
        'utf8',
      );
      await app.handleHttpWebhook(issueCommentBody, {
        'x-github-event': 'issue_comment',
        'x-github-delivery': '93333333-1111-4111-8111-444444444444',
        'x-hub-signature-256': signBody(issueCommentBody),
      });
      await drainAll();
      expect(checkPatches.some((p) => p.headSha === MERGE_GROUP_SHA && p.conclusion === 'success')).toBe(true);

      // 5) 預設分支 reviewlatch.json 政策推升 minimum = 2 (processRepoFanoutItem)：必須扇出使 MERGE_GROUP_SHA 轉為 failure
      minApprovals = 2;
      checkPatches.length = 0;
      const policyPushBody = Buffer.from(
        JSON.stringify({
          ref: 'refs/heads/main',
          after: BASE_SHA,
          forced: false,
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc', default_branch: 'main' },
          commits: [{ added: [], modified: ['reviewlatch.json'], removed: [] }],
        }),
        'utf8',
      );
      await app.handleHttpWebhook(policyPushBody, {
        'x-github-event': 'push',
        'x-github-delivery': '93333333-1111-4111-8111-555555555555',
        'x-hub-signature-256': signBody(policyPushBody),
      });
      await drainAll();
      expect(checkPatches.some((p) => p.headSha === MERGE_GROUP_SHA && p.conclusion === 'failure')).toBe(true);

      // 6) PR #7 推進至新提交 HEAD_SHA_2（即使已有核准）：舊 MERGE_GROUP_SHA 因 parents/pinnedPrShas 不符必須以 head_superseded fail closed
      minApprovals = 1;
      prHeadSha = HEAD_SHA_2;
      checkPatches.length = 0;
      const syncBody = makePrWebhookBody(HEAD_SHA_2, 7);
      await app.handleHttpWebhook(syncBody, {
        'x-github-event': 'pull_request',
        'x-github-delivery': '93333333-1111-4111-8111-666666666666',
        'x-hub-signature-256': signBody(syncBody),
      });
      await drainAll();
      const mgSuperseded = checkPatches.find((p) => p.headSha === MERGE_GROUP_SHA);
      expect(mgSuperseded?.conclusion).toBe('failure');
      expect(mgSuperseded?.summary).toContain('head_superseded');

      // 7) merge_group action === 'destroyed' 抵達：清除持久化映射與任何尚未處理的佇列項目
      const destroyBody = Buffer.from(
        JSON.stringify({
          action: 'destroyed',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: { head_sha: MERGE_GROUP_SHA, base_ref: 'refs/heads/main' },
        }),
        'utf8',
      );
      const destroyRes = await app.handleHttpWebhook(destroyBody, {
        'x-github-event': 'merge_group',
        'x-github-delivery': '93333333-1111-4111-8111-777777777777',
        'x-hub-signature-256': signBody(destroyBody),
      });
      expect(destroyRes.status).toBe(202);
      expect(await store.getActiveMergeGroup('acme-corp/checkout-svc', MERGE_GROUP_SHA, nowClock)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enumerates installation repositories with pagination and schedules recovery & reconciliation intervals in startServerFromEnv', async () => {
    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'GET' && path === '/app/installations?per_page=100&page=1') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              { id: 9001, suspended_at: null },
              { id: 9002, suspended_at: '2026-12-01T00:00:00Z' },
              { id: 9003, suspended_at: null },
            ]),
          };
        }
        if (method === 'POST' && (path === '/app/installations/9001/access_tokens' || path === '/app/installations/9003/access_tokens')) {
          const parsed = object(parseStrictJson(body ?? '{}'));
          expect(parsed.permissions).toEqual({ metadata: 'read' });
          return { status: 201, headers: {}, body: JSON.stringify({ token: `tok_${path.split('/')[3]}` }) };
        }
        if (method === 'GET' && path === '/installation/repositories?per_page=100&page=1') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              repositories: [{ full_name: 'acme-corp/checkout-svc' }],
            }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const repos = await client.listInstallationRepositories();
    expect(repos).toEqual([
      { installationId: 9001, repository: 'acme-corp/checkout-svc' },
      { installationId: 9003, repository: 'acme-corp/checkout-svc' },
    ]);

    const scheduled: Array<{ intervalMs: number; callback: () => void; cancelled: boolean }> = [];
    let workerTicks = 0;
    let recoveryTicks = 0;
    const reconciledTargets: Array<{ installationId: number; repository: string }> = [];
    let serverClosed = false;
    let listenedPort = 0;

    const handle = startServerFromEnv({
      env: {
        PORT: '9898',
        REVIEWLATCH_RECOVERY_INTERVAL_MS: '45000',
        REVIEWLATCH_RECONCILE_INTERVAL_MS: '180000',
      },
      client,
      app: {
        handleHttpWebhook: async () => ({ status: 202, body: { ok: true } }),
        processNextOutboxItem: async () => {
          workerTicks += 1;
          return { processed: false };
        },
        pollAndRedeliverFailedWebhooks: async () => {
          recoveryTicks += 1;
          return 0;
        },
        reconcileOpenPulls: async (installationId, repository) => {
          reconciledTargets.push({ installationId, repository });
          return 1;
        },
      },
      server: {
        listen: (port, _host, onListen) => {
          listenedPort = port;
          onListen?.();
        },
        close: () => {
          serverClosed = true;
        },
      },
      log: () => {},
      scheduleInterval: (callback, intervalMs) => {
        const entry = { intervalMs, callback, cancelled: false };
        scheduled.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    });

    expect(listenedPort).toBe(9898);
    expect(scheduled.map((s) => s.intervalMs)).toEqual([1_000, 45_000, 180_000]);

    scheduled[0]!.callback();
    scheduled[1]!.callback();
    scheduled[2]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(workerTicks).toBe(1);
    expect(recoveryTicks).toBe(1);
    expect(reconciledTargets).toEqual([
      { installationId: 9001, repository: 'acme-corp/checkout-svc' },
      { installationId: 9003, repository: 'acme-corp/checkout-svc' },
    ]);

    handle.close();
    expect(scheduled.every((s) => s.cancelled)).toBe(true);
    expect(serverClosed).toBe(true);
  });

  test('atomically cross-invalidates active merge_groups on PR webhook (surviving transient 503 retries without resurrecting destroyed merge_groups or overflowing 24h deliveries) and prevents open-PR shadowing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-atomic-mg-'));
    try {
      const innerStore = new FileOutboxStore(join(dir, 'outbox.json'));
      let failNextEnqueue = false;
      let enqueueCalls = 0;

      // 封裝 FileOutboxStore：禁止 handleWebhookRequest 透過非原子 listActiveMergeGroups 二段式查詢，並模擬暫時性 I/O 失敗。
      const store: OutboxStore = {
        enqueueDirty: async (target, deliveryId, nowMs, options) => {
          enqueueCalls += 1;
          if (failNextEnqueue) {
            failNextEnqueue = false;
            throw new Error('simulated_transient_fsync_failure');
          }
          return await innerStore.enqueueDirty(target, deliveryId, nowMs, options);
        },
        claimNext: (nowMs, leaseTtlMs) => innerStore.claimNext(nowMs, leaseTtlMs),
        getDirtySeq: (key) => innerStore.getDirtySeq(key),
        ackComplete: (key, token, seq) => innerStore.ackComplete(key, token, seq),
        releaseWithRetry: (key, token, backoff, nowMs) => innerStore.releaseWithRetry(key, token, backoff, nowMs),
        recordInProgress: (key, token, id, seq, nowMs) => innerStore.recordInProgress(key, token, id, seq, nowMs),
        verifyFenceBeforeComplete: (key, token, seq, id, nowMs) =>
          innerStore.verifyFenceBeforeComplete(key, token, seq, id, nowMs),
        releaseForInvalidationRetry: (key, token, backoff, nowMs) =>
          innerStore.releaseForInvalidationRetry(key, token, backoff, nowMs),
        getKnownDeliveryIds: (nowMs) => innerStore.getKnownDeliveryIds(nowMs),
        registerMergeGroup: (rec, nowMs) => innerStore.registerMergeGroup(rec, nowMs),
        pinMergeGroupPrSha: (repo, headSha, prNum, prHeadSha, nowMs) =>
          innerStore.pinMergeGroupPrSha(repo, headSha, prNum, prHeadSha, nowMs),
        destroyMergeGroup: (repo, headSha, deliveryId, nowMs) =>
          innerStore.destroyMergeGroup(repo, headSha, deliveryId, nowMs),
        getActiveMergeGroup: (repo, headSha, nowMs) => innerStore.getActiveMergeGroup(repo, headSha, nowMs),
        listActiveMergeGroups: async () => {
          throw new Error('non_atomic_listActiveMergeGroups_must_not_be_called');
        },
      };

      let pr7ReviewState = 'APPROVED';
      let openShadowPrOnMergeGroupSha = false;
      const checkRunHeads = new Map<number, string>();
      const checkPatches: Array<{ headSha: string; conclusion: string; summary: string }> = [];
      let nextCheckId = 9000;

      const policyB64 = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          baseBranches: ['main'],
          releaseBranches: [],
          requiredChecks: [{ name: 'ci/test', appId: 15368 }],
          review: { kind: 'approval', logins: ['alice'], minimum: 1 },
          mergeMethod: 'squash',
        }),
        'utf8',
      ).toString('base64');

      const client = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path, body }) => {
          if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
            return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_atomic_mg' }) };
          }
          if (method === 'POST' && path === '/repos/acme-corp/checkout-svc/check-runs') {
            const parsed = object(parseStrictJson(body ?? '{}'));
            nextCheckId += 1;
            checkRunHeads.set(nextCheckId, String(parsed.head_sha));
            return { status: 201, headers: {}, body: JSON.stringify({ id: nextCheckId }) };
          }
          if (method === 'PATCH' && path.startsWith('/repos/acme-corp/checkout-svc/check-runs/')) {
            const id = Number(path.split('/').pop());
            const parsed = object(parseStrictJson(body ?? '{}'));
            const out = isPlainObject(parsed.output) ? parsed.output : {};
            checkPatches.push({
              headSha: checkRunHeads.get(id) ?? '',
              conclusion: String(parsed.conclusion),
              summary: String(out.summary ?? ''),
            });
            return { status: 200, headers: {}, body: '{}' };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
            return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/contents/reviewlatch.json?ref=main') {
            return { status: 200, headers: {}, body: JSON.stringify({ encoding: 'base64', content: policyB64 }) };
          }
          if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}/pulls`)) {
            // 當 openShadowPrOnMergeGroupSha 為 true 時，回傳指向同一合成 SHA 的已核准 PR #999，測試不得遮蔽 fallbackPrs 中的未核准 PR #7。
            return {
              status: 200,
              headers: {},
              body: JSON.stringify(
                openShadowPrOnMergeGroupSha
                  ? [{ number: 999, state: 'open', head: { sha: MERGE_GROUP_SHA } }]
                  : [],
              ),
            };
          }
          if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${HEAD_SHA}/pulls`)) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([{ number: 7, state: 'open', head: { sha: HEAD_SHA } }]),
            };
          }
          if (method === 'GET' && path === `/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}`) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                sha: MERGE_GROUP_SHA,
                parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
              }),
            };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/7') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                number: 7,
                state: 'open',
                merged: false,
                draft: false,
                mergeable: true,
                mergeable_state: 'clean',
                user: { login: 'bob-author' },
                head: { sha: HEAD_SHA, ref: 'feat/p1-atomic', repo: { full_name: 'acme-corp/checkout-svc' } },
                base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              }),
            };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/999') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                number: 999,
                state: 'open',
                merged: false,
                draft: false,
                mergeable: true,
                mergeable_state: 'clean',
                user: { login: 'mallory-author' },
                head: { sha: MERGE_GROUP_SHA, ref: 'feat/shadow-mg', repo: { full_name: 'acme-corp/checkout-svc' } },
                base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              }),
            };
          }
          if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/7/reviews')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([
                {
                  id: 701,
                  user: { login: 'alice' },
                  state: pr7ReviewState,
                  commit_id: HEAD_SHA,
                  body: pr7ReviewState === 'APPROVED' ? 'LGTM' : 'Hold merge queue',
                  submitted_at: '2026-12-28T11:00:00Z',
                },
              ]),
            };
          }
          if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/999/reviews')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([
                {
                  id: 9991,
                  user: { login: 'alice' },
                  state: 'APPROVED',
                  commit_id: MERGE_GROUP_SHA,
                  body: 'Approved decoy PR',
                  submitted_at: '2026-12-28T11:00:00Z',
                },
              ]),
            };
          }
          if (method === 'GET' && path.includes('/check-runs?')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                total_count: 1,
                check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
              }),
            };
          }
          if (method === 'GET' && path.includes('/status?')) {
            return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
          }
          if (method === 'POST' && path === '/graphql') {
            const parsed = object(parseStrictJson(body ?? '{}'));
            const vars = isPlainObject(parsed.variables) ? parsed.variables : {};
            const prNum = typeof vars.pr === 'number' ? vars.pr : 7;
            return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, prNum) };
          }
          return { status: 200, headers: {}, body: '[]' };
        },
      });

      let nowClock = 1_700_200_000_000;
      const app = new ServerGateApp({
        store,
        client,
        webhookSecret: SECRET,
        nowMs: () => nowClock,
      });

      const drainAll = async () => {
        for (let i = 0; i < 8; i++) {
          const r = await app.processNextOutboxItem();
          if (!r.processed) break;
        }
      };

      // 1) 建立活躍 merge_group（綁定 PR #7）並完成初次綠燈裁決
      const mgBody = Buffer.from(
        JSON.stringify({
          action: 'checks_requested',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: {
            head_sha: MERGE_GROUP_SHA,
            base_sha: BASE_SHA,
            head_ref: `refs/heads/gh-readonly-queue/main/pr-7-${BASE_SHA}`,
            base_ref: 'refs/heads/main',
          },
        }),
        'utf8',
      );
      const mgRes = await app.handleHttpWebhook(mgBody, {
        'x-github-event': 'merge_group',
        'x-github-delivery': 'a1111111-1111-4111-8111-111111111111',
        'x-hub-signature-256': signBody(mgBody),
      });
      expect(mgRes.status).toBe(202);
      await drainAll();
      expect(checkPatches.find((p) => p.headSha === MERGE_GROUP_SHA)?.conclusion).toBe('success');

      // 2) PR #7 收到 CHANGES_REQUESTED 且另有一張指向 MERGE_GROUP_SHA 的已核准開放 PR #999：
      //    第一次投遞遭遇暫時性 Outbox 失敗回 503；以「完全相同 deliveryId」重送時必須原子入列 PR #7 + MERGE_GROUP_SHA，且不被 PR #999 遮蔽。
      pr7ReviewState = 'CHANGES_REQUESTED';
      openShadowPrOnMergeGroupSha = true;
      checkPatches.length = 0;
      enqueueCalls = 0;
      failNextEnqueue = true;

      const reviewBody = Buffer.from(
        JSON.stringify({
          action: 'submitted',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          pull_request: {
            number: 7,
            head: { sha: HEAD_SHA, repo: { id: 100 } },
            base: { ref: 'main', repo: { id: 100 } },
          },
          review: { id: 702, state: 'changes_requested', user: { login: 'alice' } },
        }),
        'utf8',
      );
      const sameDeliveryHeaders = {
        'x-github-event': 'pull_request_review',
        'x-github-delivery': 'a1111111-1111-4111-8111-222222222222',
        'x-hub-signature-256': signBody(reviewBody),
      };

      const transient503 = await app.handleHttpWebhook(reviewBody, sameDeliveryHeaders);
      expect(transient503.status).toBe(503);

      const retried202 = await app.handleHttpWebhook(reviewBody, sameDeliveryHeaders);
      expect(retried202.status).toBe(202);
      expect(retried202.body.deduplicated).toBe(false);
      // 一次失敗 + 一次重試共只呼叫 2 次單一原子 enqueueDirty（無額外非原子二次 enqueueDirty）
      expect(enqueueCalls).toBe(2);

      await drainAll();
      expect(checkPatches.find((p) => p.headSha === HEAD_SHA)?.conclusion).toBe('failure');
      expect(checkPatches.find((p) => p.headSha === MERGE_GROUP_SHA)?.conclusion).toBe('failure');

      // 3) 銷毀 merge_group 後，後續對 PR #7 的新審查事件或 onlyIfActiveMergeGroup 絕不得復活已銷毀的 merge_group
      const destroyBody = Buffer.from(
        JSON.stringify({
          action: 'destroyed',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: { head_sha: MERGE_GROUP_SHA, base_ref: 'refs/heads/main' },
        }),
        'utf8',
      );
      const destroyRes = await app.handleHttpWebhook(destroyBody, {
        'x-github-event': 'merge_group',
        'x-github-delivery': 'a1111111-1111-4111-8111-333333333333',
        'x-hub-signature-256': signBody(destroyBody),
      });
      expect(destroyRes.status).toBe(202);
      expect(await innerStore.getActiveMergeGroup('acme-corp/checkout-svc', MERGE_GROUP_SHA, nowClock)).toBeNull();

      checkPatches.length = 0;
      const postDestroyRes = await app.handleHttpWebhook(reviewBody, {
        'x-github-event': 'pull_request_review',
        'x-github-delivery': 'a1111111-1111-4111-8111-444444444444',
        'x-hub-signature-256': signBody(reviewBody),
      });
      expect(postDestroyRes.status).toBe(202);
      await innerStore.enqueueDirty(
        {
          taskKind: 'evaluate_head',
          targetKind: 'merge_group',
          installationId: 9001,
          repository: 'acme-corp/checkout-svc',
          headSha: MERGE_GROUP_SHA,
          prNumber: 7,
          prNumbers: [7],
          event: 'late_write_repair',
        },
        'a1111111-1111-4111-8111-555555555555',
        nowClock,
        { onlyIfActiveMergeGroup: true },
      );
      expect(await innerStore.getActiveMergeGroup('acme-corp/checkout-svc', MERGE_GROUP_SHA, nowClock)).toBeNull();
      await drainAll();
      expect(checkPatches.some((p) => p.headSha === MERGE_GROUP_SHA)).toBe(false);

      // 4) 驗證 24h deliveries 容量上限 fail-closed：滿載時既有 deliveryId 仍可去重，新 deliveryId 拒絕並回 503，逾時修剪後恢復可寫
      const cappedMem = new InMemoryOutboxStore(60_000, 2);
      const cappedFile = new FileOutboxStore(join(dir, 'capped.json'), 60_000, 2);
      for (const capped of [cappedMem, cappedFile]) {
        const cappedApp = new ServerGateApp({
          store: capped,
          client,
          webhookSecret: SECRET,
          nowMs: () => nowClock,
        });
        const d1 = {
          'x-github-event': 'pull_request_review',
          'x-github-delivery': 'b1111111-1111-4111-8111-111111111111',
          'x-hub-signature-256': signBody(reviewBody),
        };
        const d2 = {
          'x-github-event': 'pull_request_review',
          'x-github-delivery': 'b1111111-1111-4111-8111-222222222222',
          'x-hub-signature-256': signBody(reviewBody),
        };
        const d3 = {
          'x-github-event': 'pull_request_review',
          'x-github-delivery': 'b1111111-1111-4111-8111-333333333333',
          'x-hub-signature-256': signBody(reviewBody),
        };
        expect((await cappedApp.handleHttpWebhook(reviewBody, d1)).status).toBe(202);
        expect((await cappedApp.handleHttpWebhook(reviewBody, d2)).status).toBe(202);
        const dup = await cappedApp.handleHttpWebhook(reviewBody, d1);
        expect(dup.status).toBe(202);
        expect(dup.body.deduplicated).toBe(true);
        expect((await cappedApp.handleHttpWebhook(reviewBody, d3)).status).toBe(503);
      }
      nowClock += 61_000;
      for (const capped of [cappedMem, cappedFile]) {
        const cappedApp = new ServerGateApp({
          store: capped,
          client,
          webhookSecret: SECRET,
          nowMs: () => nowClock,
        });
        const afterExpiry = await cappedApp.handleHttpWebhook(reviewBody, {
          'x-github-event': 'pull_request_review',
          'x-github-delivery': 'b1111111-1111-4111-8111-333333333333',
          'x-hub-signature-256': signBody(reviewBody),
        });
        expect(afterExpiry.status).toBe(202);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces check-run parity & CLI hardening: deleted-user pull/issue comments, Link origin/boundary validation, check_run head_sha match, and strict PORT digits', async () => {
    // 1) startServerFromEnv 嚴格拒絕非法 PORT（空字串、0、非數字、超出 65535）
    const dummyClient = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async () => ({ status: 200, headers: {}, body: '[]' }),
    });
    const dummyApp = {
      handleHttpWebhook: async () => ({ status: 202, body: { ok: true } }),
      processNextOutboxItem: async () => ({ processed: false }),
      pollAndRedeliverFailedWebhooks: async () => 0,
      reconcileOpenPulls: async () => 0,
    };
    for (const badPort of ['', '   ', '0', '65536', 'abc', '-80', '8080.5', '1e4']) {
      expect(() =>
        startServerFromEnv({
          env: { PORT: badPort },
          client: dummyClient,
          app: dummyApp,
          server: { listen: () => {}, close: () => {} },
          scheduleInterval: () => () => {},
          log: () => {},
        }),
      ).toThrow('Invalid PORT');
    }

    // 2) extractNextDeliveriesRestPath 嚴格驗證 Link 標頭之 origin 與 /app/hook/deliveries 分隔邊界
    for (const badLink of [
      '<https://evil.example/app/hook/deliveries?cursor=1>; rel="next"',
      '<http://api.github.com/app/hook/deliveries?cursor=1>; rel="next"',
      '<//evil.example/app/hook/deliveries?cursor=1>; rel="next"',
      '<https://api.github.com/app/hook/deliveries_spoof?cursor=1>; rel="next"',
      '<https://api.github.com/app/hook/deliveries/../../repos/acme/sec>; rel="next"',
      '</app/hook/deliveries_spoof?cursor=1>; rel="next"',
    ]) {
      const badLinkClient = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async () => ({
          status: 200,
          headers: { link: badLink },
          body: JSON.stringify([
            {
              id: 1,
              guid: 'c1111111-1111-4111-8111-111111111111',
              status_code: 202,
              delivered_at: '2026-12-28T10:00:00Z',
              redelivery: false,
            },
          ]),
        }),
      });
      await expect(badLinkClient.listRecentDeliveries()).rejects.toThrow(OperationError);
    }

    // 3) fetchCheckRunsForCommit 比對 cr.head_sha；inlineBotMode 缺 pull_request_review_id 且 user: null 必須 fail closed；
    //    issue_comment user: null 即使 policy.review.logins 含 'ghost' 也絕不可匹配。
    let injectedCheckHeadSha: string | undefined = HEAD_SHA;
    let pullCommentsPayload: Array<Record<string, unknown>> = [];
    let issueCommentsPayload: Array<Record<string, unknown>> = [];

    const parityClient = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path }) => {
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/7') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              mergeable: true,
              mergeable_state: 'clean',
              user: { login: 'bob-author' },
              head: { sha: HEAD_SHA, ref: 'feat/parity', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
            }),
          };
        }
        if (method === 'GET' && path.includes('/check-runs?')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [
                {
                  name: 'ci/test',
                  status: 'completed',
                  conclusion: 'success',
                  ...(injectedCheckHeadSha !== undefined ? { head_sha: injectedCheckHeadSha } : {}),
                  app: { id: 15368 },
                },
              ],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status?')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && path.includes('/pulls/7/reviews')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path.includes('/pulls/7/comments')) {
          return { status: 200, headers: {}, body: JSON.stringify(pullCommentsPayload) };
        }
        if (method === 'GET' && path.includes('/issues/7/comments')) {
          return { status: 200, headers: {}, body: JSON.stringify(issueCommentsPayload) };
        }
        if (method === 'POST' && path === '/graphql') {
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([]) };
        }
        return { status: 200, headers: {}, body: '[]' };
      },
    });

    const reader = parityClient.createReadOnlyForgeReader('ghs_parity_tok');
    injectedCheckHeadSha = HEAD_SHA_2;
    await expect(parityClient.listCombinedChecksForCommit('acme-corp/checkout-svc', HEAD_SHA, 'ghs_parity_tok')).rejects.toThrow(
      OperationError,
    );
    injectedCheckHeadSha = HEAD_SHA;

    const geminiGhostPolicy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'gemini', logins: ['gemini-code-assist[bot]', 'ghost'], minimum: 1 },
      mergeMethod: 'squash',
    });
    pullCommentsPayload = [{ id: 88, user: null, body: 'orphan deleted inline comment' }];
    await expect(
      reader.collectSnapshot('acme-corp/checkout-svc', 7, geminiGhostPolicy, { includeDependents: false }),
    ).rejects.toThrow(OperationError);

    pullCommentsPayload = [];
    const codexGhostPolicy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 15368 }],
      review: { kind: 'codex', logins: ['ghost'], minimum: 1 },
      mergeMethod: 'squash',
    });
    issueCommentsPayload = [
      {
        id: 501,
        user: null,
        body: `<!-- codex-pull-request-review-summary -->\nCodex reviewed ${HEAD_SHA} at 2026-12-28T10:05:00Z: no issues found.`,
        created_at: '2026-12-28T10:05:00Z',
        updated_at: '2026-12-28T10:05:00Z',
      },
    ];
    const snapWithDeletedIssueComment = await reader.collectSnapshot('acme-corp/checkout-svc', 7, codexGhostPolicy, {
      includeDependents: false,
    });
    expect(snapWithDeletedIssueComment.reviews).toEqual([]);
  });

  test('verifies real merge_group base_sha head_ref for 2-parent and 1-parent commits and fails closed on force-push, wrong base, or zero parents', async () => {
    let prHeadSha = HEAD_SHA;
    let commitParents: Array<{ sha: string }> = [{ sha: BASE_SHA }, { sha: HEAD_SHA }];
    let gqlMergeQueueEntry: { headCommit: { oid: string }; baseCommit: { oid: string } } | null = {
      headCommit: { oid: MERGE_GROUP_SHA },
      baseCommit: { oid: BASE_SHA },
    };
    const patchSummaries: Array<{ conclusion: string; summary: string }> = [];
    let checkSeq = 5000;

    const policyB64 = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        baseBranches: ['main'],
        releaseBranches: [],
        requiredChecks: [{ name: 'ci/test', appId: 15368 }],
        review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
        mergeMethod: 'squash',
      }),
      'utf8',
    ).toString('base64');

    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_mq' }) };
        }
        if (method === 'POST' && path.endsWith('/check-runs')) {
          checkSeq += 1;
          return { status: 201, headers: {}, body: JSON.stringify({ id: checkSeq }) };
        }
        if (method === 'PATCH' && path.includes('/check-runs/')) {
          const parsed = object(parseStrictJson(body ?? '{}'));
          const out = isPlainObject(parsed.output) ? parsed.output : {};
          patchSummaries.push({
            conclusion: String(parsed.conclusion ?? ''),
            summary: String(out.summary ?? ''),
          });
          return { status: 200, headers: {}, body: '{}' };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.includes('/contents/reviewlatch.json')) {
          return { status: 200, headers: {}, body: JSON.stringify({ encoding: 'base64', content: policyB64 }) };
        }
        if (method === 'GET' && path === `/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}`) {
          return { status: 200, headers: {}, body: JSON.stringify({ sha: MERGE_GROUP_SHA, parents: commitParents }) };
        }
        if (method === 'GET' && path.includes('/commits/') && path.includes('/pulls')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/42') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 42,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: prHeadSha, ref: 'feat/mq-42', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && path.includes('/pulls/42/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              {
                id: 1,
                user: { login: 'alice-reviewer' },
                state: 'APPROVED',
                commit_id: prHeadSha,
                submitted_at: '2026-12-28T10:00:00Z',
                body: '',
              },
            ]),
          };
        }
        if (method === 'GET' && path.includes('/check-runs')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && (path.includes('/comments') || path.includes('/events') || path.includes('/pulls?state=open'))) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'POST' && path === '/graphql') {
          const parsed = object(parseStrictJson(body ?? '{}'));
          const query = String(parsed.query ?? '');
          if (query.includes('mergeQueueEntry')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                data: {
                  repository: {
                    nameWithOwner: 'acme-corp/checkout-svc',
                    pullRequest: {
                      number: 42,
                      headRefOid: prHeadSha,
                      mergeQueueEntry: gqlMergeQueueEntry,
                    },
                  },
                },
              }),
            };
          }
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, 42) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const store = new InMemoryOutboxStore();
    const app = new ServerGateApp({ store, client, webhookSecret: SECRET, nowMs: () => 5_000 });
    const enqueueMg = async (deliveryId: string, baseSha: string | undefined = BASE_SHA) => {
      const body = Buffer.from(
        JSON.stringify({
          action: 'checks_requested',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: {
            head_sha: MERGE_GROUP_SHA,
            ...(baseSha !== undefined ? { base_sha: baseSha } : {}),
            base_ref: 'refs/heads/main',
            // 結尾雜湊為 BASE_SHA，刻意與 PR HEAD_SHA 不同，重現真實 GitHub Merge Queue 格式。
            head_ref: `refs/heads/gh-readonly-queue/main/pr-42-${BASE_SHA}`,
          },
        }),
        'utf8',
      );
      const res = await app.handleHttpWebhook(body, {
        'x-github-event': 'merge_group',
        'x-github-delivery': deliveryId,
        'x-hub-signature-256': signBody(body),
      });
      expect(res.status).toBe(202);
    };

    // (a) 2-parent merge commit 且 head_ref 結尾為 BASE_SHA（非 HEAD_SHA）時應正常通過。
    await enqueueMg('c1111111-1111-4111-8111-111111111111');
    expect((await app.processNextOutboxItem()).conclusion).toBe('success');

    // (b) PR force-push 至 HEAD_SHA_2（即使新版 HEAD_SHA_2 已核准）：舊 MMMM 的 parents 為 [BASE_SHA, HEAD_SHA]，必須 fail closed 為 head_superseded。
    prHeadSha = HEAD_SHA_2;
    patchSummaries.length = 0;
    await enqueueMg('c1111111-1111-4111-8111-222222222222');
    expect((await app.processNextOutboxItem()).conclusion).toBe('failure');
    expect(patchSummaries[0]?.summary).toContain('head_superseded');

    // (c) 1-parent squash/rebase 提交：GraphQL mergeQueueEntry 吻合時通過；mergeQueueEntry 為 null 時 fail closed 為 head_superseded。
    prHeadSha = HEAD_SHA;
    commitParents = [{ sha: BASE_SHA }];
    const singleParentStore = new InMemoryOutboxStore();
    const singleParentApp = new ServerGateApp({ store: singleParentStore, client, webhookSecret: SECRET, nowMs: () => 5_000 });
    const singleMgBody = Buffer.from(
      JSON.stringify({
        action: 'checks_requested',
        installation: { id: 9001 },
        repository: { full_name: 'acme-corp/checkout-svc' },
        merge_group: {
          head_sha: MERGE_GROUP_SHA,
          base_sha: BASE_SHA,
          base_ref: 'refs/heads/main',
          head_ref: `refs/heads/gh-readonly-queue/main/pr-42-${BASE_SHA}`,
        },
      }),
      'utf8',
    );
    await singleParentApp.handleHttpWebhook(singleMgBody, {
      'x-github-event': 'merge_group',
      'x-github-delivery': 'c1111111-1111-4111-8111-333333333333',
      'x-hub-signature-256': signBody(singleMgBody),
    });
    expect((await singleParentApp.processNextOutboxItem()).conclusion).toBe('success');

    // (c2) 多 commit rebase 合併佇列：頂端提交 c2' 的唯一 parent 為前序重定基提交 c1'（HEAD_SHA_2 !== BASE_SHA），必須交由 GraphQL mergeQueueEntry 驗證 baseCommit 並正常通過。
    commitParents = [{ sha: HEAD_SHA_2 }];
    await singleParentApp.handleHttpWebhook(singleMgBody, {
      'x-github-event': 'merge_group',
      'x-github-delivery': 'c1111111-1111-4111-8111-343434343434',
      'x-hub-signature-256': signBody(singleMgBody),
    });
    expect((await singleParentApp.processNextOutboxItem()).conclusion).toBe('success');

    // (c3) 1-parent 提交若 GraphQL mergeQueueEntry.baseCommit 與 expectedBaseSha 不符，仍必須 fail closed 為 head_superseded。
    gqlMergeQueueEntry = {
      headCommit: { oid: MERGE_GROUP_SHA },
      baseCommit: { oid: HEAD_SHA_2 },
    };
    patchSummaries.length = 0;
    await singleParentApp.handleHttpWebhook(singleMgBody, {
      'x-github-event': 'merge_group',
      'x-github-delivery': 'c1111111-1111-4111-8111-353535353535',
      'x-hub-signature-256': signBody(singleMgBody),
    });
    expect((await singleParentApp.processNextOutboxItem()).conclusion).toBe('failure');
    expect(patchSummaries[0]?.summary).toContain('head_superseded');

    gqlMergeQueueEntry = null;
    patchSummaries.length = 0;
    await singleParentApp.handleHttpWebhook(singleMgBody, {
      'x-github-event': 'merge_group',
      'x-github-delivery': 'c1111111-1111-4111-8111-444444444444',
      'x-hub-signature-256': signBody(singleMgBody),
    });
    expect((await singleParentApp.processNextOutboxItem()).conclusion).toBe('failure');
    expect(patchSummaries[0]?.summary).toContain('head_superseded');

    // (d) 0-parent 異常提交必須 fail closed 為 merge_group_unverified。
    commitParents = [];
    patchSummaries.length = 0;
    await singleParentApp.handleHttpWebhook(singleMgBody, {
      'x-github-event': 'merge_group',
      'x-github-delivery': 'c1111111-1111-4111-8111-555555555555',
      'x-hub-signature-256': signBody(singleMgBody),
    });
    expect((await singleParentApp.processNextOutboxItem()).conclusion).toBe('failure');
    expect(patchSummaries[0]?.summary).toContain('merge_group_unverified');

    // (e) 多親 merge 提交之 parents[0] 與 expectedBaseSha 不符時（含批次 merge-commit 佇列）一律 fail closed 為 merge_group_unverified，避免僅查尾端 PR 而誤判或漏擋前序 PR。
    commitParents = [{ sha: HEAD_SHA_2 }, { sha: HEAD_SHA }];
    patchSummaries.length = 0;
    await singleParentApp.handleHttpWebhook(singleMgBody, {
      'x-github-event': 'merge_group',
      'x-github-delivery': 'c1111111-1111-4111-8111-666666666666',
      'x-hub-signature-256': signBody(singleMgBody),
    });
    expect((await singleParentApp.processNextOutboxItem()).conclusion).toBe('failure');
    expect(patchSummaries[0]?.summary).toContain('merge_group_unverified');
  });

  test('unconditionally enqueues late_write_repair when Worker A loses ackComplete while Worker B is paused before ackComplete', async () => {
    let nowClock = 1_000;
    let nextCheckId = 6000;
    let prApproved = true;
    const patchedOrder: Array<{ id: number; conclusion: string }> = [];
    const innerStore = new InMemoryOutboxStore();

    let pauseBeforeWorkerBAck: (() => void) | null = null;
    let releaseWorkerBAck: (() => void) | null = null;
    const workerBAtAck = new Promise<void>((resolve) => {
      pauseBeforeWorkerBAck = resolve;
    });
    const workerBProceedAck = new Promise<void>((resolve) => {
      releaseWorkerBAck = resolve;
    });
    let interceptedWorkerB = false;

    const store: OutboxStore = {
      enqueueDirty: (target, deliveryId, nowMs, opts) => innerStore.enqueueDirty(target, deliveryId, nowMs, opts),
      claimNext: (nowMs, leaseTtlMs) => innerStore.claimNext(nowMs, leaseTtlMs),
      getDirtySeq: (key) => innerStore.getDirtySeq(key),
      recordInProgress: (key, leaseToken, checkRunId, snapshotSeq, nowMs) =>
        innerStore.recordInProgress(key, leaseToken, checkRunId, snapshotSeq, nowMs),
      verifyFenceBeforeComplete: (key, leaseToken, expectedDirtySeq, checkRunId, nowMs) =>
        innerStore.verifyFenceBeforeComplete(key, leaseToken, expectedDirtySeq, checkRunId, nowMs),
      releaseForInvalidationRetry: (key, leaseToken, backoffMs, nowMs) =>
        innerStore.releaseForInvalidationRetry(key, leaseToken, backoffMs, nowMs),
      releaseWithRetry: (key, leaseToken, backoffMs, nowMs) =>
        innerStore.releaseWithRetry(key, leaseToken, backoffMs, nowMs),
      ackComplete: async (key, leaseToken, expectedDirtySeq) => {
        // 讓 Worker B 在 PATCH #6002 完成後暫停於 ackComplete 前（此時 dirtySeq 仍為 1，尚未被刪除）。
        if (!interceptedWorkerB && nextCheckId >= 6002 && releaseWorkerBAck !== null) {
          interceptedWorkerB = true;
          pauseBeforeWorkerBAck?.();
          await workerBProceedAck;
        }
        return await innerStore.ackComplete(key, leaseToken, expectedDirtySeq);
      },
    };

    const policyB64 = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        baseBranches: ['main'],
        releaseBranches: [],
        requiredChecks: [{ name: 'ci/test', appId: 15368 }],
        review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
        mergeMethod: 'squash',
      }),
      'utf8',
    ).toString('base64');

    let workerBPatchPromise: Promise<{ processed: boolean; conclusion?: string; checkRunId?: number }> | null = null;
    let appRef: ServerGateApp | null = null;
    let workerAStalled = false;
    const workerAAckResult: Array<boolean> = [];

    const client = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path, body }) => {
        if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
          return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_race' }) };
        }
        if (method === 'POST' && path.endsWith('/check-runs')) {
          nextCheckId += 1;
          return { status: 201, headers: {}, body: JSON.stringify({ id: nextCheckId }) };
        }
        if (method === 'PATCH' && path.includes('/check-runs/')) {
          const id = Number(path.split('/').pop());
          const parsed = object(parseStrictJson(body ?? '{}'));
          const conclusion = String(parsed.conclusion ?? '');
          if (id === 6001 && !workerAStalled && appRef !== null) {
            workerAStalled = true;
            // 超過 30s 寫入視窗後，Worker B 接手建立 #6002 並完成 PATCH failure，但停在 ackComplete 之前。
            nowClock += 95_000;
            prApproved = false;
            workerBPatchPromise = appRef.processNextOutboxItem();
            await workerBAtAck;
            // Worker B 尚未刪除項目，dirtySeq 仍為 1。
            expect(await innerStore.getDirtySeq(`acme-corp/checkout-svc#${HEAD_SHA}`)).toBe(1);
          }
          patchedOrder.push({ id, conclusion });
          return { status: 200, headers: {}, body: '{}' };
        }
        if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
          return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
        }
        if (method === 'GET' && path.includes('/contents/reviewlatch.json')) {
          return { status: 200, headers: {}, body: JSON.stringify({ encoding: 'base64', content: policyB64 }) };
        }
        if (method === 'GET' && path.includes(`/commits/${HEAD_SHA}/pulls`)) {
          return { status: 200, headers: {}, body: JSON.stringify([{ number: 7, state: 'open', head: { sha: HEAD_SHA } }]) };
        }
        if (method === 'GET' && path.endsWith('/pulls/7')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              user: { login: 'bob-author' },
              head: { sha: HEAD_SHA, ref: 'feat/race-b', repo: { full_name: 'acme-corp/checkout-svc' } },
              base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              mergeable: true,
              mergeable_state: 'clean',
            }),
          };
        }
        if (method === 'GET' && path.includes('/pulls/7/reviews')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              {
                id: 1,
                user: { login: 'alice-reviewer' },
                state: prApproved ? 'APPROVED' : 'CHANGES_REQUESTED',
                commit_id: HEAD_SHA,
                submitted_at: '2026-12-28T10:00:00Z',
                body: '',
              },
            ]),
          };
        }
        if (method === 'GET' && path.includes('/check-runs')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              total_count: 1,
              check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
            }),
          };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
        }
        if (method === 'GET' && (path.includes('/comments') || path.includes('/events') || path.includes('/pulls?state=open'))) {
          return { status: 200, headers: {}, body: '[]' };
        }
        if (method === 'POST' && path === '/graphql') {
          return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, 7) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const app = new ServerGateApp({ store, client, webhookSecret: SECRET, nowMs: () => nowClock });
    appRef = app;
    await innerStore.enqueueDirty(
      { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, prNumber: 7, event: 'pull_request' },
      'd1111111-1111-4111-8111-111111111111',
      nowClock,
    );

    const workerARes = await app.processNextOutboxItem();
    workerAAckResult.push(workerARes.conclusion === 'requeued');
    expect(workerAAckResult).toEqual([true]);
    // Worker A 無條件補入 late_write_repair 後，dirtySeq 已從 1 推進至 2。
    expect(await innerStore.getDirtySeq(`acme-corp/checkout-svc#${HEAD_SHA}`)).toBe(2);

    // 放行 Worker B 的 ackComplete(..., 1)：因 dirtySeq 已推進，必須回傳 requeued 且不得刪除修復項目。
    releaseWorkerBAck?.();
    const workerBRes = await workerBPatchPromise!;
    expect(workerBRes.conclusion).toBe('requeued');
    expect(innerStore.snapshotCount()).toBe(1);

    // Worker C 執行修復重評，最終結論必須為新鮮 failure（#6003）。
    const workerCRes = await app.processNextOutboxItem();
    expect(workerCRes.conclusion).toBe('failure');
    expect(workerCRes.checkRunId).toBe(6003);
    expect(patchedOrder).toEqual([
      { id: 6002, conclusion: 'failure' },
      { id: 6001, conclusion: 'success' },
      { id: 6003, conclusion: 'failure' },
    ]);
  });

  test('keeps reconcileOpenPulls out of delivery cache, fails closed on missing/invalid check_run.app.id, and strictly validates CLI intervals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-p2-cleanups-'));
    try {
      const client = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path }) => {
          if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
            return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_p2' }) };
          }
          if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls?state=open')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([
                { number: 7, head: { sha: HEAD_SHA } },
                { number: 8, head: { sha: HEAD_SHA_2 } },
              ]),
            };
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });

      // maxDeliveries = 1 且已放滿 1 筆真實 Webhook；reconcileOpenPulls 仍必須順利入列 2 筆且不佔用 deliveries。
      for (const store of [
        new InMemoryOutboxStore(86_400_000, 1),
        new FileOutboxStore(join(dir, 'outbox.json'), 86_400_000, 1),
      ]) {
        const realId = 'e1111111-1111-4111-8111-111111111111';
        await store.enqueueDirty(
          { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: MERGE_GROUP_SHA, prNumber: 1, event: 'pull_request' },
          realId,
          1_000,
        );
        const app = new ServerGateApp({ store, client, webhookSecret: SECRET, nowMs: () => 2_000 });
        expect(await app.reconcileOpenPulls(9001, 'acme-corp/checkout-svc')).toBe(2);
        // 重複執行同一批次時，透過開放佇列狀態去重而不重複推進。
        expect(await app.reconcileOpenPulls(9001, 'acme-corp/checkout-svc')).toBe(0);
        const known = await store.getKnownDeliveryIds(2_000);
        expect([...known]).toEqual([realId]);
      }

      // listCombinedChecksForCommit：缺少 app 或 app.id 非正安全整數時必須拋出 OperationError('github')。
      for (const badApp of [undefined, null, {}, { id: 0 }, { id: -5 }, { id: 1.5 }, { id: '15368' }]) {
        const badClient = new GitHubAppClient({
          appId: OWN_APP_ID,
          privateKeyPem: TEST_PEM,
          transport: async ({ method, path }) => {
            if (method === 'GET' && path.includes('/check-runs')) {
              return {
                status: 200,
                headers: {},
                body: JSON.stringify({
                  total_count: 1,
                  check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', ...(badApp !== undefined ? { app: badApp } : {}) }],
                }),
              };
            }
            if (method === 'GET' && path.includes('/status')) {
              return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
            }
            return { status: 404, headers: {}, body: '{}' };
          },
        });
        await expect(badClient.listCombinedChecksForCommit('acme-corp/checkout-svc', HEAD_SHA, 'tok')).rejects.toThrow(
          OperationError,
        );
      }

      // startServerFromEnv：拒絕小數、前導零、0、負數與超越 MAX_SAFE_INTEGER 的排程間隔字串。
      for (const badInterval of ['0.5', '0', '01000', '-100', '9007199254740992']) {
        expect(() =>
          startServerFromEnv({
            env: {
              REVIEWLATCH_RECOVERY_INTERVAL_MS: badInterval,
              REVIEWLATCH_RECONCILE_INTERVAL_MS: '60000',
            },
            client,
            app: {
              handleHttpWebhook: async () => ({ status: 202, body: { ok: true } }),
              processNextOutboxItem: async () => ({ processed: false }),
              pollAndRedeliverFailedWebhooks: async () => 0,
              reconcileOpenPulls: async () => 0,
            },
            server: { listen: () => {}, close: () => {} },
            scheduleInterval: () => () => {},
            log: () => {},
          }),
        ).toThrow();
        expect(() =>
          startServerFromEnv({
            env: {
              REVIEWLATCH_RECOVERY_INTERVAL_MS: '60000',
              REVIEWLATCH_RECONCILE_INTERVAL_MS: badInterval,
            },
            client,
            app: {
              handleHttpWebhook: async () => ({ status: 202, body: { ok: true } }),
              processNextOutboxItem: async () => ({ processed: false }),
              pollAndRedeliverFailedWebhooks: async () => 0,
              reconcileOpenPulls: async () => 0,
            },
            server: { listen: () => {}, close: () => {} },
            scheduleInterval: () => () => {},
            log: () => {},
          }),
        ).toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('never downgrades active merge_group to pull_request_head on decoy PR #99 webhooks (queued and post-ackComplete), skips delivery cache for fanout/late_write_repair, isolates post-complete ack errors, and guards workerInFlight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-mg-decoy-pr99-'));
    try {
      const policyB64 = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          baseBranches: ['main'],
          releaseBranches: [],
          requiredChecks: [{ name: 'ci/test', appId: 15368 }],
          review: { kind: 'approval', logins: ['alice'], minimum: 1 },
          mergeMethod: 'squash',
        }),
        'utf8',
      ).toString('base64');

      const checkRunHeads = new Map<number, string>();
      const checkPatches: Array<{ headSha: string; conclusion: string; summary: string }> = [];
      let nextCheckId = 12_000;

      const client = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path, body }) => {
          if (method === 'POST' && path === '/app/installations/9001/access_tokens') {
            return { status: 201, headers: {}, body: JSON.stringify({ token: 'ghs_decoy99' }) };
          }
          if (method === 'POST' && path === '/repos/acme-corp/checkout-svc/check-runs') {
            const parsed = object(parseStrictJson(body ?? '{}'));
            nextCheckId += 1;
            checkRunHeads.set(nextCheckId, String(parsed.head_sha));
            return { status: 201, headers: {}, body: JSON.stringify({ id: nextCheckId }) };
          }
          if (method === 'PATCH' && path.startsWith('/repos/acme-corp/checkout-svc/check-runs/')) {
            const id = Number(path.split('/').pop());
            const parsed = object(parseStrictJson(body ?? '{}'));
            const out = isPlainObject(parsed.output) ? parsed.output : {};
            checkPatches.push({
              headSha: checkRunHeads.get(id) ?? '',
              conclusion: String(parsed.conclusion),
              summary: String(out.summary ?? ''),
            });
            return { status: 200, headers: {}, body: '{}' };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc') {
            return { status: 200, headers: {}, body: JSON.stringify({ default_branch: 'main' }) };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/contents/reviewlatch.json?ref=main') {
            return { status: 200, headers: {}, body: JSON.stringify({ encoding: 'base64', content: policyB64 }) };
          }
          if (method === 'GET' && path.startsWith(`/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}/pulls`)) {
            // 誘餌開放 PR #99 的 head.sha 直接指向合成 MERGE_GROUP_SHA
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([{ number: 99, state: 'open', head: { sha: MERGE_GROUP_SHA } }]),
            };
          }
          if (method === 'GET' && path === `/repos/acme-corp/checkout-svc/commits/${MERGE_GROUP_SHA}`) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                sha: MERGE_GROUP_SHA,
                parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
              }),
            };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/10') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                number: 10,
                state: 'open',
                merged: false,
                draft: false,
                mergeable: true,
                mergeable_state: 'clean',
                user: { login: 'bob-author' },
                head: { sha: HEAD_SHA, ref: 'feat/queued-pr10', repo: { full_name: 'acme-corp/checkout-svc' } },
                base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              }),
            };
          }
          if (method === 'GET' && path === '/repos/acme-corp/checkout-svc/pulls/99') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                number: 99,
                state: 'open',
                merged: false,
                draft: false,
                mergeable: true,
                mergeable_state: 'clean',
                user: { login: 'mallory-author' },
                head: { sha: MERGE_GROUP_SHA, ref: 'feat/decoy-pr99', repo: { full_name: 'acme-corp/checkout-svc' } },
                base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/checkout-svc' } },
              }),
            };
          }
          if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/10/reviews')) {
            // 佇列中的真實目標 PR #10 被 CHANGES_REQUESTED 阻擋
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([
                {
                  id: 1001,
                  user: { login: 'alice' },
                  state: 'CHANGES_REQUESTED',
                  commit_id: HEAD_SHA,
                  body: 'Blocking issue on PR #10',
                  submitted_at: '2026-12-28T11:00:00Z',
                },
              ]),
            };
          }
          if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls/99/reviews')) {
            // 誘餌 PR #99 擁有完整 APPROVED
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([
                {
                  id: 9901,
                  user: { login: 'alice' },
                  state: 'APPROVED',
                  commit_id: MERGE_GROUP_SHA,
                  body: 'LGTM decoy',
                  submitted_at: '2026-12-28T11:00:00Z',
                },
              ]),
            };
          }
          if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls?state=open')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([{ number: 10, head: { sha: HEAD_SHA } }]),
            };
          }
          if (method === 'GET' && path.includes('/check-runs?')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                total_count: 1,
                check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'success', app: { id: 15368 } }],
              }),
            };
          }
          if (method === 'GET' && path.includes('/status?')) {
            return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
          }
          if (method === 'POST' && path === '/graphql') {
            const parsed = object(parseStrictJson(body ?? '{}'));
            const vars = isPlainObject(parsed.variables) ? parsed.variables : {};
            const prNum = typeof vars.pr === 'number' ? vars.pr : 10;
            return { status: 200, headers: {}, body: makeGraphqlThreadsResponse([], false, null, prNum) };
          }
          return { status: 200, headers: {}, body: '[]' };
        },
      });

      const mgBody = Buffer.from(
        JSON.stringify({
          action: 'checks_requested',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          merge_group: {
            head_sha: MERGE_GROUP_SHA,
            base_sha: BASE_SHA,
            head_ref: `refs/heads/gh-readonly-queue/main/pr-10-${BASE_SHA}`,
            base_ref: 'refs/heads/main',
          },
        }),
        'utf8',
      );
      const decoyPrBody = makePrWebhookBody(MERGE_GROUP_SHA, 99);
      const decoyReviewBody = Buffer.from(
        JSON.stringify({
          action: 'submitted',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/checkout-svc' },
          pull_request: {
            number: 99,
            head: { sha: MERGE_GROUP_SHA, repo: { id: 100 } },
            base: { ref: 'main', repo: { id: 100 } },
          },
          review: { id: 9902, state: 'approved', user: { login: 'alice' } },
        }),
        'utf8',
      );

      for (const [idx, store] of [
        [0, new InMemoryOutboxStore()],
        [1, new FileOutboxStore(join(dir, 'mg-decoy.json'))],
      ] as const) {
        let clock = 1_700_300_000_000 + idx * 100_000;
        const app = new ServerGateApp({ store, client, webhookSecret: SECRET, nowMs: () => clock });

        // (A) merge_group 仍在佇列尚未 ackComplete 時，誘餌 PR #99 的 pull_request 與 pull_request_review 先後抵達
        expect(
          (
            await app.handleHttpWebhook(mgBody, {
              'x-github-event': 'merge_group',
              'x-github-delivery': `f1111111-1111-4111-8111-11111111110${idx}`,
              'x-hub-signature-256': signBody(mgBody),
            })
          ).status,
        ).toBe(202);
        expect(
          (
            await app.handleHttpWebhook(decoyPrBody, {
              'x-github-event': 'pull_request',
              'x-github-delivery': `f1111111-1111-4111-8111-22222222220${idx}`,
              'x-hub-signature-256': signBody(decoyPrBody),
            })
          ).status,
        ).toBe(202);
        expect(
          (
            await app.handleHttpWebhook(decoyReviewBody, {
              'x-github-event': 'pull_request_review',
              'x-github-delivery': `f1111111-1111-4111-8111-33333333330${idx}`,
              'x-hub-signature-256': signBody(decoyReviewBody),
            })
          ).status,
        ).toBe(202);

        const peekedQueued = await store.claimNext(clock, 1_000);
        expect(peekedQueued?.targetKind).toBe('merge_group');
        expect(peekedQueued?.prNumbers).toEqual([10, 99]);
        expect(peekedQueued?.expectedBaseSha).toBe(BASE_SHA);
        clock += 2_000;

        checkPatches.length = 0;
        const evalWhileQueued = await app.processNextOutboxItem();
        expect(evalWhileQueued.conclusion).toBe('failure');
        expect(checkPatches.at(-1)?.conclusion).toBe('failure');

        // (B) ackComplete 已刪除佇列項目、但 state.mergeGroups 仍活躍時，誘餌 PR #99 事件再次抵達
        expect(await store.getDirtySeq(`acme-corp/checkout-svc#${MERGE_GROUP_SHA}`)).toBeNull();
        expect(await store.getActiveMergeGroup('acme-corp/checkout-svc', MERGE_GROUP_SHA, clock)).not.toBeNull();

        expect(
          (
            await app.handleHttpWebhook(decoyPrBody, {
              'x-github-event': 'pull_request',
              'x-github-delivery': `f1111111-1111-4111-8111-44444444440${idx}`,
              'x-hub-signature-256': signBody(decoyPrBody),
            })
          ).status,
        ).toBe(202);
        expect(
          (
            await app.handleHttpWebhook(decoyReviewBody, {
              'x-github-event': 'pull_request_review',
              'x-github-delivery': `f1111111-1111-4111-8111-55555555550${idx}`,
              'x-hub-signature-256': signBody(decoyReviewBody),
            })
          ).status,
        ).toBe(202);

        const peekedPostAck = await store.claimNext(clock, 1_000);
        expect(peekedPostAck?.targetKind).toBe('merge_group');
        expect(peekedPostAck?.prNumbers).toEqual([10, 99]);
        expect(peekedPostAck?.expectedBaseSha).toBe(BASE_SHA);
        clock += 2_000;

        checkPatches.length = 0;
        const evalPostAck = await app.processNextOutboxItem();
        expect(evalPostAck.conclusion).toBe('failure');
        expect(checkPatches.at(-1)?.conclusion).toBe('failure');
      }

      // (C) recordDelivery: false 必須在 deliveries 容量已滿（maxDeliveries = 1）時仍允許 repo_fanout 與 late_write_repair 推進 dirtySeq 且不寫入 deliveries
      for (const [idx, cappedStore] of [
        [0, new InMemoryOutboxStore(86_400_000, 1)],
        [1, new FileOutboxStore(join(dir, `capped-rec-${1}.json`), 86_400_000, 1)],
      ] as const) {
        const pushPolicyBody = Buffer.from(
          JSON.stringify({
            ref: 'refs/heads/main',
            after: BASE_SHA,
            forced: false,
            commits: [{ added: [], modified: ['reviewlatch.json'], removed: [] }],
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/checkout-svc', default_branch: 'main' },
          }),
          'utf8',
        );
        const externalDeliveryId = `f2222222-2222-4222-8222-11111111110${idx}`;
        const cappedApp = new ServerGateApp({
          store: cappedStore,
          client,
          webhookSecret: SECRET,
          nowMs: () => 5_000,
        });
        await cappedStore.registerMergeGroup(
          {
            repository: 'acme-corp/checkout-svc',
            installationId: 9001,
            headSha: MERGE_GROUP_SHA,
            prNumbers: [10],
            baseBranch: 'main',
            expectedBaseSha: BASE_SHA,
            expectedBaseShaPrefix: BASE_SHA,
            updatedAtMs: 4_000,
          },
          4_000,
        );
        expect(
          (
            await cappedApp.handleHttpWebhook(pushPolicyBody, {
              'x-github-event': 'push',
              'x-github-delivery': externalDeliveryId,
              'x-hub-signature-256': signBody(pushPolicyBody),
            })
          ).status,
        ).toBe(202);
        // deliveries 快取已滿（1/1），但執行 repo_fanout（並自動鏈式處理下一個項目）仍須成功寫入且不佔用 deliveries
        const fanoutRes = await cappedApp.processNextOutboxItem();
        expect(fanoutRes.processed).toBe(true);
        // recordDelivery: false 與 ephemeralDelivery 不同：再次以 recordDelivery: false 入列必須遞增 dirtySeq
        const seqBefore = await cappedStore.getDirtySeq(`acme-corp/checkout-svc#${HEAD_SHA}`);
        const bumped = await cappedStore.enqueueDirty(
          {
            taskKind: 'evaluate_head',
            targetKind: 'pull_request_head',
            installationId: 9001,
            repository: 'acme-corp/checkout-svc',
            headSha: HEAD_SHA,
            prNumber: 10,
            prNumbers: [10],
            event: 'late_write_repair',
          },
          `f2222222-2222-4222-8222-99999999990${idx}`,
          5_000,
          { recordDelivery: false },
        );
        expect(bumped.deduplicated).toBe(false);
        expect(bumped.dirtySeq).toBe((seqBefore ?? 0) + 1);
        expect([...(await cappedStore.getKnownDeliveryIds(5_000))]).toEqual([externalDeliveryId]);

        // (C2) issue_comment -> processPrLookupItem 在 deliveries 已滿（1/1）時亦須以 recordDelivery: false 完成 PR 與活躍 merge_group 重驗，不得陷入無限 requeued
        const prCommentStore =
          idx === 0
            ? new InMemoryOutboxStore(86_400_000, 1)
            : new FileOutboxStore(join(dir, `capped-pr-lookup-${idx}.json`), 86_400_000, 1);
        await prCommentStore.registerMergeGroup(
          {
            repository: 'acme-corp/checkout-svc',
            installationId: 9001,
            headSha: MERGE_GROUP_SHA,
            prNumbers: [10],
            baseBranch: 'main',
            expectedBaseSha: BASE_SHA,
            expectedBaseShaPrefix: BASE_SHA,
            updatedAtMs: 4_000,
          },
          4_000,
        );
        const prCommentApp = new ServerGateApp({
          store: prCommentStore,
          client,
          webhookSecret: SECRET,
          nowMs: () => 6_000,
        });
        const issueCommentDeliveryId = `f2333333-3333-4333-8333-11111111110${idx}`;
        const issueCommentBody = Buffer.from(
          JSON.stringify({
            action: 'created',
            issue: { number: 10, pull_request: { url: 'https://api.github.com/repos/acme-corp/checkout-svc/pulls/10' } },
            comment: { id: 777, user: { login: 'alice-rev', type: 'User' }, body: 'recheck' },
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/checkout-svc', default_branch: 'main' },
          }),
          'utf8',
        );
        expect(
          (
            await prCommentApp.handleHttpWebhook(issueCommentBody, {
              'x-github-event': 'issue_comment',
              'x-github-delivery': issueCommentDeliveryId,
              'x-hub-signature-256': signBody(issueCommentBody),
            })
          ).status,
        ).toBe(202);
        // Round 2 修復：issue_comment 須在回傳 202 前即原子交叉失效關聯的活躍 merge_group（不必等背景 pr_lookup 執行）。
        expect(await prCommentStore.getDirtySeq(`acme-corp/checkout-svc#${MERGE_GROUP_SHA}`)).toBe(1);
        const lookupRes = await prCommentApp.processNextOutboxItem();
        expect(lookupRes.processed).toBe(true);
        expect(lookupRes.conclusion).not.toBe('requeued');
        expect([...(await prCommentStore.getKnownDeliveryIds(6_000))]).toEqual([issueCommentDeliveryId]);
      }

      // (D) Phase 3 completeCheckRun 成功後若 ackComplete 拋錯，不得被吞入 handleTransientSnapshotFailure 重送 PATCH 或呼叫 releaseWithRetry
      const backing = new InMemoryOutboxStore();
      let releaseRetryCalls = 0;
      const throwingAckStore: OutboxStore = {
        enqueueDirty: (t, d, n, o) => backing.enqueueDirty(t, d, n, o),
        claimNext: (n, l) => backing.claimNext(n, l),
        getDirtySeq: (k) => backing.getDirtySeq(k),
        ackComplete: async () => {
          throw new Error('disk_io_failure_after_patch');
        },
        releaseWithRetry: async () => {
          releaseRetryCalls += 1;
        },
        recordInProgress: (k, lt, id, seq, n) => backing.recordInProgress(k, lt, id, seq, n),
        verifyFenceBeforeComplete: (k, lt, seq, id, n) => backing.verifyFenceBeforeComplete(k, lt, seq, id, n),
      };
      await backing.enqueueDirty(
        {
          taskKind: 'evaluate_head',
          targetKind: 'pull_request_head',
          installationId: 9001,
          repository: 'acme-corp/checkout-svc',
          headSha: HEAD_SHA,
          prNumber: 10,
          prNumbers: [10],
          event: 'pull_request',
        },
        'f3333333-3333-4333-8333-111111111111',
        1_000,
      );
      const throwingAckApp = new ServerGateApp({
        store: throwingAckStore,
        client,
        webhookSecret: SECRET,
        maxAttempts: 1,
        nowMs: () => 2_000,
      });
      checkPatches.length = 0;
      await expect(throwingAckApp.processNextOutboxItem()).rejects.toThrow('disk_io_failure_after_patch');
      expect(releaseRetryCalls).toBe(0);
      expect(checkPatches.length).toBe(1);

      // (E) startServerFromEnv 的 stopWorkerTimer 必須具 workerInFlight 單飛鎖，防止重疊 tick 併發堆疊
      const scheduledCallbacks: Array<() => void> = [];
      let releaseWorkerGate: (() => void) | null = null;
      let activeWorkerCalls = 0;
      let totalWorkerCalls = 0;
      const srv = startServerFromEnv({
        env: {},
        client,
        app: {
          handleHttpWebhook: async () => ({ status: 202, body: { ok: true } }),
          processNextOutboxItem: async () => {
            totalWorkerCalls += 1;
            activeWorkerCalls += 1;
            await new Promise<void>((resolve) => {
              releaseWorkerGate = resolve;
            });
            activeWorkerCalls -= 1;
            return { processed: false };
          },
          pollAndRedeliverFailedWebhooks: async () => 0,
          reconcileOpenPulls: async () => 0,
        },
        server: { listen: () => {}, close: () => {} },
        scheduleInterval: (cb) => {
          scheduledCallbacks.push(cb);
          return () => {};
        },
        log: () => {},
      });
      scheduledCallbacks[0]!();
      scheduledCallbacks[0]!();
      expect(totalWorkerCalls).toBe(1);
      expect(activeWorkerCalls).toBe(1);
      const finishFirst: (() => void) | null = releaseWorkerGate;
      if (finishFirst) finishFirst();
      await new Promise((resolve) => setTimeout(resolve, 10));
      scheduledCallbacks[0]!();
      expect(totalWorkerCalls).toBe(2);
      const finishSecond: (() => void) | null = releaseWorkerGate;
      if (finishSecond) finishSecond();
      srv.close();

      // (F) redeliverAppDelivery 必須接受 GitHub 真實 202 空字串回應，同時對非空畸形 JSON fail closed
      let redeliverBody = '';
      const redeliverClient = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path }) => {
          if (method === 'POST' && path === '/app/hook/deliveries/50/attempts') {
            return { status: 202, headers: {}, body: redeliverBody };
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });
      await expect(redeliverClient.redeliverAppDelivery(50)).resolves.toBeUndefined();
      redeliverBody = '{malformed';
      await expect(redeliverClient.redeliverAppDelivery(50)).rejects.toMatchObject({ name: 'OperationError' });

      // (G) GitHub REST 分頁 total_count 漂移、畸形型別與跨頁重複項目必須 fail closed
      const driftChecksClient = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path }) => {
          if (method === 'GET' && path.includes('/check-runs') && path.includes('page=1')) {
            const hundred = Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              name: `ci-${i}`,
              status: 'completed',
              conclusion: 'success',
              head_sha: HEAD_SHA,
              app: { id: 99 },
            }));
            return { status: 200, headers: {}, body: JSON.stringify({ total_count: 105, check_runs: hundred }) };
          }
          if (method === 'GET' && path.includes('/check-runs') && path.includes('page=2')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                total_count: 101,
                check_runs: [{ id: 101, name: 'ci-101', status: 'completed', conclusion: 'success', head_sha: HEAD_SHA, app: { id: 99 } }],
              }),
            };
          }
          if (method === 'GET' && path.includes('/status')) {
            return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, statuses: [] }) };
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });
      await expect(
        driftChecksClient.listCombinedChecksForCommit('acme-corp/billing', HEAD_SHA, 'tok'),
      ).rejects.toMatchObject({ name: 'OperationError' });

      const dupRepoClient = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path }) => {
          if (method === 'GET' && path.startsWith('/app/installations?')) {
            return { status: 200, headers: {}, body: JSON.stringify([{ id: 42 }]) };
          }
          if (method === 'POST' && path === '/app/installations/42/access_tokens') {
            return { status: 201, headers: {}, body: JSON.stringify({ token: 'inst-tok' }) };
          }
          if (method === 'GET' && path.includes('/installation/repositories') && path.includes('page=1')) {
            const hundredRepos = Array.from({ length: 100 }, (_, i) => ({ full_name: `acme-corp/repo-${i}` }));
            return { status: 200, headers: {}, body: JSON.stringify({ total_count: 101, repositories: hundredRepos }) };
          }
          if (method === 'GET' && path.includes('/installation/repositories') && path.includes('page=2')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({ total_count: 101, repositories: [{ full_name: 'acme-corp/repo-0' }] }),
            };
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });
      await expect(dupRepoClient.listInstallationRepositories()).rejects.toMatchObject({ name: 'OperationError' });

      // verifyMergeGroupCommitBinding 缺少 expectedBaseShaOrPrefix（null/undefined/''）時，對 2-parent merge commit 亦須 fail closed 回傳 'unverified'。
      const nullBaseClient = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async () => ({
          status: 200,
          headers: {},
          body: JSON.stringify({
            sha: MERGE_GROUP_SHA,
            parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
          }),
        }),
      });
      expect(
        await nullBaseClient.verifyMergeGroupCommitBinding(
          'acme-corp/billing',
          42,
          MERGE_GROUP_SHA,
          null,
          HEAD_SHA,
          'tok',
        ),
      ).toBe('unverified');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('atomically dirties supersededHeadSha and stacked PR repo_fanout, fails closed on corrupt outbox.json, validates startup config, supports recovery alerts, Link pagination, and batched merge-commit fallback', async () => {
    // 1) supersededHeadSha 與堆疊 PR repo_fanout 原子入列，並忽略 UNKNOWN_COMMIT_SHA
    const memStore = new InMemoryOutboxStore();
    const syncRes = await memStore.enqueueDirty(
      {
        taskKind: 'evaluate_head',
        targetKind: 'pull_request_head',
        installationId: 9001,
        repository: 'acme-corp/checkout-svc',
        headSha: HEAD_SHA_2,
        supersededHeadSha: HEAD_SHA,
        prNumber: 7,
        prNumbers: [7],
        baseBranch: 'feat/parent',
        triggerRepoFanout: true,
        event: 'pull_request',
      },
      'f1111111-1111-4111-8111-111111111111',
      1_000,
    );
    expect(syncRes.deduplicated).toBe(false);
    expect(await memStore.getDirtySeq(`acme-corp/checkout-svc#${HEAD_SHA}`)).toBe(1);
    expect(await memStore.getDirtySeq(`acme-corp/checkout-svc#fanout:open_prs`)).toBe(1);
    await memStore.enqueueDirty(
      {
        taskKind: 'evaluate_head',
        targetKind: 'pull_request_head',
        installationId: 9001,
        repository: 'acme-corp/checkout-svc',
        headSha: HEAD_SHA_2,
        supersededHeadSha: UNKNOWN_COMMIT_SHA,
        prNumber: 7,
        prNumbers: [7],
        event: 'pull_request',
      },
      'f1111111-1111-4111-8111-222222222222',
      2_000,
    );
    expect(await memStore.getDirtySeq(`acme-corp/checkout-svc#${UNKNOWN_COMMIT_SHA}`)).toBeNull();

    // 2) FileOutboxStore 遇到毀損的 outbox.json 必須拋錯 fail closed，禁止靜默歸零覆寫
    const dir = mkdtempSync(join(tmpdir(), 'rl-corrupt-outbox-'));
    try {
      const outboxFile = join(dir, 'outbox.json');
      writeFileSync(outboxFile, JSON.stringify({ items: [], deliveries: {} }), 'utf8');
      const corruptStore = new FileOutboxStore(outboxFile);
      await expect(
        corruptStore.enqueueDirty(
          { installationId: 9001, repository: 'acme-corp/checkout-svc', headSha: HEAD_SHA, event: 'pull_request' },
          'f2222222-1111-4111-8111-111111111111',
          1_000,
        ),
      ).rejects.toThrow(InputError);

      // 3) ServerGateApp 啟動時即驗證 webhookSecret 長度與 checkName 非空白，並於恢復輪詢回報告警
      const alerts: Array<{ permanent: number; exhausted: string[] }> = [];
      const recoveryClient = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path }) => {
          if (method === 'GET' && path.startsWith('/app/hook/deliveries')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify([
                {
                  id: 1,
                  guid: 'f3333333-1111-4111-8111-111111111111',
                  status_code: 413,
                  delivered_at: new Date(1_000).toISOString(),
                  redelivery: false,
                },
                {
                  id: 2,
                  guid: 'f3333333-1111-4111-8111-222222222222',
                  status_code: 503,
                  delivered_at: new Date(1_000).toISOString(),
                  redelivery: false,
                },
              ]),
            };
          }
          if (method === 'POST' && path.endsWith('/attempts')) {
            return { status: 202, headers: {}, body: '' };
          }
          if (method === 'GET' && path.includes(`/commits/${MERGE_GROUP_SHA}`)) {
            // 批次 merge-commit 佇列第 2 筆：parent[0] 為前序佇列提交而非 expectedBase，應改走 GraphQL mergeQueueEntry 驗證成功
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                sha: MERGE_GROUP_SHA,
                parents: [{ sha: 'dddddddddddddddddddddddddddddddddddddddd' }, { sha: HEAD_SHA }],
              }),
            };
          }
          if (method === 'POST' && path === '/graphql') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                data: {
                  repository: {
                    nameWithOwner: 'acme-corp/checkout-svc',
                    pullRequest: {
                      number: 7,
                      headRefOid: HEAD_SHA,
                      mergeQueueEntry: {
                        headCommit: { oid: MERGE_GROUP_SHA },
                        baseCommit: { oid: BASE_SHA },
                      },
                    },
                  },
                },
              }),
            };
          }
          if (method === 'GET' && path.startsWith('/repos/acme-corp/checkout-svc/pulls?state=open')) {
            if (/[?&]page=1(?:&|$)/.test(path)) {
              return {
                status: 200,
                headers: {
                  link: '<https://api.github.com/repos/acme-corp/checkout-svc/pulls?state=open&sort=updated&direction=desc&per_page=1&page=2>; rel="next"',
                },
                body: JSON.stringify([{ number: 7, head: { sha: HEAD_SHA } }]),
              };
            }
            if (/[?&]page=2(?:&|$)/.test(path)) {
              return {
                status: 200,
                headers: {},
                body: JSON.stringify([{ number: 8, head: { sha: HEAD_SHA_2 } }]),
              };
            }
            return { status: 200, headers: {}, body: '[]' };
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });

      expect(
        () => new ServerGateApp({ store: memStore, client: recoveryClient, webhookSecret: 'short', checkName: DEFAULT_CHECK_NAME }),
      ).toThrow(InputError);
      expect(
        () => new ServerGateApp({ store: memStore, client: recoveryClient, webhookSecret: SECRET, checkName: '   ' }),
      ).toThrow(InputError);

      const appWithAlert = new ServerGateApp({
        store: memStore,
        client: recoveryClient,
        webhookSecret: SECRET,
        nowMs: () => 2 * 60 * 60 * 1_000,
        onRecoveryAlert: ({ permanentFailureAlerts, exhaustedGuids }) => {
          alerts.push({ permanent: permanentFailureAlerts.length, exhausted: [...exhaustedGuids] });
        },
      });
      // 預設 72h 視窗應撈回 2 小時前的 503 並針對 413 發出永久失敗告警。
      const retried = await appWithAlert.pollAndRedeliverFailedWebhooks();
      expect(retried).toBe(1);
      expect(alerts).toEqual([{ permanent: 1, exhausted: [] }]);

      // 批次 merge-commit 佇列（2 親且 parent[0] !== expectedBase）必須 fail closed 回傳 unverified，避免僅審核尾端 PR 而放行前序遭阻擋 PR。
      const batchedBinding = await recoveryClient.verifyMergeGroupCommitBinding(
        'acme-corp/checkout-svc',
        7,
        MERGE_GROUP_SHA,
        BASE_SHA,
        HEAD_SHA,
        'ghs_tok',
      );
      expect(batchedBinding).toBe('unverified');

      // 單親提交（squash／rebase 佇列）仍可透過 GraphQL mergeQueueEntry 驗證成功。
      const singleParentClient = new GitHubAppClient({
        appId: OWN_APP_ID,
        privateKeyPem: TEST_PEM,
        transport: async ({ method, path }) => {
          if (method === 'GET' && path.includes(`/commits/${MERGE_GROUP_SHA}`)) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                sha: MERGE_GROUP_SHA,
                parents: [{ sha: 'dddddddddddddddddddddddddddddddddddddddd' }],
              }),
            };
          }
          if (method === 'POST' && path === '/graphql') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                data: {
                  repository: {
                    nameWithOwner: 'acme-corp/checkout-svc',
                    pullRequest: {
                      number: 7,
                      headRefOid: HEAD_SHA,
                      mergeQueueEntry: {
                        headCommit: { oid: MERGE_GROUP_SHA },
                        baseCommit: { oid: BASE_SHA },
                      },
                    },
                  },
                },
              }),
            };
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });
      const singleParentBinding = await singleParentClient.verifyMergeGroupCommitBinding(
        'acme-corp/checkout-svc',
        7,
        MERGE_GROUP_SHA,
        BASE_SHA,
        HEAD_SHA,
        'ghs_tok',
      );
      expect(singleParentBinding).toBe('verified');

      // listRecentOpenPulls 拒絕 >100 且支援同來源 Link rel="next"。
      await expect(recoveryClient.listRecentOpenPulls('acme-corp/checkout-svc', 'ghs_tok', 101)).rejects.toThrow(InputError);
      const pulls = await recoveryClient.listRecentOpenPulls('acme-corp/checkout-svc', 'ghs_tok', 1);
      expect(pulls.map((p) => p.number)).toEqual([7, 8]);

      // createWebhookHttpServer 拒絕重複的安全標頭（400）。
      const httpServer = createWebhookHttpServer(appWithAlert);
      await new Promise<void>((resolveListen) => httpServer.listen(0, '127.0.0.1', () => resolveListen()));
      const addr = httpServer.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      try {
        const rawStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/webhook',
              method: 'POST',
              headers: [
                'Content-Type', 'application/json',
                'X-Hub-Signature-256', `sha256=${'0'.repeat(64)}`,
                'X-Hub-Signature-256', `sha256=${'1'.repeat(64)}`,
                'X-GitHub-Event', 'ping',
                'X-GitHub-Delivery', 'f4444444-1111-4111-8111-111111111111',
              ],
            },
            (res) => {
              res.resume();
              res.on('end', () => resolveStatus(res.statusCode ?? 0));
            },
          );
          req.on('error', rejectStatus);
          req.end('{}');
        });
        expect(rawStatus).toBe(400);
      } finally {
        await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Round 2 regressions: pendingCheckRunId reclaim isolation, RFC 8288 Link pagination, EMU logins, and asOfInstant fail-closed', async () => {
    // 1) 過期租約回收時必須清除 merge_group.pendingCheckRunId，避免新世代租約與殭屍 Worker 共用同一 Check Run ID。
    const mgStore = new InMemoryOutboxStore();
    await mgStore.registerMergeGroup(
      {
        repository: 'acme-corp/checkout-svc',
        installationId: 9001,
        headSha: MERGE_GROUP_SHA,
        prNumbers: [7],
        baseBranch: 'main',
        expectedBaseSha: BASE_SHA,
        expectedBaseShaPrefix: BASE_SHA,
        updatedAtMs: 1_000,
      },
      1_000,
    );
    await mgStore.enqueueDirty(
      {
        targetKind: 'merge_group',
        installationId: 9001,
        repository: 'acme-corp/checkout-svc',
        headSha: MERGE_GROUP_SHA,
        prNumbers: [7],
        baseBranch: 'main',
        baseSha: BASE_SHA,
        headRef: `refs/heads/gh-readonly-queue/main/pr-7-${BASE_SHA}`,
        actorLogin: 'alice',
        isFork: false,
      },
      'd1111111-1111-4111-8111-111111111111',
      1_000,
    );
    await mgStore.setPendingMergeGroupCheckRun('acme-corp/checkout-svc', MERGE_GROUP_SHA, 1001, 1_000);
    const firstClaim = await mgStore.claimNext(1_000, 5_000);
    expect(firstClaim).not.toBeNull();
    // 模擬租約逾期後回收：應清除 pendingCheckRunId 並強制 needsInvalidation = true。
    const reclaimed = await mgStore.claimNext(10_000, 5_000);
    expect(reclaimed?.needsInvalidation).toBe(true);
    const activeAfterReclaim = await mgStore.getActiveMergeGroup('acme-corp/checkout-svc', MERGE_GROUP_SHA, 10_000);
    expect(activeAfterReclaim?.pendingCheckRunId).toBeUndefined();

    // takePendingMergeGroupCheckRun 須為原子 pop（第二次呼叫必回 null）。
    await mgStore.setPendingMergeGroupCheckRun('acme-corp/checkout-svc', MERGE_GROUP_SHA, 2002, 10_000);
    expect(await mgStore.takePendingMergeGroupCheckRun('acme-corp/checkout-svc', MERGE_GROUP_SHA, 10_000)).toBe(2002);
    expect(await mgStore.takePendingMergeGroupCheckRun('acme-corp/checkout-svc', MERGE_GROUP_SHA, 10_000)).toBeNull();

    // 2) RFC 8288 Link 標頭支援無引號 rel=next、URI 內含逗號，以及非空 Link 缺 rel=next 時停止硬拚 &page=N。
    const requestedPaths: string[] = [];
    const hundredPulls = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, head: { sha: HEAD_SHA } }));
    const linkClient = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path }) => {
        requestedPaths.push(path);
        if (method === 'GET' && /[?&]page=1(?:&|$)/.test(path)) {
          return {
            status: 200,
            headers: {
              link: '<https://api.github.com/repos/acme-corp/checkout-svc/pulls?state=open&sort=updated&direction=desc&per_page=100&after=a,b>; rel=next',
            },
            body: JSON.stringify(hundredPulls),
          };
        }
        if (method === 'GET' && path.includes('after=a,b')) {
          return {
            status: 200,
            headers: {
              link: '<https://api.github.com/repos/acme-corp/checkout-svc/pulls?state=open&page=1>; rel="prev"',
            },
            body: JSON.stringify(hundredPulls.map((p) => ({ ...p, number: p.number + 100 }))),
          };
        }
        return { status: 422, headers: {}, body: '{"message":"unexpected page"}' };
      },
    });
    const pagedPulls = await linkClient.listRecentOpenPulls('acme-corp/checkout-svc', 'ghs_tok', 100);
    expect(pagedPulls.length).toBe(200);
    expect(requestedPaths.length).toBe(2);

    // 3) GitHubAppForgeReader 須拒絕 asOfInstant，且允許含 '_' 或 '.' 的 EMU 參與者帳號。
    const emuClient = new GitHubAppClient({
      appId: OWN_APP_ID,
      privateKeyPem: TEST_PEM,
      transport: async ({ method, path }) => {
        if (method === 'GET' && path.endsWith('/pulls/7')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 7,
              state: 'open',
              merged: false,
              draft: false,
              mergeable: true,
              mergeable_state: 'clean',
              user: { login: 'alice_acme' },
              head: { sha: HEAD_SHA, ref: 'feat/emu', repo: { id: 1 } },
              base: { sha: BASE_SHA, ref: 'main', repo: { id: 1 } },
            }),
          };
        }
        if (method === 'GET' && (path.includes('/reviews') || path.includes('/comments') || path.includes('/events') || path.includes('/check-runs'))) {
          return { status: 200, headers: {}, body: path.includes('/check-runs') ? '{"total_count":0,"check_runs":[]}' : '[]' };
        }
        if (method === 'GET' && path.includes('/status')) {
          return { status: 200, headers: {}, body: JSON.stringify({ state: 'pending', statuses: [] }) };
        }
        if (method === 'POST' && path === '/graphql') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              data: {
                repository: {
                  nameWithOwner: 'acme-corp/checkout-svc',
                  pullRequest: {
                    number: 7,
                    reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  },
                },
              },
            }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });
    const reader = emuClient.createReadOnlyForgeReader('ghs_tok');
    await expect(
      reader.collectSnapshot('acme-corp/checkout-svc', 7, null, { includeDependents: false, asOfInstant: 1_000 }),
    ).rejects.toThrow(InputError);
    const emuSnap = await reader.collectSnapshot('acme-corp/checkout-svc', 7, null, { includeDependents: false });
    expect(emuSnap.author).toBe('alice_acme');

    // 4) PR issue_comment 與預設分支政策 push 須於同一 Outbox 交易內原子失效活躍 merge_group（與預設分支下的 in-flight evaluate_head）。
    const crossStore = new InMemoryOutboxStore();
    const crossApp = new ServerGateApp({
      store: crossStore,
      client: emuClient,
      webhookSecret: SECRET,
      nowMs: () => 5_000,
    });
    await crossStore.registerMergeGroup(
      {
        repository: 'acme-corp/checkout-svc',
        installationId: 9001,
        headSha: MERGE_GROUP_SHA,
        prNumbers: [7],
        baseBranch: 'main',
        expectedBaseSha: BASE_SHA,
        expectedBaseShaPrefix: BASE_SHA,
        updatedAtMs: 1_000,
      },
      1_000,
    );
    const commentBody = Buffer.from(
      JSON.stringify({
        action: 'created',
        installation: { id: 9001 },
        repository: { full_name: 'acme-corp/checkout-svc' },
        issue: { number: 7, pull_request: {} },
        comment: { body: 'You have reached your Codex usage limits.' },
        sender: { login: 'codex-bot', id: 1 },
      }),
    );
    const commentRes = await crossApp.handleHttpWebhook(commentBody, {
      'x-github-event': 'issue_comment',
      'x-github-delivery': 'e1111111-1111-4111-8111-111111111111',
      'x-hub-signature-256': signBody(commentBody),
    });
    expect(commentRes.status).toBe(202);
    const mgSeqAfterComment = await crossStore.getDirtySeq(`acme-corp/checkout-svc#${MERGE_GROUP_SHA}`);
    expect(mgSeqAfterComment).toBe(1);

    await crossStore.enqueueDirty(
      {
        installationId: 9001,
        repository: 'acme-corp/checkout-svc',
        headSha: HEAD_SHA,
        prNumber: 8,
        event: 'pull_request',
      },
      'e2222222-1111-4111-8111-111111111111',
      5_000,
    );
    const policyPushBody = Buffer.from(
      JSON.stringify({
        ref: 'refs/heads/main',
        after: HEAD_SHA_2,
        forced: false,
        installation: { id: 9001 },
        repository: { full_name: 'acme-corp/checkout-svc', default_branch: 'main' },
        commits: [{ added: [], modified: ['reviewlatch.json'], removed: [] }],
      }),
    );
    const pushRes = await crossApp.handleHttpWebhook(policyPushBody, {
      'x-github-event': 'push',
      'x-github-delivery': 'e3333333-1111-4111-8111-111111111111',
      'x-hub-signature-256': signBody(policyPushBody),
    });
    expect(pushRes.status).toBe(202);
    expect(await crossStore.getDirtySeq(`acme-corp/checkout-svc#${MERGE_GROUP_SHA}`)).toBe(2);
    expect(await crossStore.getDirtySeq(`acme-corp/checkout-svc#${HEAD_SHA}`)).toBe(2);
  });
});
