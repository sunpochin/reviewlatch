// 檔案用途：驗證 src/adapters/webhook-gate.ts 的純 HMAC-SHA256 驗簽、自我迴圈防護事件分類、預讀失效 Outbox 狀態機、雙階段圍欄、配額保留與投遞補發規劃器；所在層：單元測試；主要關聯：src/adapters/webhook-gate.ts、docs/rfc-github-app-server-gate.md。
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  branchlessBytesEqual,
  canSpendSnapshotReadQuota,
  claimOutboxLease,
  classifyGitHubWebhook,
  decodeUtf8Strict,
  encodeUtf8Strict,
  hmacSha256Bytes,
  planWebhookDeliveryRecovery,
  prepareFencedCompletion,
  recordInvalidatingPostResult,
  sha256Bytes,
  upsertDirtyTarget,
  verifyGitHubWebhookSignature,
  type DirtyTargetDescriptor,
} from '../../src/adapters/webhook-gate.ts';
import { InputError } from '../../src/model.ts';

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function signPayload(secret: string, bodyText: string): { rawBody: Uint8Array; header: string } {
  const rawBody = encodeUtf8Strict(bodyText);
  const hex = createHmac('sha256', Buffer.from(secret, 'utf8')).update(rawBody).digest('hex');
  return { rawBody, header: `sha256=${hex}` };
}

function stripTsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

const DELIVERY_1 = '11111111-2222-4333-8444-555555555555';
const DELIVERY_2 = '22222222-3333-4444-8555-666666666666';
const DELIVERY_3 = '33333333-4444-4555-8666-777777777777';
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const PREV_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const TEST_SECRET = 'synthetic-webhook-secret-key-0123456789';

const SAMPLE_TARGET: DirtyTargetDescriptor = {
  targetKind: 'pull_request_head',
  installationId: 9001,
  repository: 'acme-corp/billing-api',
  headSha: HEAD_SHA,
  prNumbers: [42],
  supersededHeadSha: null,
  baseBranch: 'main',
  actorLogin: 'alice',
  isFork: false,
};

describe('pure SHA-256, HMAC-SHA256, UTF-8, and signature verification', () => {
  test('matches node:crypto SHA-256 and RFC 4231 HMAC-SHA256 vectors across empty, multi-block, Unicode, and >64-byte keys', () => {
    const samples = [
      '',
      'abc',
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '繁體中文與 Emoji 🧪 Webhook 測試負載',
      'x'.repeat(4097),
    ];
    for (const sample of samples) {
      const encoded = encodeUtf8Strict(sample);
      expect(decodeUtf8Strict(encoded)).toBe(sample);
      const expectedSha = createHash('sha256').update(Buffer.from(sample, 'utf8')).digest('hex');
      expect(toHex(sha256Bytes(encoded))).toBe(expectedSha);
    }

    // RFC 4231 Test Case 2 ("Jefe") & Test Case 6 (131-byte key > 64-byte block size)
    const rfcCase2 = hmacSha256Bytes(
      encodeUtf8Strict('Jefe'),
      encodeUtf8Strict('what do ya want for nothing?'),
    );
    expect(toHex(rfcCase2)).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');

    const longKey = new Uint8Array(131).fill(0xaa);
    const longMsg = encodeUtf8Strict('Test Using Larger Than Block-Size Key - Hash Key First');
    expect(toHex(hmacSha256Bytes(longKey, longMsg))).toBe(
      '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54',
    );
    expect(branchlessBytesEqual(rfcCase2, Uint8Array.from(rfcCase2))).toBe(true);
    expect(branchlessBytesEqual(rfcCase2, new Uint8Array(32))).toBe(false);
  });

  test('rejects malformed UTF-8 sequences and lone surrogates fail-closed', () => {
    expect(() => encodeUtf8Strict('bad\ud800surrogate')).toThrow(InputError);
    expect(() => decodeUtf8Strict(Uint8Array.from([0xc0, 0xaf]))).toThrow(InputError);
    expect(() => decodeUtf8Strict(Uint8Array.from([0xed, 0xa0, 0x80]))).toThrow(InputError);
    expect(() => decodeUtf8Strict(Uint8Array.from([0xe2, 0x82]))).toThrow(InputError);
  });

  test('verifies X-Hub-Signature-256 and supports injected native cryptoHooks while failing closed on weak secrets, SHA-1, uppercase hex, oversized bodies, or bad delivery IDs', () => {
    const { rawBody, header } = signPayload(TEST_SECRET, '{"action":"opened"}');

    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: header,
        deliveryIdHeader: DELIVERY_1.toUpperCase(),
      }),
    ).toEqual({ ok: true, deliveryId: DELIVERY_1 });

    // 驗證可注入原生 node:crypto createHmac + timingSafeEqual
    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: header,
        deliveryIdHeader: DELIVERY_1,
        cryptoHooks: {
          hmacSha256: (key, msg) => Uint8Array.from(createHmac('sha256', key).update(msg).digest()),
          timingSafeEqual: (a, b) => a.byteLength === b.byteLength && timingSafeEqual(a, b),
        },
      }),
    ).toEqual({ ok: true, deliveryId: DELIVERY_1 });

    // 過短 secret、無效 delivery UUID、過大 body、大寫簽章、SHA-1 或篡改內容皆須拒絕
    expect(
      verifyGitHubWebhookSignature({
        secret: 'too-short',
        rawBody,
        signature256Header: header,
        deliveryIdHeader: DELIVERY_1,
      }),
    ).toEqual({ ok: false, status: 500, code: 'invalid_secret_config' });

    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: header,
        deliveryIdHeader: 'not-a-uuid',
      }),
    ).toEqual({ ok: false, status: 400, code: 'missing_or_invalid_delivery_id' });

    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: header,
        deliveryIdHeader: DELIVERY_1,
        maxBodyBytes: 10,
      }),
    ).toEqual({ ok: false, status: 413, code: 'payload_too_large' });

    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: header.toUpperCase(),
        deliveryIdHeader: DELIVERY_1,
      }),
    ).toEqual({ ok: false, status: 401, code: 'missing_or_malformed_signature' });

    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: 'sha1=0123456789abcdef0123456789abcdef01234567',
        deliveryIdHeader: DELIVERY_1,
      }),
    ).toEqual({ ok: false, status: 401, code: 'missing_or_malformed_signature' });

    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody: encodeUtf8Strict('{"action":"tampered"}'),
        signature256Header: header,
        deliveryIdHeader: DELIVERY_1,
      }),
    ).toEqual({ ok: false, status: 401, code: 'signature_mismatch' });

    // 未授權探測即使同時缺少或帶無效 X-GitHub-Delivery，也必須優先回傳 401 而非 400
    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: undefined,
        deliveryIdHeader: undefined,
      }),
    ).toEqual({ ok: false, status: 401, code: 'missing_or_malformed_signature' });

    expect(
      verifyGitHubWebhookSignature({
        secret: TEST_SECRET,
        rawBody,
        signature256Header: 'sha256=' + '0'.repeat(64),
        deliveryIdHeader: 'not-a-uuid',
      }),
    ).toEqual({ ok: false, status: 401, code: 'signature_mismatch' });
  });
});

describe('classifyGitHubWebhook', () => {
  const OWN_APP_ID = 777001;

  test('classifies PR synchronize, review, self-loop check_run, external check_run, issue_comment, default-branch policy push, closed PR fan-out, and merge_group', () => {
    const prSync = classifyGitHubWebhook({
      eventName: 'pull_request',
      deliveryId: DELIVERY_1,
      ownAppId: OWN_APP_ID,
      rawBody: encodeUtf8Strict(
        JSON.stringify({
          action: 'synchronize',
          before: PREV_SHA,
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/billing-api', default_branch: 'main' },
          sender: { login: 'Fork-Contributor' },
          pull_request: {
            number: 42,
            head: { sha: HEAD_SHA, repo: { id: 200 } },
            base: { ref: 'main', repo: { id: 100 } },
          },
        }),
      ),
    });
    expect(prSync).toEqual({
      kind: 'enqueue_dirty',
      deliveryId: DELIVERY_1,
      eventName: 'pull_request',
      target: {
        targetKind: 'pull_request_head',
        installationId: 9001,
        repository: 'acme-corp/billing-api',
        headSha: HEAD_SHA,
        prNumbers: [42],
        supersededHeadSha: PREV_SHA,
        baseBranch: 'main',
        actorLogin: 'fork-contributor',
        isFork: true,
      },
    });

    // PR 關閉時觸發同倉庫依賴 PR 扇出重驗
    expect(
      classifyGitHubWebhook({
        eventName: 'pull_request',
        deliveryId: DELIVERY_1,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'closed',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            pull_request: { number: 12 },
          }),
        ),
      }),
    ).toEqual({
      kind: 'fanout_dependent_prs',
      deliveryId: DELIVERY_1,
      eventName: 'pull_request',
      installationId: 9001,
      repository: 'acme-corp/billing-api',
      changedPrNumber: 12,
    });

    // 自身 App 簽發的 check_run 必須忽略，避免無限重驗迴圈；第三方 check_run 則正常入列
    expect(
      classifyGitHubWebhook({
        eventName: 'check_run',
        deliveryId: DELIVERY_1,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'created',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            check_run: {
              app: { id: OWN_APP_ID },
              head_sha: HEAD_SHA,
              pull_requests: [{ number: 42 }],
            },
          }),
        ),
      }),
    ).toEqual({
      kind: 'ignore',
      deliveryId: DELIVERY_1,
      eventName: 'check_run',
      reason: 'self_app_event',
    });

    expect(
      classifyGitHubWebhook({
        eventName: 'check_run',
        deliveryId: DELIVERY_2,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'completed',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            check_run: {
              app: { id: 15368 },
              head_sha: HEAD_SHA,
              pull_requests: [{ number: 42 }],
            },
          }),
        ),
      }),
    ).toMatchObject({
      kind: 'enqueue_dirty',
      target: { targetKind: 'commit_head', headSha: HEAD_SHA, prNumbers: [42] },
    });

    // issue_comment：僅在 issue.pull_request 存在時觸發 PR headSha 查詢
    expect(
      classifyGitHubWebhook({
        eventName: 'issue_comment',
        deliveryId: DELIVERY_1,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'created',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            issue: { number: 99 },
          }),
        ),
      }),
    ).toEqual({
      kind: 'ignore',
      deliveryId: DELIVERY_1,
      eventName: 'issue_comment',
      reason: 'non_pr_issue_comment',
    });

    expect(
      classifyGitHubWebhook({
        eventName: 'issue_comment',
        deliveryId: DELIVERY_2,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'created',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            sender: { login: 'chatgpt-codex-connector[bot]' },
            issue: { number: 42, pull_request: { url: 'https://api.github.com/repos/acme-corp/billing-api/pulls/42' } },
          }),
        ),
      }),
    ).toEqual({
      kind: 'enqueue_pr_lookup',
      deliveryId: DELIVERY_2,
      eventName: 'issue_comment',
      installationId: 9001,
      repository: 'acme-corp/billing-api',
      prNumber: 42,
      actorLogin: 'chatgpt-codex-connector[bot]',
    });

    // push：預設分支異動 reviewlatch.json 時扇出重驗所有開立 PR；一般程式碼 push 則忽略
    expect(
      classifyGitHubWebhook({
        eventName: 'push',
        deliveryId: DELIVERY_1,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            ref: 'refs/heads/main',
            after: HEAD_SHA,
            forced: false,
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api', default_branch: 'main' },
            commits: [{ modified: ['src/app.ts'], added: [], removed: [] }],
          }),
        ),
      }),
    ).toEqual({
      kind: 'ignore',
      deliveryId: DELIVERY_1,
      eventName: 'push',
      reason: 'non_policy_default_branch_push',
    });

    expect(
      classifyGitHubWebhook({
        eventName: 'push',
        deliveryId: DELIVERY_2,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            ref: 'refs/heads/main',
            after: HEAD_SHA,
            forced: false,
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api', default_branch: 'main' },
            commits: [{ modified: ['reviewlatch.json'], added: [], removed: [] }],
          }),
        ),
      }),
    ).toEqual({
      kind: 'fanout_default_branch_policy',
      deliveryId: DELIVERY_2,
      eventName: 'push',
      installationId: 9001,
      repository: 'acme-corp/billing-api',
      defaultBranch: 'main',
      afterSha: HEAD_SHA,
      forced: false,
    });

    // merge_group.checks_requested（無 head_ref、省略 base_sha 僅含 head_ref、完整 base_sha、以及矛盾雜湊 fail closed）
    expect(
      classifyGitHubWebhook({
        eventName: 'merge_group',
        deliveryId: DELIVERY_3,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'checks_requested',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            merge_group: { head_sha: HEAD_SHA, base_ref: 'refs/heads/main' },
          }),
        ),
      }),
    ).toMatchObject({
      kind: 'enqueue_dirty',
      target: {
        targetKind: 'merge_group',
        headSha: HEAD_SHA,
        baseBranch: 'main',
        prNumbers: [],
        expectedBaseSha: null,
        expectedBaseShaPrefix: null,
      },
    });

    const mgPrefixOnly = classifyGitHubWebhook({
      eventName: 'merge_group',
      deliveryId: DELIVERY_3,
      ownAppId: OWN_APP_ID,
      rawBody: encodeUtf8Strict(
        JSON.stringify({
          action: 'checks_requested',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/billing-api' },
          merge_group: {
            head_sha: HEAD_SHA,
            base_ref: 'refs/heads/release/2026',
            head_ref: `refs/heads/gh-readonly-queue/release/2026/pr-108-${PREV_SHA.slice(0, 12)}`,
          },
        }),
      ),
    });
    expect(mgPrefixOnly).toMatchObject({
      kind: 'enqueue_dirty',
      target: {
        targetKind: 'merge_group',
        headSha: HEAD_SHA,
        baseBranch: 'release/2026',
        prNumbers: [108],
        expectedBaseSha: null,
        expectedBaseShaPrefix: PREV_SHA.slice(0, 12),
      },
    });
    if (mgPrefixOnly.kind === 'enqueue_dirty') {
      // 真實 GitHub head_ref 結尾雜湊是 base_sha 而非 PR head.sha，不得寫入 pinnedPrShas。
      expect(mgPrefixOnly.target.pinnedPrShas).toBeUndefined();
    }

    expect(
      classifyGitHubWebhook({
        eventName: 'merge_group',
        deliveryId: DELIVERY_3,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'checks_requested',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            merge_group: {
              head_sha: HEAD_SHA,
              base_sha: PREV_SHA,
              base_ref: 'refs/heads/release/2026',
              head_ref: `refs/heads/gh-readonly-queue/release/2026/pr-108-${PREV_SHA.slice(0, 12)}`,
            },
          }),
        ),
      }),
    ).toMatchObject({
      kind: 'enqueue_dirty',
      target: {
        targetKind: 'merge_group',
        headSha: HEAD_SHA,
        baseBranch: 'release/2026',
        prNumbers: [108],
        expectedBaseSha: PREV_SHA,
        expectedBaseShaPrefix: PREV_SHA,
      },
    });

    // head_ref 結尾 base 前綴與 payload.merge_group.base_sha 矛盾時必須直接 fail closed。
    expect(() =>
      classifyGitHubWebhook({
        eventName: 'merge_group',
        deliveryId: DELIVERY_3,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'checks_requested',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            merge_group: {
              head_sha: HEAD_SHA,
              base_sha: PREV_SHA,
              base_ref: 'refs/heads/release/2026',
              head_ref: `refs/heads/gh-readonly-queue/release/2026/pr-108-${HEAD_SHA.slice(0, 12)}`,
            },
          }),
        ),
      }),
    ).toThrow(InputError);

    expect(
      classifyGitHubWebhook({
        eventName: 'merge_group',
        deliveryId: DELIVERY_3,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'destroyed',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            merge_group: {
              head_sha: HEAD_SHA,
              base_ref: 'refs/heads/release/2026',
            },
          }),
        ),
      }),
    ).toEqual({
      kind: 'destroy_merge_group',
      deliveryId: DELIVERY_3,
      eventName: 'merge_group',
      installationId: 9001,
      repository: 'acme-corp/billing-api',
      headSha: HEAD_SHA,
    });

    // pull_request_review / comment / thread 缺少 head.repo 或 base.repo 時必須 fail closed 標記 isFork: true
    for (const reviewEvent of [
      'pull_request_review',
      'pull_request_review_comment',
      'pull_request_review_thread',
    ] as const) {
      const classifiedReview = classifyGitHubWebhook({
        eventName: reviewEvent,
        deliveryId: DELIVERY_1,
        ownAppId: OWN_APP_ID,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            action: 'submitted',
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api' },
            pull_request: {
              number: 42,
              head: { sha: HEAD_SHA, repo: null },
              base: { ref: 'main', repo: { id: 100 } },
            },
          }),
        ),
      });
      expect(classifiedReview).toMatchObject({
        kind: 'enqueue_dirty',
        target: { prNumbers: [42], isFork: true },
      });
    }
  });
});

describe('durable dirty outbox, pre-read invalidation retries, rate-limit headroom, and two-phase fencing', () => {
  test('never drops a dirty record when POST in_progress fails (429/503), alerts after threshold, and bypasses fork/quota read deferrals for invalidation writes', () => {
    const forkTarget: DirtyTargetDescriptor = { ...SAMPLE_TARGET, isFork: true };
    const upserted = upsertDirtyTarget(null, {
      deliveryId: DELIVERY_1,
      target: forkTarget,
      nowMs: 1_000,
    });
    expect(upserted.duplicateDelivery).toBe(false);
    expect(upserted.state.needsInvalidation).toBe(true);
    // 重送相同 deliveryId 具備冪等性
    const dup = upsertDirtyTarget(upserted.state, {
      deliveryId: DELIVERY_1,
      target: forkTarget,
      nowMs: 1_050,
    });
    expect(dup.duplicateDelivery).toBe(true);
    expect(dup.state.dirtySeq).toBe(1);

    // 即使安裝配額已跌破快照讀取保留底線（僅剩 40 / 5000），預讀 POST in_progress 失效請求仍必須立即取得租約
    const lowQuota = { limit: 5_000, remaining: 40, resetAtMs: 60_000 };
    expect(canSpendSnapshotReadQuota(lowQuota)).toBe(false);

    const claim1 = claimOutboxLease({
      state: upserted.state,
      workerId: 'worker-a',
      nowMs: 1_000,
      leaseTtlMs: 30_000,
      quota: lowQuota,
    });
    expect(claim1.kind).toBe('claimed_for_invalidation');
    if (claim1.kind !== 'claimed_for_invalidation') return;

    // 模擬 GitHub Checks API 429 寫入失敗連續 3 次：絕不可結案或丟棄紀錄，並於第 3 次觸發維運告警
    let currentState = claim1.state;
    let currentFence = claim1.fence;
    let now = 1_100;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const failedPost = recordInvalidatingPostResult({
        state: currentState,
        fence: currentFence,
        postResult: { ok: false, httpStatus: 429 },
        nowMs: now,
      });
      expect(failedPost.kind).toBe('retry_invalidation_unbounded');
      if (failedPost.kind !== 'retry_invalidation_unbounded') return;
      expect(failedPost.state.needsInvalidation).toBe(true);
      expect(failedPost.state.status).toBe('dirty');
      expect(failedPost.operatorAlertRequired).toBe(attempt >= 3);

      now = failedPost.retryAtMs;
      const nextClaim = claimOutboxLease({
        state: failedPost.state,
        workerId: 'worker-a',
        nowMs: now,
        leaseTtlMs: 30_000,
        quota: lowQuota,
      });
      expect(nextClaim.kind).toBe('claimed_for_invalidation');
      if (nextClaim.kind !== 'claimed_for_invalidation') return;
      currentState = nextClaim.state;
      currentFence = nextClaim.fence;
    }

    // 第 5 次 POST in_progress 終於成功落地：此時因安裝配額仍低於快照讀取底線，先釋放租約延後讀取，但 GitHub 上已掛上 in_progress 阻擋合併
    const landedUnderLowQuota = recordInvalidatingPostResult({
      state: currentState,
      fence: currentFence,
      postResult: { ok: true, checkRunId: 501 },
      nowMs: now,
      quota: lowQuota,
    });
    expect(landedUnderLowQuota).toMatchObject({
      kind: 'invalidation_landed_defer_snapshot_read',
      checkRunId: 501,
      reason: 'rate_limit_headroom_reserved',
    });
    if (landedUnderLowQuota.kind !== 'invalidation_landed_defer_snapshot_read') return;
    expect(landedUnderLowQuota.state.needsInvalidation).toBe(false);
    expect(landedUnderLowQuota.state.activeInProgressCheckRunId).toBe(501);
  });

  test('enforces two-phase fencing against zombie workers and mid-flight dirtySeq advances, and fails closed after transient snapshot retries exhaust', () => {
    const init = upsertDirtyTarget(null, {
      deliveryId: DELIVERY_1,
      target: SAMPLE_TARGET,
      nowMs: 1_000,
    });
    const claimA = claimOutboxLease({
      state: init.state,
      workerId: 'worker-a',
      nowMs: 1_000,
      leaseTtlMs: 10_000,
    });
    expect(claimA.kind).toBe('claimed_for_invalidation');
    if (claimA.kind !== 'claimed_for_invalidation') return;

    const postedA = recordInvalidatingPostResult({
      state: claimA.state,
      fence: claimA.fence,
      postResult: { ok: true, checkRunId: 8001 },
      nowMs: 1_200,
    });
    expect(postedA.kind).toBe('proceed_to_snapshot_read');
    if (postedA.kind !== 'proceed_to_snapshot_read') return;

    // 模擬 worker-a GC 卡頓超過租約 10s，worker-b 接手租約時必須作廢舊 checkRunId (8001) 並強制重發全新 in_progress Check Run (8002)
    const claimB = claimOutboxLease({
      state: postedA.state,
      workerId: 'worker-b',
      nowMs: 12_000,
      leaseTtlMs: 10_000,
    });
    expect(claimB.kind).toBe('claimed_for_invalidation');
    if (claimB.kind !== 'claimed_for_invalidation') return;
    expect(claimB.state.needsInvalidation).toBe(true);
    expect(claimB.state.activeInProgressCheckRunId).toBeNull();

    const postedB = recordInvalidatingPostResult({
      state: claimB.state,
      fence: claimB.fence,
      postResult: { ok: true, checkRunId: 8002 },
      nowMs: 12_200,
    });
    expect(postedB.kind).toBe('proceed_to_snapshot_read');
    if (postedB.kind !== 'proceed_to_snapshot_read') return;

    // 殭屍 worker-a 甦醒後試圖 PATCH success：雙階段圍欄必須直接拒絕，且最新 Check Run 已切換為 8002
    const zombieAttempt = prepareFencedCompletion({
      state: postedB.state,
      fence: postedA.fence,
      outcome: { kind: 'evaluated', ready: true },
      nowMs: 12_500,
    });
    expect(zombieAttempt.kind).toBe('abort_stale_lease');

    // worker-b 讀取快照期間又有新審閱事件（dirtySeq 1 -> 2）：禁止寫入過期 success，必須重排
    const midFlightDirty = upsertDirtyTarget(postedB.state, {
      deliveryId: DELIVERY_2,
      target: SAMPLE_TARGET,
      nowMs: 13_000,
    });
    const staleSnapshotCompletion = prepareFencedCompletion({
      state: midFlightDirty.state,
      fence: postedB.fence,
      outcome: { kind: 'evaluated', ready: true },
      nowMs: 13_500,
    });
    expect(staleSnapshotCompletion.kind).toBe('requeue_dirty_advanced');

    // 重新取得最新租約後，若快照讀取連續失敗超過 maxSnapshotRetries (2)，最後必須 PATCH conclusion: 'failure' (fail-closed)
    let retryState = staleSnapshotCompletion.state;
    const policy = {
      baseBackoffMs: 500,
      maxBackoffMs: 5_000,
      maxSnapshotRetries: 2,
      alertAfterInvalidationFailures: 3,
      forkReadCooldownMs: 1_000,
    };
    let clock = 14_000;
    for (let i = 1; i <= 2; i++) {
      const c = claimOutboxLease({ state: retryState, workerId: 'worker-b', nowMs: clock, leaseTtlMs: 10_000 });
      expect(c.kind).toBe('claimed_for_snapshot_read');
      if (c.kind !== 'claimed_for_snapshot_read') return;
      const step = prepareFencedCompletion({
        state: c.state,
        fence: c.fence,
        outcome: { kind: 'transient_read_error', errorCode: 'github_502' },
        nowMs: clock + 100,
        retryPolicy: policy,
      });
      expect(step.kind).toBe('retry_snapshot_read');
      if (step.kind !== 'retry_snapshot_read') return;
      retryState = step.state;
      clock = step.retryAtMs;
    }

    // 快照讀取期間若有新 Webhook 推進 dirtySeq，requeue_dirty_advanced 必須保留既有 snapshotFailures，禁止重設為 0 繞過停損上限
    const midFlightClaim = claimOutboxLease({ state: retryState, workerId: 'worker-b', nowMs: clock, leaseTtlMs: 10_000 });
    expect(midFlightClaim.kind).toBe('claimed_for_snapshot_read');
    if (midFlightClaim.kind !== 'claimed_for_snapshot_read') return;
    const midFlightUpsert = upsertDirtyTarget(midFlightClaim.state, {
      deliveryId: '99999999-8888-4777-8666-555555555555',
      target: SAMPLE_TARGET,
      nowMs: clock + 50,
    });
    const midFlightRequeue = prepareFencedCompletion({
      state: midFlightUpsert.state,
      fence: midFlightClaim.fence,
      outcome: { kind: 'transient_read_error', errorCode: 'github_503' },
      nowMs: clock + 80,
      retryPolicy: policy,
    });
    expect(midFlightRequeue.kind).toBe('requeue_dirty_advanced');
    if (midFlightRequeue.kind !== 'requeue_dirty_advanced') return;
    expect(midFlightRequeue.state.snapshotFailures).toBe(2);
    retryState = midFlightRequeue.state;
    clock += 100;

    const finalClaim = claimOutboxLease({ state: retryState, workerId: 'worker-b', nowMs: clock, leaseTtlMs: 10_000 });
    expect(finalClaim.kind).toBe('claimed_for_snapshot_read');
    if (finalClaim.kind !== 'claimed_for_snapshot_read') return;
    const exhausted = prepareFencedCompletion({
      state: finalClaim.state,
      fence: finalClaim.fence,
      outcome: { kind: 'transient_read_error', errorCode: 'github_502' },
      nowMs: clock + 100,
      retryPolicy: policy,
    });
    expect(exhausted).toMatchObject({
      kind: 'patch_check_run',
      checkRunId: 8002,
      conclusion: 'failure',
      reason: 'snapshot_retries_exhausted',
    });
  });

  test('retains >128 delivery IDs across full 24h TTL window, prunes entries older than 24h, supports legacy snapshots, and fails closed at capacity cap', () => {
    const makeUuid = (idx: number): string =>
      `00000000-0000-4000-8000-${idx.toString(16).padStart(12, '0')}`;

    let current = upsertDirtyTarget(null, {
      deliveryId: makeUuid(1),
      target: SAMPLE_TARGET,
      nowMs: 1_000,
    }).state;

    for (let i = 2; i <= 200; i++) {
      current = upsertDirtyTarget(current, {
        deliveryId: makeUuid(i),
        target: SAMPLE_TARGET,
        nowMs: 1_000 + i,
      }).state;
    }

    // 超過舊版 128 筆上限後，24 小時內的第 1 筆投遞仍必須被識別為重複，不得靜默驅逐
    const replayFirstWithin24h = upsertDirtyTarget(current, {
      deliveryId: makeUuid(1),
      target: SAMPLE_TARGET,
      nowMs: 50_000,
    });
    expect(replayFirstWithin24h.duplicateDelivery).toBe(true);
    expect(current.seenDeliveryIds.length).toBe(200);

    // 超過 24 小時後，舊投遞紀錄應被修剪清理
    const after24h = 1_000 + 24 * 60 * 60 * 1_000 + 5_000;
    const postWindow = upsertDirtyTarget(current, {
      deliveryId: makeUuid(999),
      target: SAMPLE_TARGET,
      nowMs: after24h,
    });
    expect(postWindow.duplicateDelivery).toBe(false);
    expect(postWindow.state.seenDeliveryIds).toEqual([makeUuid(999)]);

    // 向下相容不含 seenDeliveries 時間戳表的舊版快照
    const legacyState = { ...postWindow.state, seenDeliveries: undefined };
    const legacyDup = upsertDirtyTarget(legacyState, {
      deliveryId: makeUuid(999),
      target: SAMPLE_TARGET,
      nowMs: after24h + 100,
    });
    expect(legacyDup.duplicateDelivery).toBe(true);

    // 24 小時內達到硬上限時必須 fail closed 拋出 InputError 而非驅逐未過期紀錄
    expect(() =>
      upsertDirtyTarget(current, {
        deliveryId: makeUuid(500),
        target: SAMPLE_TARGET,
        nowMs: 50_000,
        maxSeenDeliveries: 200,
      }),
    ).toThrow(InputError);
  });

  test('never downgrades merge_group targetKind or drops queued PR/base/pins when decoy pull_request_head shares merge_group headSha', () => {
    const mgSha = '9999999999999999999999999999999999999999';
    const initialMg = upsertDirtyTarget(null, {
      deliveryId: DELIVERY_1,
      nowMs: 1_000,
      target: {
        targetKind: 'merge_group',
        installationId: 9001,
        repository: 'acme-corp/billing-api',
        headSha: mgSha,
        prNumbers: [10],
        expectedBaseSha: PREV_SHA,
        expectedBaseShaPrefix: PREV_SHA,
        pinnedPrShas: { 10: HEAD_SHA },
        supersededHeadSha: null,
        baseBranch: 'main',
        actorLogin: 'github-merge-queue[bot]',
        isFork: false,
      },
    });
    expect(initialMg.state.targetKind).toBe('merge_group');

    // 共用同一 headSha 的誘餌開放 PR #99 送出 pull_request / pull_request_review 事件時，不得降級為 pull_request_head 或遺失 PR #10
    const afterDecoyPr = upsertDirtyTarget(initialMg.state, {
      deliveryId: DELIVERY_2,
      nowMs: 2_000,
      target: {
        targetKind: 'pull_request_head',
        installationId: 9001,
        repository: 'acme-corp/billing-api',
        headSha: mgSha,
        prNumbers: [99],
        expectedBaseSha: HEAD_SHA,
        expectedBaseShaPrefix: HEAD_SHA.slice(0, 12),
        pinnedPrShas: { 99: mgSha },
        supersededHeadSha: null,
        baseBranch: 'main',
        actorLogin: 'mallory',
        isFork: true,
      },
    });

    expect(afterDecoyPr.duplicateDelivery).toBe(false);
    expect(afterDecoyPr.state.targetKind).toBe('merge_group');
    expect(afterDecoyPr.state.prNumbers).toEqual([10, 99]);
    expect(afterDecoyPr.state.expectedBaseSha).toBe(PREV_SHA);
    expect(afterDecoyPr.state.expectedBaseShaPrefix).toBe(PREV_SHA);
    expect(afterDecoyPr.state.pinnedPrShas).toEqual({ 10: HEAD_SHA });
    expect(afterDecoyPr.state.dirtySeq).toBe(2);
    expect(afterDecoyPr.state.needsInvalidation).toBe(true);
  });
});

describe('planWebhookDeliveryRecovery', () => {
  test('deduplicates by guid, skips succeeded or already-outboxed guids, alerts on permanent 401/422 without redelivering, and caps transient redeliveries', () => {
    const guidSucceeded = 'aaaaaaaa-1111-4111-8111-111111111111';
    const guidOutboxed = 'bbbbbbbb-2222-4222-8222-222222222222';
    const guidAuthFail = 'cccccccc-3333-4333-8333-333333333333';
    const guidExhausted = 'dddddddd-4444-4444-8444-444444444444';
    const guidRecoverable = 'eeeeeeee-5555-4555-8555-555555555555';

    const plan = planWebhookDeliveryRecovery({
      nowMs: 100_000,
      knownOutboxGuids: new Set([guidOutboxed]),
      maxAttemptsPerGuid: 3,
      deliveries: [
        // 初次 503 後補送已 202 成功 -> 不得重複補送
        { id: 10, guid: guidSucceeded, deliveredAtMs: 50_000, statusCode: 503, redelivery: false },
        { id: 11, guid: guidSucceeded, deliveredAtMs: 60_000, statusCode: 202, redelivery: true },
        // 已寫入 outbox（但回應途中斷線顯示 null）-> 略過
        { id: 20, guid: guidOutboxed, deliveredAtMs: 70_000, statusCode: null, redelivery: false },
        // 金鑰輪替造成 401 -> 永久性錯誤告警，絕不重送形成 3 天風暴
        { id: 30, guid: guidAuthFail, deliveredAtMs: 75_000, statusCode: 401, redelivery: false },
        // 已達 3 次上限的 502 -> 列入 exhaustedGuids，不再無限重送
        { id: 40, guid: guidExhausted, deliveredAtMs: 80_000, statusCode: 502, redelivery: false },
        { id: 41, guid: guidExhausted, deliveredAtMs: 82_000, statusCode: 502, redelivery: true },
        { id: 42, guid: guidExhausted, deliveredAtMs: 84_000, statusCode: 504, redelivery: true },
        // 僅失敗 1 次的 503 -> 排入補送清單
        { id: 50, guid: guidRecoverable, deliveredAtMs: 85_000, statusCode: 503, redelivery: false },
      ],
    });

    expect(plan).toEqual({
      redeliverDeliveryIds: [50],
      permanentFailureAlerts: [
        { guid: guidAuthFail, latestDeliveryId: 30, statusCode: 401 },
      ],
      exhaustedGuids: [guidExhausted],
      skippedDeliveredGuids: [guidSucceeded, guidOutboxed],
    });
  });

  test('pure lease-fencing state machine aborts stale/expired leases when nowMs >= leaseExpiresAtMs', () => {
    const upserted = upsertDirtyTarget(null, {
      deliveryId: DELIVERY_1,
      target: SAMPLE_TARGET,
      nowMs: 1_000,
    });
    const claimed = claimOutboxLease({
      state: upserted.state,
      workerId: 'worker-1',
      nowMs: 1_000,
      leaseTtlMs: 30_000,
    });
    expect(claimed.kind).toBe('claimed_for_invalidation');
    if (claimed.kind !== 'claimed_for_invalidation') return;

    const expiredPost = recordInvalidatingPostResult({
      state: claimed.state,
      fence: claimed.fence,
      postResult: { ok: true, checkRunId: 777 },
      nowMs: 31_000,
    });
    expect(expiredPost.kind).toBe('abort_stale_lease');

    const validPost = recordInvalidatingPostResult({
      state: claimed.state,
      fence: claimed.fence,
      postResult: { ok: true, checkRunId: 777 },
      nowMs: 2_000,
    });
    expect(validPost.kind).toBe('proceed_to_snapshot_read');
    if (validPost.kind !== 'proceed_to_snapshot_read') return;

    const expiredComplete = prepareFencedCompletion({
      state: validPost.state,
      fence: validPost.fence,
      outcome: { kind: 'evaluated', ready: true, title: 'ready', summary: 'ok' },
      nowMs: 31_000,
    });
    expect(expiredComplete.kind).toBe('abort_stale_lease');
  });
});

describe('zero-I/O & Node strip-types compatibility for src/adapters/webhook-gate.ts', () => {
  test('src/adapters/webhook-gate.ts has zero runtime I/O imports and is isolated from src/index.ts and src/cli.ts', () => {
    const raw = readFileSync(join('src', 'adapters', 'webhook-gate.ts'), 'utf8');
    expect(raw.split('\n').slice(0, 5).join('\n')).toContain('檔案用途：');

    const codeOnly = stripTsComments(raw);
    const fromImports = [
      ...codeOnly.matchAll(/(?:import|export)\s+(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+['"]([^'"]+)['"]/g),
    ].map((m) => m[1]);
    const sideEffectImports = [...codeOnly.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);

    const allowedTargets = new Set(['../model.ts', './contract.ts']);
    for (const target of [...fromImports, ...sideEffectImports]) {
      expect(target !== undefined && allowedTargets.has(target)).toBe(true);
    }

    expect(codeOnly).not.toMatch(/\bimport\s*\(/);
    expect(codeOnly).not.toMatch(/['"]node:/);
    expect(codeOnly).not.toMatch(/\bBun\./);
    expect(codeOnly).not.toMatch(/\bprocess\./);
    expect(codeOnly).not.toMatch(/\bfetch\s*\(/);
    expect(codeOnly).not.toMatch(/\bDate\.now\s*\(/);
    expect(codeOnly).not.toMatch(/\bMath\.random\s*\(/);
  });

  test('executes cleanly under Node >= 22.6 strip-types', () => {
    const probe = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
    if (probe.status !== 0) return;
    const parts = probe.stdout.trim().split('.').map((n) => Number(n));
    const major = parts[0] ?? 0;
    const minor = parts[1] ?? 0;
    if (major < 22 || (major === 22 && minor < 6)) return;
    const flag = (major === 22 && minor < 18) || (major === 23 && minor < 6) ? ['--experimental-strip-types'] : [];

    const script = [
      "import { encodeUtf8Strict, hmacSha256Bytes, verifyGitHubWebhookSignature } from './src/adapters/webhook-gate.ts';",
      "const secret = 'synthetic-webhook-secret-key-0123456789';",
      "const body = encodeUtf8Strict('{\"ping\":true}');",
      "const sig = 'sha256=' + Array.from(hmacSha256Bytes(encodeUtf8Strict(secret), body), (b) => b.toString(16).padStart(2, '0')).join('');",
      "const res = verifyGitHubWebhookSignature({ secret, rawBody: body, signature256Header: sig, deliveryIdHeader: '11111111-2222-4333-8444-555555555555' });",
      'console.log(JSON.stringify(res));',
    ].join('\n');

    const run = spawnSync('node', [...flag, '--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual({
      ok: true,
      deliveryId: '11111111-2222-4333-8444-555555555555',
    });
  });

  test('triggers repo fan-out on stacked PR open/retarget, >=20-commit default-branch push, head_commit policy change, and alerts on HTTP 413', () => {
    const ownAppId = 4242;
    const headSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const d1 = '11111111-1111-4111-8111-111111111111';
    const d2 = '22222222-2222-4222-8222-222222222222';
    const stackedOpen = classifyGitHubWebhook({
      eventName: 'pull_request',
      deliveryId: d1,
      ownAppId,
      rawBody: encodeUtf8Strict(
        JSON.stringify({
          action: 'opened',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/billing-api', default_branch: 'main' },
          pull_request: {
            number: 55,
            head: { sha: headSha, repo: { id: 1 } },
            base: { ref: 'feat/parent', repo: { id: 1 } },
          },
        }),
      ),
    });
    expect(stackedOpen.kind).toBe('enqueue_dirty');
    if (stackedOpen.kind === 'enqueue_dirty') {
      expect(stackedOpen.target.triggerRepoFanout).toBe(true);
    }

    const retargetedEdit = classifyGitHubWebhook({
      eventName: 'pull_request',
      deliveryId: d2,
      ownAppId,
      rawBody: encodeUtf8Strict(
        JSON.stringify({
          action: 'edited',
          changes: { base: { ref: { from: 'main' } } },
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/billing-api', default_branch: 'main' },
          pull_request: {
            number: 56,
            head: { sha: headSha, repo: { id: 1 } },
            base: { ref: 'feat/other', repo: { id: 1 } },
          },
        }),
      ),
    });
    expect(retargetedEdit.kind).toBe('enqueue_dirty');
    if (retargetedEdit.kind === 'enqueue_dirty') {
      expect(retargetedEdit.target.triggerRepoFanout).toBe(true);
    }

    // 20 筆 commits 達 GitHub payload 截斷上限，即使前 20 筆未含政策檔仍須 fail closed 觸發 fanout。
    const twentyCommits = Array.from({ length: 20 }, (_, i) => ({
      added: [],
      modified: [`src/f${i}.ts`],
      removed: [],
    }));
    expect(
      classifyGitHubWebhook({
        eventName: 'push',
        deliveryId: d1,
        ownAppId,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            ref: 'refs/heads/main',
            after: headSha,
            forced: false,
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api', default_branch: 'main' },
            commits: twentyCommits,
          }),
        ),
      }).kind,
    ).toBe('fanout_default_branch_policy');

    // commits 未含政策檔但 head_commit 觸及 .github/reviewlatch.json 時也須觸發 fanout。
    expect(
      classifyGitHubWebhook({
        eventName: 'push',
        deliveryId: d2,
        ownAppId,
        rawBody: encodeUtf8Strict(
          JSON.stringify({
            ref: 'refs/heads/main',
            after: headSha,
            forced: false,
            installation: { id: 9001 },
            repository: { full_name: 'acme-corp/billing-api', default_branch: 'main' },
            commits: [{ added: [], modified: ['README.md'], removed: [] }],
            head_commit: { added: [], modified: ['.github/reviewlatch.json'], removed: [] },
          }),
        ),
      }).kind,
    ).toBe('fanout_default_branch_policy');

    const plan = planWebhookDeliveryRecovery({
      deliveries: [{ id: 99, guid: d1, statusCode: 413, deliveredAtMs: 1_000, redelivery: false }],
      knownOutboxGuids: new Set(),
      nowMs: 2_000,
    });
    expect(plan.redeliverDeliveryIds).toEqual([]);
    expect(plan.permanentFailureAlerts.map((a) => a.guid)).toEqual([d1]);

    // pull_request opened 若缺少 repository.default_branch，須 fail closed 觸發 stacked-PR repo_fanout。
    const missingDefaultRes = classifyGitHubWebhook({
      eventName: 'pull_request',
      deliveryId: d2,
      ownAppId,
      rawBody: encodeUtf8Strict(
        JSON.stringify({
          action: 'opened',
          installation: { id: 9001 },
          repository: { full_name: 'acme-corp/billing-api' },
          pull_request: {
            number: 12,
            head: { sha: headSha, repo: { id: 100 } },
            base: { ref: 'feat/parent', repo: { id: 100 } },
          },
          sender: { login: 'alice' },
        }),
      ),
    });
    expect(missingDefaultRes.kind).toBe('enqueue_dirty');
    if (missingDefaultRes.kind === 'enqueue_dirty') {
      expect(missingDefaultRes.target.triggerRepoFanout).toBe(true);
    }
  });
});
