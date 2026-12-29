// 檔案用途：實作零 I/O 的 GitHub App Webhook 簽章驗證、事件分類、持久化 Dirty Outbox 預讀失效狀態機、雙階段圍欄（Two-Phase Fencing）與失敗投遞補發規劃器；所在層：配接器純狀態機層（不匯入至 src/index.ts 或 src/cli.ts）；主要關聯：docs/rfc-github-app-server-gate.md、src/adapters/contract.ts、src/model.ts。
// Phase 2a 純核心模組：不引入任何 node:*、Bun.*、process.*、網路或時鐘 I/O；執行期 HTTP 伺服器可透過 cryptoHooks 注入原生 node:crypto createHmac / timingSafeEqual 以消除 JS JIT 時序差異。
import {
  ASCII_LOGIN_RE,
  hasInvisibleChars,
  InputError,
  integer,
  isPlainObject,
} from '../model.ts';
import { validateRepositoryPath } from './contract.ts';

export const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;
export const HARD_MAX_WEBHOOK_BODY_BYTES = 25 * 1024 * 1024;
export const MIN_WEBHOOK_SECRET_BYTES = 16;
export const DEFAULT_DELIVERY_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_SEEN_DELIVERY_CAPACITY = 65_536;

const DELIVERY_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const GIT_SHA40_RE = /^[0-9a-fA-F]{40}$/;
const SIGNATURE_256_HEADER_RE = /^sha256=([0-9a-f]{64})$/;
const MERGE_GROUP_HEAD_REF_PR_RE = /^(?:refs\/heads\/)?gh-readonly-queue\/.+\/pr-([1-9]\d*)-([0-9a-fA-F]{7,64})$/;
const POLICY_PATHS = new Set(['reviewlatch.json', '.github/reviewlatch.json']);
const PERMANENT_DELIVERY_HTTP_CODES = new Set([400, 401, 403, 404, 410, 413, 422]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

export type WebhookCryptoHooks = {
  readonly hmacSha256?: (secret: Uint8Array, message: Uint8Array) => Uint8Array;
  readonly timingSafeEqual?: (a: Uint8Array, b: Uint8Array) => boolean;
};

export type VerifyWebhookSignatureOptions = {
  readonly secret: string | Uint8Array;
  readonly rawBody: Uint8Array;
  readonly signature256Header: unknown;
  readonly deliveryIdHeader: unknown;
  readonly maxBodyBytes?: number;
  readonly minSecretBytes?: number;
  readonly cryptoHooks?: WebhookCryptoHooks;
};

export type WebhookVerificationResult =
  | {
      readonly ok: true;
      readonly deliveryId: string;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 413 | 500;
      readonly code:
        | 'invalid_secret_config'
        | 'missing_or_invalid_delivery_id'
        | 'payload_too_large'
        | 'missing_or_malformed_signature'
        | 'signature_mismatch';
    };

export type DirtyTargetKind = 'pull_request_head' | 'commit_head' | 'merge_group';

export type ActiveMergeGroupMapping = {
  readonly repository: string;
  readonly installationId: number;
  readonly headSha: string;
  readonly prNumbers: readonly number[];
  readonly baseBranch: string | null;
  readonly expectedBaseSha?: string | null;
  readonly expectedBaseShaPrefix?: string | null;
  readonly pinnedPrShas?: Readonly<Record<number, string>>;
  readonly pendingCheckRunId?: number | null;
  readonly updatedAtMs: number;
};

export function makeMergeGroupMappingKey(repository: string, headSha: string): string {
  return `${repository.toLowerCase()}:${headSha.toLowerCase()}`;
}

export type DirtyTargetDescriptor = {
  readonly targetKind: DirtyTargetKind;
  readonly installationId: number;
  readonly repository: string;
  readonly headSha: string;
  readonly prNumbers: readonly number[];
  readonly expectedBaseSha?: string | null;
  readonly expectedBaseShaPrefix?: string | null;
  readonly pinnedPrShas?: Readonly<Record<number, string>>;
  readonly supersededHeadSha: string | null;
  readonly baseBranch: string | null;
  readonly actorLogin: string | null;
  readonly isFork: boolean;
  readonly triggerRepoFanout?: boolean;
};

export type WebhookClassification =
  | {
      readonly kind: 'enqueue_dirty';
      readonly deliveryId: string;
      readonly eventName: string;
      readonly target: DirtyTargetDescriptor;
    }
  | {
      readonly kind: 'destroy_merge_group';
      readonly deliveryId: string;
      readonly eventName: 'merge_group';
      readonly installationId: number;
      readonly repository: string;
      readonly headSha: string;
    }
  | {
      readonly kind: 'enqueue_pr_lookup';
      readonly deliveryId: string;
      readonly eventName: 'issue_comment';
      readonly installationId: number;
      readonly repository: string;
      readonly prNumber: number;
      readonly actorLogin: string | null;
    }
  | {
      readonly kind: 'fanout_default_branch_policy';
      readonly deliveryId: string;
      readonly eventName: 'push';
      readonly installationId: number;
      readonly repository: string;
      readonly defaultBranch: string;
      readonly afterSha: string;
      readonly forced: boolean;
    }
  | {
      readonly kind: 'fanout_dependent_prs';
      readonly deliveryId: string;
      readonly eventName: 'pull_request';
      readonly installationId: number;
      readonly repository: string;
      readonly changedPrNumber: number;
    }
  | {
      readonly kind: 'ignore';
      readonly deliveryId: string;
      readonly eventName: string;
      readonly reason:
        | 'ping'
        | 'self_app_event'
        | 'non_pr_issue_comment'
        | 'non_default_branch_push'
        | 'non_policy_default_branch_push'
        | 'non_evaluation_action'
        | 'unsupported_event';
    };

export type InstallationRateLimitSnapshot = {
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtMs: number;
  readonly reservedInvalidationFloorRatio?: number;
  readonly minReservedInvalidationRequests?: number;
};

export type OutboxRetryPolicy = {
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxSnapshotRetries: number;
  readonly alertAfterInvalidationFailures: number;
  readonly forkReadCooldownMs: number;
  readonly jitterRatio?: number;
};

export const DEFAULT_OUTBOX_RETRY_POLICY: OutboxRetryPolicy = {
  baseBackoffMs: 1_000,
  maxBackoffMs: 60_000,
  maxSnapshotRetries: 3,
  alertAfterInvalidationFailures: 3,
  forkReadCooldownMs: 5_000,
  jitterRatio: 0,
};

export type LeaseFenceToken = {
  readonly workerId: string;
  readonly leaseEpoch: number;
  readonly fenceSeq: number;
  readonly claimedDirtySeq: number;
};

export type CompletedCheckFenceToken = LeaseFenceToken & {
  readonly checkRunId: number;
  readonly snapshotSeq: number;
};

export type OutboxTargetState = {
  readonly installationId: number;
  readonly repository: string;
  readonly headSha: string;
  readonly targetKind: DirtyTargetKind;
  readonly prNumbers: readonly number[];
  readonly expectedBaseSha?: string | null;
  readonly expectedBaseShaPrefix?: string | null;
  readonly pinnedPrShas?: Readonly<Record<number, string>>;
  readonly dirtySeq: number;
  readonly lastCompletedSeq: number;
  readonly lastCompletedConclusion: 'success' | 'failure' | null;
  readonly needsInvalidation: boolean;
  readonly activeInProgressCheckRunId: number | null;
  readonly activeInProgressSeq: number | null;
  readonly status: 'dirty' | 'leased' | 'clean';
  readonly leaseOwner: string | null;
  readonly leaseExpiresAtMs: number;
  readonly leaseEpoch: number;
  readonly fenceSeq: number;
  readonly invalidationFailures: number;
  readonly snapshotFailures: number;
  readonly invalidationEligibleAtMs: number;
  readonly snapshotReadEligibleAtMs: number;
  readonly operatorAlertRequired: boolean;
  readonly seenDeliveryIds: readonly string[];
  readonly seenDeliveries?: Readonly<Record<string, number>>;
};

export type UpsertDirtyInput = {
  readonly deliveryId: string;
  readonly target: DirtyTargetDescriptor;
  readonly nowMs: number;
  readonly retryPolicy?: OutboxRetryPolicy;
  readonly deliveryRetentionMs?: number;
  readonly maxSeenDeliveries?: number;
};

export type UpsertDirtyResult = {
  readonly state: OutboxTargetState;
  readonly duplicateDelivery: boolean;
};

export type ClaimLeaseOutcome =
  | {
      readonly kind: 'claimed_for_invalidation';
      readonly state: OutboxTargetState;
      readonly fence: LeaseFenceToken;
    }
  | {
      readonly kind: 'claimed_for_snapshot_read';
      readonly state: OutboxTargetState;
      readonly fence: CompletedCheckFenceToken;
    }
  | {
      readonly kind: 'deferred';
      readonly state: OutboxTargetState;
      readonly reason: 'already_clean' | 'lease_active' | 'backoff_pending' | 'read_throttled' | 'rate_limit_headroom_reserved';
      readonly retryAtMs: number;
    };

export type InvalidatingPostResult =
  | { readonly ok: true; readonly checkRunId: number }
  | { readonly ok: false; readonly httpStatus: number | null };

export type PostInvalidationTransition =
  | {
      readonly kind: 'proceed_to_snapshot_read';
      readonly state: OutboxTargetState;
      readonly fence: CompletedCheckFenceToken;
    }
  | {
      readonly kind: 'invalidation_landed_defer_snapshot_read';
      readonly state: OutboxTargetState;
      readonly checkRunId: number;
      readonly retryAtMs: number;
      readonly reason: 'read_throttled' | 'rate_limit_headroom_reserved';
    }
  | {
      readonly kind: 'retry_invalidation_unbounded';
      readonly state: OutboxTargetState;
      readonly retryAtMs: number;
      readonly operatorAlertRequired: boolean;
    }
  | {
      readonly kind: 'abort_stale_lease';
      readonly state: OutboxTargetState;
    };

export type WorkerEvaluationOutcome =
  | { readonly kind: 'evaluated'; readonly ready: boolean }
  | { readonly kind: 'transient_read_error'; readonly errorCode: string }
  | { readonly kind: 'invalid_policy'; readonly errorCode: string };

export type CompletionTransition =
  | {
      readonly kind: 'patch_check_run';
      readonly state: OutboxTargetState;
      readonly checkRunId: number;
      readonly conclusion: 'success' | 'failure';
      readonly reason: 'evaluated_ready' | 'evaluated_blocked' | 'invalid_policy' | 'snapshot_retries_exhausted';
    }
  | {
      readonly kind: 'retry_snapshot_read';
      readonly state: OutboxTargetState;
      readonly checkRunId: number;
      readonly retryAtMs: number;
    }
  | {
      readonly kind: 'requeue_dirty_advanced';
      readonly state: OutboxTargetState;
    }
  | {
      readonly kind: 'abort_stale_lease';
      readonly state: OutboxTargetState;
    };

export type AppHookDeliveryAttemptRecord = {
  readonly id: number;
  readonly guid: string;
  readonly deliveredAtMs: number;
  readonly statusCode: number | null;
  readonly redelivery: boolean;
};

export type PlanDeliveryRecoveryOptions = {
  readonly deliveries: readonly AppHookDeliveryAttemptRecord[];
  readonly knownOutboxGuids: ReadonlySet<string>;
  readonly nowMs: number;
  readonly retentionWindowMs?: number;
  readonly maxAttemptsPerGuid?: number;
  readonly maxRedeliveriesPerSweep?: number;
};

export type DeliveryRecoveryPlan = {
  readonly redeliverDeliveryIds: readonly number[];
  readonly permanentFailureAlerts: readonly {
    readonly guid: string;
    readonly latestDeliveryId: number;
    readonly statusCode: number;
  }[];
  readonly exhaustedGuids: readonly string[];
  readonly skippedDeliveredGuids: readonly string[];
};

function rotr32(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

// 純 UTF-8 編碼器：拒絕孤立 UTF-16 surrogate，避免不同執行環境悄悄替換為 U+FFFD 後產生不一致的簽章雜湊。
export function encodeUtf8Strict(input: string, field = 'utf8'): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new InputError(field);
      }
      const cp = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new InputError(field);
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return Uint8Array.from(bytes);
}

// 純嚴格 UTF-8 解碼器：拒絕非最短編碼、截斷序列、surrogate 區段與 > U+10FFFF，遇損毀位元組直接 fail closed。
export function decodeUtf8Strict(bytes: Uint8Array, field = 'rawBody'): string {
  const chunks: string[] = [];
  let codeUnits: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    let cp = 0;
    if (b0 < 0x80) {
      cp = b0;
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= bytes.length) throw new InputError(field);
      const b1 = bytes[i + 1] ?? 0;
      if ((b1 & 0xc0) !== 0x80) throw new InputError(field);
      cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= bytes.length) throw new InputError(field);
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) throw new InputError(field);
      if (b0 === 0xe0 && b1 < 0xa0) throw new InputError(field);
      if (b0 === 0xed && b1 >= 0xa0) throw new InputError(field);
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= bytes.length) throw new InputError(field);
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      const b3 = bytes[i + 3] ?? 0;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) throw new InputError(field);
      if (b0 === 0xf0 && b1 < 0x90) throw new InputError(field);
      if (b0 === 0xf4 && b1 >= 0x90) throw new InputError(field);
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      i += 4;
    } else {
      throw new InputError(field);
    }

    if (cp <= 0xffff) {
      codeUnits.push(cp);
    } else {
      const offset = cp - 0x10000;
      codeUnits.push(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    }
    if (codeUnits.length >= 4096) {
      chunks.push(String.fromCharCode(...codeUnits));
      codeUnits = [];
    }
  }
  if (codeUnits.length > 0) {
    chunks.push(String.fromCharCode(...codeUnits));
  }
  return chunks.join('');
}

// 純 FIPS 180-4 SHA-256 實作：使用高低 32-bit 分離寫入總位元長度，避免大型 payload 發生 32-bit 位移溢位。
export function sha256Bytes(message: Uint8Array): Uint8Array {
  const len = message.length;
  const rem = (len + 9) % 64;
  const padZeroBytes = rem === 0 ? 0 : 64 - rem;
  const totalLen = len + 1 + padZeroBytes + 8;
  const padded = new Uint8Array(totalLen);
  padded.set(message, 0);
  padded[len] = 0x80;

  const highBits = Math.floor(len / 0x20000000) >>> 0;
  const lowBits = (len << 3) >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, highBits, false);
  view.setUint32(totalLen - 4, lowBits, false);

  let h0 = SHA256_H0[0] ?? 0;
  let h1 = SHA256_H0[1] ?? 0;
  let h2 = SHA256_H0[2] ?? 0;
  let h3 = SHA256_H0[3] ?? 0;
  let h4 = SHA256_H0[4] ?? 0;
  let h5 = SHA256_H0[5] ?? 0;
  let h6 = SHA256_H0[6] ?? 0;
  let h7 = SHA256_H0[7] ?? 0;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let t = 0; t < 16; t++) {
      w[t] = view.getUint32(offset + t * 4, false);
    }
    for (let t = 16; t < 64; t++) {
      const w15 = w[t - 15] ?? 0;
      const w2 = w[t - 2] ?? 0;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[t] = (((w[t - 16] ?? 0) + s0) + ((w[t - 7] ?? 0) + s1)) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let t = 0; t < 64; t++) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[t] ?? 0) + (w[t] ?? 0)) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

// 純 RFC 2104 HMAC-SHA256 實作（零外部相依）。
export function hmacSha256Bytes(secret: Uint8Array, message: Uint8Array): Uint8Array {
  const normalizedKey = secret.length > 64 ? sha256Bytes(secret) : secret;
  const keyBlock = new Uint8Array(64);
  keyBlock.set(normalizedKey, 0);

  const inner = new Uint8Array(64 + message.length);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    const k = keyBlock[i] ?? 0;
    inner[i] = k ^ 0x36;
    outer[i] = k ^ 0x5c;
  }
  inner.set(message, 64);
  const innerDigest = sha256Bytes(inner);
  outer.set(innerDigest, 64);
  return sha256Bytes(outer);
}

// 無提前分支的固定長度位元組比對；Phase 3 HTTP 配接器應另外透過 cryptoHooks.timingSafeEqual 傳入原生 C++ timingSafeEqual。
export function branchlessBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function decodeHex64ToBytes(hex64: string): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const hi = Number.parseInt(hex64.slice(i * 2, i * 2 + 2), 16);
    out[i] = hi;
  }
  return out;
}

export function verifyGitHubWebhookSignature(
  options: VerifyWebhookSignatureOptions,
): WebhookVerificationResult {
  const minSecretBytes = options.minSecretBytes ?? MIN_WEBHOOK_SECRET_BYTES;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_WEBHOOK_BODY_BYTES;
  if (
    !Number.isSafeInteger(minSecretBytes)
    || minSecretBytes < 1
    || !Number.isSafeInteger(maxBodyBytes)
    || maxBodyBytes < 1
    || maxBodyBytes > HARD_MAX_WEBHOOK_BODY_BYTES
  ) {
    return { ok: false, status: 500, code: 'invalid_secret_config' };
  }

  let secretBytes: Uint8Array;
  if (typeof options.secret === 'string') {
    if (options.secret.trim().length === 0) {
      return { ok: false, status: 500, code: 'invalid_secret_config' };
    }
    try {
      secretBytes = encodeUtf8Strict(options.secret, 'webhookSecret');
    } catch {
      return { ok: false, status: 500, code: 'invalid_secret_config' };
    }
  } else if (options.secret instanceof Uint8Array) {
    secretBytes = options.secret;
  } else {
    return { ok: false, status: 500, code: 'invalid_secret_config' };
  }

  if (secretBytes.byteLength < minSecretBytes) {
    return { ok: false, status: 500, code: 'invalid_secret_config' };
  }

  // 先攔截超大 payload，再驗證 HMAC-SHA256 簽章；簽章通過後才檢查 X-GitHub-Delivery，確保未授權探測永遠回傳 401 而非 400。
  if (!(options.rawBody instanceof Uint8Array) || options.rawBody.byteLength > maxBodyBytes) {
    return { ok: false, status: 413, code: 'payload_too_large' };
  }

  if (typeof options.signature256Header !== 'string') {
    return { ok: false, status: 401, code: 'missing_or_malformed_signature' };
  }
  const sigMatch = SIGNATURE_256_HEADER_RE.exec(options.signature256Header);
  if (!sigMatch || sigMatch[1] === undefined) {
    return { ok: false, status: 401, code: 'missing_or_malformed_signature' };
  }

  const expectedDigest = decodeHex64ToBytes(sigMatch[1]);
  const computeHmac = options.cryptoHooks?.hmacSha256 ?? hmacSha256Bytes;
  const compareBytes = options.cryptoHooks?.timingSafeEqual ?? branchlessBytesEqual;
  const actualDigest = computeHmac(secretBytes, options.rawBody);
  if (!(actualDigest instanceof Uint8Array) || actualDigest.byteLength !== 32) {
    return { ok: false, status: 500, code: 'invalid_secret_config' };
  }
  if (!compareBytes(actualDigest, expectedDigest)) {
    return { ok: false, status: 401, code: 'signature_mismatch' };
  }

  if (
    typeof options.deliveryIdHeader !== 'string'
    || !DELIVERY_UUID_RE.test(options.deliveryIdHeader)
  ) {
    return { ok: false, status: 400, code: 'missing_or_invalid_delivery_id' };
  }
  const deliveryId = options.deliveryIdHeader.toLowerCase();

  return { ok: true, deliveryId };
}

function assertCleanEventName(value: unknown, field = 'eventName'): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 64
    || !/^[a-z][a-z0-9_]*$/.test(value)
  ) {
    throw new InputError(field);
  }
  return value;
}

function assertGitSha40(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length !== 40 || !GIT_SHA40_RE.test(value)) {
    throw new InputError(field);
  }
  return value.toLowerCase();
}

function parseOptionalActorLogin(payload: Record<string, unknown>): string | null {
  const sender = payload.sender;
  if (!isPlainObject(sender)) return null;
  const login = sender.login;
  if (typeof login !== 'string' || !ASCII_LOGIN_RE.test(login) || hasInvisibleChars(login)) {
    return null;
  }
  return login.toLowerCase();
}

function parseJsonNoProto(rawBody: Uint8Array): Record<string, unknown> {
  const text = decodeUtf8Strict(rawBody, 'webhookBody');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (key, val: unknown) => {
      if (key === '__proto__') {
        throw new InputError('webhookBody.__proto__');
      }
      return val;
    });
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError('webhookBody');
  }
  if (!isPlainObject(parsed)) {
    throw new InputError('webhookBody');
  }
  return parsed;
}

function extractPrNumbersArray(rawList: unknown, field: string): number[] {
  if (rawList === undefined) return [];
  if (!Array.isArray(rawList)) throw new InputError(field);
  const seen = new Set<number>();
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!isPlainObject(item)) throw new InputError(`${field}[${i}]`);
    seen.add(integer(item.number, `${field}[${i}].number`, 1));
  }
  return [...seen].sort((a, b) => a - b);
}

function commitRecordTouchesPolicyFile(commit: unknown): boolean {
  if (!isPlainObject(commit)) return true;
  for (const key of ['added', 'modified', 'removed'] as const) {
    const files = commit[key];
    if (!Array.isArray(files)) continue;
    for (const file of files) {
      if (typeof file === 'string' && POLICY_PATHS.has(file)) {
        return true;
      }
    }
  }
  return false;
}

function pushTouchesPolicyFile(commits: unknown, headCommit?: unknown): boolean {
  if (!Array.isArray(commits) || commits.length === 0 || commits.length >= 20) {
    // GitHub push webhook 最多只會帶回 20 筆 commits（超過時截斷且可能遺漏第 21 筆政策檔變更），採 fail-closed 觸發全開立 PR 重驗。
    return true;
  }
  for (const commit of commits) {
    if (commitRecordTouchesPolicyFile(commit)) {
      return true;
    }
  }
  if (headCommit !== undefined && headCommit !== null) {
    return commitRecordTouchesPolicyFile(headCommit);
  }
  return false;
}

// 將驗簽後的 GitHub Webhook 原始位元組分類為純「髒目標通知」，絕不採信 payload 內的 review / status 結論作為放行證據。
export function classifyGitHubWebhook(options: {
  readonly eventName: unknown;
  readonly deliveryId: string;
  readonly rawBody: Uint8Array;
  readonly ownAppId: number;
}): WebhookClassification {
  const ownAppId = integer(options.ownAppId, 'ownAppId', 1);
  if (!DELIVERY_UUID_RE.test(options.deliveryId)) {
    throw new InputError('deliveryId');
  }
  const deliveryId = options.deliveryId.toLowerCase();
  const eventName = assertCleanEventName(options.eventName, 'eventName');
  const payload = parseJsonNoProto(options.rawBody);

  if (eventName === 'ping') {
    return { kind: 'ignore', deliveryId, eventName, reason: 'ping' };
  }

  if (!isPlainObject(payload.installation)) {
    throw new InputError('webhookBody.installation');
  }
  const installationId = integer(payload.installation.id, 'webhookBody.installation.id', 1);

  if (!isPlainObject(payload.repository)) {
    throw new InputError('webhookBody.repository');
  }
  const repository = validateRepositoryPath(
    'github',
    payload.repository.full_name,
    'webhookBody.repository.full_name',
  );
  const actorLogin = parseOptionalActorLogin(payload);

  if (eventName === 'pull_request') {
    const action = typeof payload.action === 'string' ? payload.action : '';
    if (!isPlainObject(payload.pull_request)) {
      throw new InputError('webhookBody.pull_request');
    }
    const pr = payload.pull_request;
    const prNumber = integer(pr.number ?? payload.number, 'webhookBody.pull_request.number', 1);
    if (action === 'closed') {
      // PR 關閉或合併時可能影響依賴它的同倉庫開立 PR，觸發依賴扇出重驗。
      return {
        kind: 'fanout_dependent_prs',
        deliveryId,
        eventName: 'pull_request',
        installationId,
        repository,
        changedPrNumber: prNumber,
      };
    }
    if (!isPlainObject(pr.head) || !isPlainObject(pr.base)) {
      throw new InputError('webhookBody.pull_request.head');
    }
    const headSha = assertGitSha40(pr.head.sha, 'webhookBody.pull_request.head.sha');
    const baseBranch = typeof pr.base.ref === 'string' && pr.base.ref.length > 0 ? pr.base.ref : null;
    const headRepoId = isPlainObject(pr.head.repo) && typeof pr.head.repo.id === 'number' ? pr.head.repo.id : null;
    const baseRepoId = isPlainObject(pr.base.repo) && typeof pr.base.repo.id === 'number' ? pr.base.repo.id : null;
    const isFork = headRepoId === null || baseRepoId === null || headRepoId !== baseRepoId;
    const supersededHeadSha =
      action === 'synchronize' && typeof payload.before === 'string' && payload.before.length === 40 && GIT_SHA40_RE.test(payload.before)
        ? payload.before.toLowerCase()
        : null;

    const defaultBranch =
      typeof payload.repository.default_branch === 'string' && payload.repository.default_branch.length > 0
        ? payload.repository.default_branch
        : null;
    const hasBaseChange = isPlainObject(payload.changes) && Object.hasOwn(payload.changes, 'base');
    // 堆疊 PR 開啟、重開或改動目標分支時，可能阻擋父 PR 與其活躍 merge_group，必須同步觸發 repo_fanout 重驗；
    // opened / reopened 若缺少 repository.default_branch 或 base.ref，亦須 fail closed 觸發 fanout。
    const triggersDependentFanout =
      (action === 'opened' || action === 'reopened' || action === 'edited')
      && (
        hasBaseChange
        || ((action === 'opened' || action === 'reopened') && (defaultBranch === null || baseBranch === null))
        || (defaultBranch !== null && baseBranch !== null && baseBranch !== defaultBranch)
      );

    return {
      kind: 'enqueue_dirty',
      deliveryId,
      eventName,
      target: {
        targetKind: 'pull_request_head',
        installationId,
        repository,
        headSha,
        prNumbers: [prNumber],
        supersededHeadSha,
        baseBranch,
        actorLogin,
        isFork,
        ...(triggersDependentFanout ? { triggerRepoFanout: true } : {}),
      },
    };
  }

  if (
    eventName === 'pull_request_review'
    || eventName === 'pull_request_review_comment'
    || eventName === 'pull_request_review_thread'
  ) {
    if (!isPlainObject(payload.pull_request) || !isPlainObject(payload.pull_request.head)) {
      throw new InputError('webhookBody.pull_request');
    }
    const pr = payload.pull_request;
    const prNumber = integer(pr.number, 'webhookBody.pull_request.number', 1);
    const headSha = assertGitSha40(pr.head.sha, 'webhookBody.pull_request.head.sha');
    const baseBranch =
      isPlainObject(pr.base) && typeof pr.base.ref === 'string' && pr.base.ref.length > 0
        ? pr.base.ref
        : null;
    const headRepoId = isPlainObject(pr.head.repo) && typeof pr.head.repo.id === 'number' ? pr.head.repo.id : null;
    const baseRepoId =
      isPlainObject(pr.base) && isPlainObject(pr.base.repo) && typeof pr.base.repo.id === 'number'
        ? pr.base.repo.id
        : null;
    // 若 head.repo 或 base.repo 缺漏（例如已刪除之 fork 倉庫回傳 null），一律 fail closed 視為跨倉庫 fork 啟用讀取冷卻保護。
    const isFork = headRepoId === null || baseRepoId === null || headRepoId !== baseRepoId;

    return {
      kind: 'enqueue_dirty',
      deliveryId,
      eventName,
      target: {
        targetKind: 'pull_request_head',
        installationId,
        repository,
        headSha,
        prNumbers: [prNumber],
        supersededHeadSha: null,
        baseBranch,
        actorLogin,
        isFork,
      },
    };
  }

  if (eventName === 'issue_comment') {
    if (!isPlainObject(payload.issue)) {
      throw new InputError('webhookBody.issue');
    }
    // GitHub issue_comment 同時涵蓋一般 Issue 與 PR 頂層留言（含 AI bot 頂層摘要），僅在具 pull_request 欄位時入列，並交由 worker 查詢最新 headSha。
    if (!isPlainObject(payload.issue.pull_request)) {
      return { kind: 'ignore', deliveryId, eventName, reason: 'non_pr_issue_comment' };
    }
    const prNumber = integer(payload.issue.number, 'webhookBody.issue.number', 1);
    return {
      kind: 'enqueue_pr_lookup',
      deliveryId,
      eventName: 'issue_comment',
      installationId,
      repository,
      prNumber,
      actorLogin,
    };
  }

  if (eventName === 'check_run' || eventName === 'check_suite') {
    const carrier = eventName === 'check_run' ? payload.check_run : payload.check_suite;
    if (!isPlainObject(carrier) || !isPlainObject(carrier.app)) {
      throw new InputError(`webhookBody.${eventName}`);
    }
    const sourceAppId = integer(carrier.app.id, `webhookBody.${eventName}.app.id`, 1);
    // 攔截自身簽發的 Check Run 事件，防止 POST in_progress / PATCH completed 造成無限自我重觸發迴圈。
    if (sourceAppId === ownAppId) {
      return { kind: 'ignore', deliveryId, eventName, reason: 'self_app_event' };
    }
    const headSha = assertGitSha40(carrier.head_sha, `webhookBody.${eventName}.head_sha`);
    const prNumbers = extractPrNumbersArray(carrier.pull_requests, `webhookBody.${eventName}.pull_requests`);
    return {
      kind: 'enqueue_dirty',
      deliveryId,
      eventName,
      target: {
        targetKind: 'commit_head',
        installationId,
        repository,
        headSha,
        prNumbers,
        supersededHeadSha: null,
        baseBranch: null,
        actorLogin,
        isFork: prNumbers.length === 0,
      },
    };
  }

  if (eventName === 'status') {
    const headSha = assertGitSha40(payload.sha, 'webhookBody.sha');
    return {
      kind: 'enqueue_dirty',
      deliveryId,
      eventName,
      target: {
        targetKind: 'commit_head',
        installationId,
        repository,
        headSha,
        prNumbers: [],
        supersededHeadSha: null,
        baseBranch: null,
        actorLogin,
        isFork: false,
      },
    };
  }

  if (eventName === 'merge_group') {
    const action = typeof payload.action === 'string' ? payload.action : '';
    if (action === 'destroyed') {
      if (!isPlainObject(payload.merge_group)) {
        throw new InputError('webhookBody.merge_group');
      }
      const headSha = assertGitSha40(payload.merge_group.head_sha, 'webhookBody.merge_group.head_sha');
      return {
        kind: 'destroy_merge_group',
        deliveryId,
        eventName: 'merge_group',
        installationId,
        repository,
        headSha,
      };
    }
    if (action !== 'checks_requested') {
      return { kind: 'ignore', deliveryId, eventName, reason: 'non_evaluation_action' };
    }
    if (!isPlainObject(payload.merge_group)) {
      throw new InputError('webhookBody.merge_group');
    }
    const headSha = assertGitSha40(payload.merge_group.head_sha, 'webhookBody.merge_group.head_sha');
    // 真實 GitHub merge_group.head_ref 結尾雜湊為 base_sha（或其前綴），絕非 PR head.sha；優先驗證並儲存 base_sha。
    const baseSha = payload.merge_group.base_sha !== undefined
      ? assertGitSha40(payload.merge_group.base_sha, 'webhookBody.merge_group.base_sha')
      : null;
    const rawBaseRef = typeof payload.merge_group.base_ref === 'string' ? payload.merge_group.base_ref : '';
    const baseBranch = rawBaseRef.startsWith('refs/heads/')
      ? rawBaseRef.slice('refs/heads/'.length)
      : rawBaseRef || null;
    const rawHeadRef = typeof payload.merge_group.head_ref === 'string' ? payload.merge_group.head_ref : '';
    const headRefMatch = MERGE_GROUP_HEAD_REF_PR_RE.exec(rawHeadRef);
    const extractedPrs: number[] = [];
    const headRefBasePrefix =
      headRefMatch && headRefMatch[2] !== undefined ? headRefMatch[2].toLowerCase() : null;
    if (headRefMatch && headRefMatch[1] !== undefined) {
      const parsedPr = Number(headRefMatch[1]);
      if (Number.isSafeInteger(parsedPr) && parsedPr >= 1) {
        extractedPrs.push(parsedPr);
      }
    }
    if (headRefBasePrefix !== null && baseSha !== null && !baseSha.startsWith(headRefBasePrefix)) {
      // head_ref 結尾的 base 雜湊前綴與 payload.merge_group.base_sha 矛盾，直接 fail closed。
      throw new InputError('webhookBody.merge_group.head_ref');
    }
    return {
      kind: 'enqueue_dirty',
      deliveryId,
      eventName,
      target: {
        targetKind: 'merge_group',
        installationId,
        repository,
        headSha,
        prNumbers: extractedPrs,
        expectedBaseSha: baseSha,
        expectedBaseShaPrefix: baseSha ?? headRefBasePrefix,
        supersededHeadSha: null,
        baseBranch,
        actorLogin,
        isFork: false,
      },
    };
  }

  if (eventName === 'push') {
    const defaultBranch =
      typeof payload.repository.default_branch === 'string' && payload.repository.default_branch.length > 0
        ? payload.repository.default_branch
        : null;
    if (defaultBranch === null) {
      throw new InputError('webhookBody.repository.default_branch');
    }
    const ref = typeof payload.ref === 'string' ? payload.ref : '';
    if (ref !== `refs/heads/${defaultBranch}`) {
      return { kind: 'ignore', deliveryId, eventName, reason: 'non_default_branch_push' };
    }
    const forced = payload.forced === true;
    if (!forced && !pushTouchesPolicyFile(payload.commits, payload.head_commit)) {
      return { kind: 'ignore', deliveryId, eventName, reason: 'non_policy_default_branch_push' };
    }
    const afterSha = assertGitSha40(payload.after, 'webhookBody.after');
    return {
      kind: 'fanout_default_branch_policy',
      deliveryId,
      eventName: 'push',
      installationId,
      repository,
      defaultBranch,
      afterSha,
      forced,
    };
  }

  return { kind: 'ignore', deliveryId, eventName, reason: 'unsupported_event' };
}

// 保留安裝配額底線專供 POST in_progress / PATCH failure 失效寫入使用，防止外部 fork 洗流量耗盡配額後餓死其他 PR 的失效通知。
export function canSpendSnapshotReadQuota(quota: InstallationRateLimitSnapshot): boolean {
  const limit = integer(quota.limit, 'quota.limit', 1);
  const remaining = integer(quota.remaining, 'quota.remaining', 0);
  const ratio = quota.reservedInvalidationFloorRatio ?? 0.15;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio >= 1) {
    throw new InputError('quota.reservedInvalidationFloorRatio');
  }
  const minFloor = integer(quota.minReservedInvalidationRequests ?? 50, 'quota.minReservedInvalidationRequests', 1);
  const reservedFloor = Math.min(limit, Math.max(minFloor, Math.ceil(limit * ratio)));
  return remaining > reservedFloor;
}

function computeExponentialBackoffMs(
  failures: number,
  policy: OutboxRetryPolicy,
): number {
  const base = integer(policy.baseBackoffMs, 'retryPolicy.baseBackoffMs', 1);
  const max = integer(policy.maxBackoffMs, 'retryPolicy.maxBackoffMs', base);
  const jitter = policy.jitterRatio ?? 0;
  if (typeof jitter !== 'number' || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) {
    throw new InputError('retryPolicy.jitterRatio');
  }
  const exp = Math.min(20, Math.max(0, failures - 1));
  const raw = Math.min(max, base * (2 ** exp));
  return Math.min(max, Math.round(raw * (1 + jitter * 0.25)));
}

const BASE_SHA_PREFIX_RE = /^[0-9a-f]{7,64}$/i;

function normalizeExpectedBaseSha(raw: string | null | undefined, field: string): string | null {
  if (raw === undefined || raw === null) return null;
  return assertGitSha40(raw, field);
}

function normalizeExpectedBaseShaPrefix(raw: string | null | undefined, field: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !BASE_SHA_PREFIX_RE.test(raw)) {
    throw new InputError(field);
  }
  return raw.toLowerCase();
}

function mergeExpectedBasePair(
  prevBase: string | null | undefined,
  prevPrefix: string | null | undefined,
  nextBase: string | null | undefined,
  nextPrefix: string | null | undefined,
): { expectedBaseSha: string | null; expectedBaseShaPrefix: string | null } {
  const aBase = normalizeExpectedBaseSha(prevBase, 'target.expectedBaseSha');
  const bBase = normalizeExpectedBaseSha(nextBase, 'target.expectedBaseSha');
  if (aBase !== null && bBase !== null && aBase !== bBase) {
    throw new InputError('target.expectedBaseSha');
  }
  const mergedBase = aBase ?? bBase;
  const aPrefix = normalizeExpectedBaseShaPrefix(prevPrefix, 'target.expectedBaseShaPrefix');
  const bPrefix = normalizeExpectedBaseShaPrefix(nextPrefix, 'target.expectedBaseShaPrefix');
  let mergedPrefix = aPrefix ?? bPrefix;
  if (aPrefix !== null && bPrefix !== null) {
    if (!aPrefix.startsWith(bPrefix) && !bPrefix.startsWith(aPrefix)) {
      throw new InputError('target.expectedBaseShaPrefix');
    }
    mergedPrefix = aPrefix.length >= bPrefix.length ? aPrefix : bPrefix;
  }
  if (mergedBase !== null) {
    if (mergedPrefix !== null && !mergedBase.startsWith(mergedPrefix)) {
      throw new InputError('target.expectedBaseShaPrefix');
    }
    mergedPrefix = mergedBase;
  }
  return { expectedBaseSha: mergedBase, expectedBaseShaPrefix: mergedPrefix };
}

function mergePinnedPrShasRecord(
  existing: Readonly<Record<number, string>> | undefined,
  incoming: Readonly<Record<number, string>> | undefined,
): Record<number, string> | undefined {
  if (!existing && !incoming) return undefined;
  const out: Record<number, string> = {};
  let count = 0;
  // 既有已釘選的 PR HEAD SHA 保持不可變，防止後續事件覆寫而認證過期 merge_group 提交。
  for (const src of [existing, incoming]) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      const prNum = Number(k);
      if (Number.isSafeInteger(prNum) && prNum >= 1 && !Object.hasOwn(out, prNum)) {
        out[prNum] = assertGitSha40(v, `pinnedPrShas[${k}]`);
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function mergeSortedNumbers(existing: readonly number[], incoming: readonly number[]): number[] {
  const merged = new Set<number>(existing);
  for (const n of incoming) {
    merged.add(integer(n, 'prNumber', 1));
  }
  return [...merged].sort((a, b) => a - b);
}

// 寫入或合併持久化 Dirty Outbox 紀錄：重送相同 deliveryId 具備冪等性；預讀失效（invalidationEligibleAtMs）永不受 fork 讀取節流延遲。
export function upsertDirtyTarget(
  previous: OutboxTargetState | null,
  input: UpsertDirtyInput,
): UpsertDirtyResult {
  const nowMs = integer(input.nowMs, 'nowMs', 0);
  const retryPolicy = input.retryPolicy ?? DEFAULT_OUTBOX_RETRY_POLICY;
  const deliveryId = input.deliveryId.toLowerCase();
  if (!DELIVERY_UUID_RE.test(deliveryId)) {
    throw new InputError('deliveryId');
  }
  const target = input.target;
  const installationId = integer(target.installationId, 'target.installationId', 1);
  const repository = validateRepositoryPath('github', target.repository, 'target.repository');
  const headSha = assertGitSha40(target.headSha, 'target.headSha');

  const retentionMs = integer(
    input.deliveryRetentionMs ?? DEFAULT_DELIVERY_IDEMPOTENCY_TTL_MS,
    'deliveryRetentionMs',
    1_000,
  );
  const maxSeenDeliveries = integer(
    input.maxSeenDeliveries ?? DEFAULT_SEEN_DELIVERY_CAPACITY,
    'maxSeenDeliveries',
    1,
  );

  const activeDeliveries = new Map<string, number>();
  if (previous !== null) {
    if (
      previous.installationId !== installationId
      || previous.repository !== repository
      || previous.headSha !== headSha
    ) {
      throw new InputError('target.identityMismatch');
    }
    // 優先依據帶時間戳的 seenDeliveries 保留完整 24h 視窗並修剪逾時項目；若收到僅含 seenDeliveryIds 的舊快照則向下相容視為當前時間。
    if (isPlainObject(previous.seenDeliveries)) {
      for (const [rawId, rawTs] of Object.entries(previous.seenDeliveries)) {
        const normId = rawId.toLowerCase();
        const ts = integer(rawTs, 'seenDeliveries.timestamp', 0);
        if (nowMs - ts <= retentionMs) {
          activeDeliveries.set(normId, ts);
        }
      }
    } else {
      for (const rawId of previous.seenDeliveryIds) {
        activeDeliveries.set(rawId.toLowerCase(), nowMs);
      }
    }

    if (activeDeliveries.has(deliveryId)) {
      return { state: previous, duplicateDelivery: true };
    }
  }

  // 若 24 小時視窗內的活躍去重紀錄已達硬上限，絕不靜默驅逐尚未過期的 deliveryId，直接 fail closed 拒絕寫入。
  if (activeDeliveries.size >= maxSeenDeliveries) {
    throw new InputError('seenDeliveries.capacityExceeded');
  }
  activeDeliveries.set(deliveryId, nowMs);
  const nextDeliveryIds = [...activeDeliveries.keys()];
  const nextSeenDeliveries = Object.fromEntries(activeDeliveries);

  const readCooldown = target.isFork ? integer(retryPolicy.forkReadCooldownMs, 'retryPolicy.forkReadCooldownMs', 0) : 0;
  const nextReadEligible = Math.max(previous?.snapshotReadEligibleAtMs ?? 0, nowMs + readCooldown);

  if (previous === null) {
    const basePair = mergeExpectedBasePair(
      null,
      null,
      target.expectedBaseSha,
      target.expectedBaseShaPrefix,
    );
    const pinnedPrShas = mergePinnedPrShasRecord(undefined, target.pinnedPrShas);
    const includeBaseFields =
      target.targetKind === 'merge_group'
      || basePair.expectedBaseSha !== null
      || basePair.expectedBaseShaPrefix !== null;
    return {
      duplicateDelivery: false,
      state: {
        installationId,
        repository,
        headSha,
        targetKind: target.targetKind,
        prNumbers: mergeSortedNumbers([], target.prNumbers),
        ...(includeBaseFields ? basePair : {}),
        ...(pinnedPrShas ? { pinnedPrShas } : {}),
        dirtySeq: 1,
        lastCompletedSeq: 0,
        lastCompletedConclusion: null,
        needsInvalidation: true,
        activeInProgressCheckRunId: null,
        activeInProgressSeq: null,
        status: 'dirty',
        leaseOwner: null,
        leaseExpiresAtMs: 0,
        leaseEpoch: 0,
        fenceSeq: 0,
        invalidationFailures: 0,
        snapshotFailures: 0,
        invalidationEligibleAtMs: nowMs,
        snapshotReadEligibleAtMs: nextReadEligible,
        operatorAlertRequired: false,
        seenDeliveryIds: nextDeliveryIds,
        seenDeliveries: nextSeenDeliveries,
      },
    };
  }

  // 若先前沒有進行中的 in_progress Check Run（例如曾完成為 success），或先前租約已逾時失效，
  // 必須立刻設為 needsInvalidation = true 並作廢舊 checkRunId，迫使新世代建立全新 Check Run。
  const hadExpiredLease = previous.status === 'leased' && nowMs >= previous.leaseExpiresAtMs;
  const requiresFreshInvalidation =
    previous.needsInvalidation || previous.activeInProgressCheckRunId === null || hadExpiredLease;
  // 一旦紀錄屬於 merge_group，後續共用同一 headSha 的任何事件（含 commit_head 或誘餌 PR 的 pull_request_head）均不得降級 targetKind 或污染基準雜湊。
  const mergedTargetKind: DirtyTargetKind =
    previous.targetKind === 'merge_group' ? 'merge_group' : target.targetKind;
  const acceptIncomingMergeGroupMeta =
    previous.targetKind !== 'merge_group' || target.targetKind === 'merge_group';
  const mergedBasePair = mergeExpectedBasePair(
    previous.expectedBaseSha,
    previous.expectedBaseShaPrefix,
    acceptIncomingMergeGroupMeta ? target.expectedBaseSha : null,
    acceptIncomingMergeGroupMeta ? target.expectedBaseShaPrefix : null,
  );
  const mergedPinnedPrShas = mergePinnedPrShasRecord(
    previous.pinnedPrShas,
    acceptIncomingMergeGroupMeta ? target.pinnedPrShas : undefined,
  );
  const includeBaseFields =
    mergedTargetKind === 'merge_group'
    || mergedBasePair.expectedBaseSha !== null
    || mergedBasePair.expectedBaseShaPrefix !== null;

  return {
    duplicateDelivery: false,
    state: {
      ...previous,
      targetKind: mergedTargetKind,
      prNumbers: mergeSortedNumbers(previous.prNumbers, target.prNumbers),
      ...(includeBaseFields ? mergedBasePair : {}),
      ...(mergedPinnedPrShas ? { pinnedPrShas: mergedPinnedPrShas } : {}),
      dirtySeq: previous.dirtySeq + 1,
      needsInvalidation: requiresFreshInvalidation,
      activeInProgressCheckRunId: hadExpiredLease ? null : previous.activeInProgressCheckRunId,
      activeInProgressSeq: hadExpiredLease ? null : previous.activeInProgressSeq,
      status: previous.status === 'leased' && nowMs < previous.leaseExpiresAtMs ? 'leased' : 'dirty',
      leaseOwner: hadExpiredLease ? null : previous.leaseOwner,
      leaseExpiresAtMs: hadExpiredLease ? 0 : previous.leaseExpiresAtMs,
      // 保留累積的快照失敗次數，避免上游 API 故障期間新進 Webhook 反覆把退避與失敗計數歸零而阻礙停損告警。
      snapshotFailures: previous.snapshotFailures,
      invalidationEligibleAtMs: requiresFreshInvalidation
        ? Math.min(previous.invalidationEligibleAtMs, nowMs)
        : previous.invalidationEligibleAtMs,
      snapshotReadEligibleAtMs: nextReadEligible,
      seenDeliveryIds: nextDeliveryIds,
      seenDeliveries: nextSeenDeliveries,
    },
  };
}

// 取得單飛租約（Single-Flight Lease）：若尚待發送預讀 POST in_progress 失效通知，優先放行（不受快照讀取節流與配額底線阻擋）。
export function claimOutboxLease(options: {
  readonly state: OutboxTargetState;
  readonly workerId: string;
  readonly nowMs: number;
  readonly leaseTtlMs: number;
  readonly quota?: InstallationRateLimitSnapshot;
}): ClaimLeaseOutcome {
  const { state } = options;
  const nowMs = integer(options.nowMs, 'nowMs', 0);
  const leaseTtlMs = integer(options.leaseTtlMs, 'leaseTtlMs', 1_000);
  if (typeof options.workerId !== 'string' || options.workerId.trim().length === 0) {
    throw new InputError('workerId');
  }

  if (state.status === 'clean' && state.dirtySeq === state.lastCompletedSeq && !state.needsInvalidation) {
    return { kind: 'deferred', state, reason: 'already_clean', retryAtMs: nowMs };
  }

  if (state.status === 'leased' && nowMs < state.leaseExpiresAtMs) {
    return { kind: 'deferred', state, reason: 'lease_active', retryAtMs: state.leaseExpiresAtMs };
  }

  // 若由逾時過期的舊租約接手（status === 'leased' 或殘留 leaseOwner），禁止重用舊 Worker 的 activeInProgressCheckRunId，
  // 強制重發全新 POST in_progress Check Run，防止甦醒的舊 Worker 延遲送達 PATCH success 時覆寫最新檢查結論。
  const reclaimingExpiredLease = state.status === 'leased' || state.leaseOwner !== null;
  if (state.needsInvalidation || state.activeInProgressCheckRunId === null || reclaimingExpiredLease) {
    if (nowMs < state.invalidationEligibleAtMs) {
      return {
        kind: 'deferred',
        state,
        reason: 'backoff_pending',
        retryAtMs: state.invalidationEligibleAtMs,
      };
    }
    const nextEpoch = state.leaseEpoch + 1;
    const nextFence = state.fenceSeq + 1;
    const leasedState: OutboxTargetState = {
      ...state,
      needsInvalidation: true,
      activeInProgressCheckRunId: null,
      activeInProgressSeq: null,
      status: 'leased',
      leaseOwner: options.workerId,
      leaseExpiresAtMs: nowMs + leaseTtlMs,
      leaseEpoch: nextEpoch,
      fenceSeq: nextFence,
    };
    return {
      kind: 'claimed_for_invalidation',
      state: leasedState,
      fence: {
        workerId: options.workerId,
        leaseEpoch: nextEpoch,
        fenceSeq: nextFence,
        claimedDirtySeq: leasedState.dirtySeq,
      },
    };
  }

  // 此處代表 GitHub 上已經存在尚未完成的 in_progress Check Run（已阻擋合併），因此可安全執行 fork 節流與配額底線保護。
  if (nowMs < state.snapshotReadEligibleAtMs) {
    return {
      kind: 'deferred',
      state,
      reason: 'read_throttled',
      retryAtMs: state.snapshotReadEligibleAtMs,
    };
  }
  if (options.quota !== undefined && !canSpendSnapshotReadQuota(options.quota)) {
    return {
      kind: 'deferred',
      state,
      reason: 'rate_limit_headroom_reserved',
      retryAtMs: Math.max(nowMs + 1_000, options.quota.resetAtMs),
    };
  }

  const nextEpoch = state.leaseEpoch + 1;
  const nextFence = state.fenceSeq + 1;
  const leasedState: OutboxTargetState = {
    ...state,
    status: 'leased',
    leaseOwner: options.workerId,
    leaseExpiresAtMs: nowMs + leaseTtlMs,
    leaseEpoch: nextEpoch,
    fenceSeq: nextFence,
  };
  return {
    kind: 'claimed_for_snapshot_read',
    state: leasedState,
    fence: {
      workerId: options.workerId,
      leaseEpoch: nextEpoch,
      fenceSeq: nextFence,
      claimedDirtySeq: leasedState.dirtySeq,
      checkRunId: state.activeInProgressCheckRunId,
      snapshotSeq: leasedState.dirtySeq,
    },
  };
}

// 記錄預讀 POST /check-runs (in_progress) 結果：若 POST 失敗，絕不丟棄或結案紀錄，無上限指數退避重試並於達門檻時觸發告警。
export function recordInvalidatingPostResult(options: {
  readonly state: OutboxTargetState;
  readonly fence: LeaseFenceToken;
  readonly postResult: InvalidatingPostResult;
  readonly nowMs: number;
  readonly retryPolicy?: OutboxRetryPolicy;
  readonly quota?: InstallationRateLimitSnapshot;
}): PostInvalidationTransition {
  const { state, fence } = options;
  const nowMs = integer(options.nowMs, 'nowMs', 0);
  const retryPolicy = options.retryPolicy ?? DEFAULT_OUTBOX_RETRY_POLICY;

  if (
    state.status !== 'leased'
    || state.leaseEpoch !== fence.leaseEpoch
    || state.fenceSeq !== fence.fenceSeq
    || state.leaseOwner !== fence.workerId
    || nowMs >= state.leaseExpiresAtMs
  ) {
    return { kind: 'abort_stale_lease', state };
  }

  if (!options.postResult.ok) {
    const failures = state.invalidationFailures + 1;
    const backoffMs = computeExponentialBackoffMs(failures, retryPolicy);
    const retryAtMs = nowMs + backoffMs;
    const alertThreshold = integer(
      retryPolicy.alertAfterInvalidationFailures,
      'retryPolicy.alertAfterInvalidationFailures',
      1,
    );
    const operatorAlertRequired = state.operatorAlertRequired || failures >= alertThreshold;
    const nextState: OutboxTargetState = {
      ...state,
      needsInvalidation: true,
      status: 'dirty',
      leaseOwner: null,
      leaseExpiresAtMs: 0,
      invalidationFailures: failures,
      invalidationEligibleAtMs: retryAtMs,
      operatorAlertRequired,
    };
    return {
      kind: 'retry_invalidation_unbounded',
      state: nextState,
      retryAtMs,
      operatorAlertRequired,
    };
  }

  const checkRunId = integer(options.postResult.checkRunId, 'postResult.checkRunId', 1);

  // POST in_progress 已在 GitHub 落地生效（舊的 success 已被覆蓋），接下來若處於 fork 節流或配額保留底線，可先釋放租約延後快照讀取。
  if (nowMs < state.snapshotReadEligibleAtMs) {
    const deferredState: OutboxTargetState = {
      ...state,
      needsInvalidation: false,
      activeInProgressCheckRunId: checkRunId,
      activeInProgressSeq: state.dirtySeq,
      status: 'dirty',
      leaseOwner: null,
      leaseExpiresAtMs: 0,
      invalidationFailures: 0,
      operatorAlertRequired: false,
    };
    return {
      kind: 'invalidation_landed_defer_snapshot_read',
      state: deferredState,
      checkRunId,
      retryAtMs: state.snapshotReadEligibleAtMs,
      reason: 'read_throttled',
    };
  }

  if (options.quota !== undefined && !canSpendSnapshotReadQuota(options.quota)) {
    const retryAtMs = Math.max(nowMs + 1_000, options.quota.resetAtMs);
    const deferredState: OutboxTargetState = {
      ...state,
      needsInvalidation: false,
      activeInProgressCheckRunId: checkRunId,
      activeInProgressSeq: state.dirtySeq,
      status: 'dirty',
      leaseOwner: null,
      leaseExpiresAtMs: 0,
      invalidationFailures: 0,
      snapshotReadEligibleAtMs: retryAtMs,
      operatorAlertRequired: false,
    };
    return {
      kind: 'invalidation_landed_defer_snapshot_read',
      state: deferredState,
      checkRunId,
      retryAtMs,
      reason: 'rate_limit_headroom_reserved',
    };
  }

  const nextFenceSeq = state.fenceSeq + 1;
  const activeState: OutboxTargetState = {
    ...state,
    needsInvalidation: false,
    activeInProgressCheckRunId: checkRunId,
    activeInProgressSeq: state.dirtySeq,
    fenceSeq: nextFenceSeq,
    invalidationFailures: 0,
    operatorAlertRequired: false,
  };
  return {
    kind: 'proceed_to_snapshot_read',
    state: activeState,
    fence: {
      workerId: fence.workerId,
      leaseEpoch: activeState.leaseEpoch,
      fenceSeq: nextFenceSeq,
      claimedDirtySeq: activeState.dirtySeq,
      checkRunId,
      snapshotSeq: activeState.dirtySeq,
    },
  };
}

// 雙階段圍欄完成檢查：於發送 PATCH /check-runs/{id} 前原子驗證租約世代、checkRunId 與 dirtySeq，杜絕殭屍 worker 以過期 success 覆寫新結果。
export function prepareFencedCompletion(options: {
  readonly state: OutboxTargetState;
  readonly fence: CompletedCheckFenceToken;
  readonly outcome: WorkerEvaluationOutcome;
  readonly nowMs: number;
  readonly retryPolicy?: OutboxRetryPolicy;
}): CompletionTransition {
  const { state, fence, outcome } = options;
  const nowMs = integer(options.nowMs, 'nowMs', 0);
  const retryPolicy = options.retryPolicy ?? DEFAULT_OUTBOX_RETRY_POLICY;

  if (
    state.status !== 'leased'
    || state.leaseOwner !== fence.workerId
    || state.leaseEpoch !== fence.leaseEpoch
    || state.fenceSeq !== fence.fenceSeq
    || state.activeInProgressCheckRunId !== fence.checkRunId
    || nowMs >= state.leaseExpiresAtMs
  ) {
    return { kind: 'abort_stale_lease', state };
  }

  // 快照讀取期間若有新事件推進 dirtySeq，禁止寫入過期結論，直接釋放租約並要求重新讀取最新快照；同時保留既有 snapshotFailures，避免 API 故障期間插隊事件重設退避計數而繞過 maxSnapshotRetries 停損。
  if (state.dirtySeq !== fence.snapshotSeq) {
    const requeuedState: OutboxTargetState = {
      ...state,
      status: 'dirty',
      leaseOwner: null,
      leaseExpiresAtMs: 0,
      snapshotFailures: state.snapshotFailures,
      snapshotReadEligibleAtMs: Math.max(state.snapshotReadEligibleAtMs, nowMs),
    };
    return { kind: 'requeue_dirty_advanced', state: requeuedState };
  }

  if (outcome.kind === 'transient_read_error') {
    const failures = state.snapshotFailures + 1;
    const maxRetries = integer(retryPolicy.maxSnapshotRetries, 'retryPolicy.maxSnapshotRetries', 1);
    if (failures <= maxRetries) {
      const retryAtMs = nowMs + computeExponentialBackoffMs(failures, retryPolicy);
      const retryState: OutboxTargetState = {
        ...state,
        status: 'dirty',
        leaseOwner: null,
        leaseExpiresAtMs: 0,
        snapshotFailures: failures,
        snapshotReadEligibleAtMs: Math.max(state.snapshotReadEligibleAtMs, retryAtMs),
      };
      return {
        kind: 'retry_snapshot_read',
        state: retryState,
        checkRunId: fence.checkRunId,
        retryAtMs,
      };
    }

    const failedState: OutboxTargetState = {
      ...state,
      lastCompletedSeq: fence.snapshotSeq,
      lastCompletedConclusion: 'failure',
      needsInvalidation: false,
      activeInProgressCheckRunId: null,
      activeInProgressSeq: null,
      status: 'clean',
      leaseOwner: null,
      leaseExpiresAtMs: 0,
      snapshotFailures: failures,
    };
    return {
      kind: 'patch_check_run',
      state: failedState,
      checkRunId: fence.checkRunId,
      conclusion: 'failure',
      reason: 'snapshot_retries_exhausted',
    };
  }

  const conclusion = outcome.kind === 'evaluated' && outcome.ready ? 'success' : 'failure';
  const reason =
    outcome.kind === 'invalid_policy'
      ? 'invalid_policy'
      : outcome.ready
        ? 'evaluated_ready'
        : 'evaluated_blocked';

  const completedState: OutboxTargetState = {
    ...state,
    lastCompletedSeq: fence.snapshotSeq,
    lastCompletedConclusion: conclusion,
    needsInvalidation: false,
    activeInProgressCheckRunId: null,
    activeInProgressSeq: null,
    status: 'clean',
    leaseOwner: null,
    leaseExpiresAtMs: 0,
    snapshotFailures: 0,
  };
  return {
    kind: 'patch_check_run',
    state: completedState,
    checkRunId: fence.checkRunId,
    conclusion,
    reason,
  };
}

// App Webhook 投遞補發規劃器：依 guid 去重、略過已成功（2xx）或已在 outbox 內的事件、阻擋永久性 4xx 錯誤風暴並限制每筆 guid 最大重送次數。
export function planWebhookDeliveryRecovery(
  options: PlanDeliveryRecoveryOptions,
): DeliveryRecoveryPlan {
  const nowMs = integer(options.nowMs, 'nowMs', 0);
  const retentionWindowMs = integer(
    options.retentionWindowMs ?? 72 * 60 * 60 * 1_000,
    'retentionWindowMs',
    1_000,
  );
  const maxAttemptsPerGuid = integer(options.maxAttemptsPerGuid ?? 3, 'maxAttemptsPerGuid', 1);
  const maxRedeliveriesPerSweep = integer(
    options.maxRedeliveriesPerSweep ?? 50,
    'maxRedeliveriesPerSweep',
    1,
  );

  const grouped = new Map<string, AppHookDeliveryAttemptRecord[]>();
  for (let i = 0; i < options.deliveries.length; i++) {
    const entry = options.deliveries[i];
    if (entry === undefined || !isPlainObject(entry)) {
      throw new InputError(`deliveries[${i}]`);
    }
    const id = integer(entry.id, `deliveries[${i}].id`, 1);
    const deliveredAtMs = integer(entry.deliveredAtMs, `deliveries[${i}].deliveredAtMs`, 0);
    if (typeof entry.guid !== 'string' || !DELIVERY_UUID_RE.test(entry.guid)) {
      throw new InputError(`deliveries[${i}].guid`);
    }
    const guid = entry.guid.toLowerCase();
    const statusCode =
      entry.statusCode === null
        ? null
        : integer(entry.statusCode, `deliveries[${i}].statusCode`, 100);
    if (typeof entry.redelivery !== 'boolean') {
      throw new InputError(`deliveries[${i}].redelivery`);
    }

    if (nowMs - deliveredAtMs > retentionWindowMs) {
      continue;
    }

    const bucket = grouped.get(guid) ?? [];
    bucket.push({ id, guid, deliveredAtMs, statusCode, redelivery: entry.redelivery });
    grouped.set(guid, bucket);
  }

  const candidates: { readonly id: number; readonly firstSeenMs: number }[] = [];
  const permanentFailureAlerts: {
    readonly guid: string;
    readonly latestDeliveryId: number;
    readonly statusCode: number;
  }[] = [];
  const exhaustedGuids: string[] = [];
  const skippedDeliveredGuids: string[] = [];

  for (const [guid, attempts] of grouped.entries()) {
    if (options.knownOutboxGuids.has(guid)) {
      skippedDeliveredGuids.push(guid);
      continue;
    }
    const sorted = [...attempts].sort((a, b) =>
      a.deliveredAtMs !== b.deliveredAtMs ? a.deliveredAtMs - b.deliveredAtMs : a.id - b.id,
    );
    const hasSuccess = sorted.some(
      (attempt) => attempt.statusCode !== null && attempt.statusCode >= 200 && attempt.statusCode < 300,
    );
    if (hasSuccess) {
      skippedDeliveredGuids.push(guid);
      continue;
    }

    const latest = sorted[sorted.length - 1];
    if (latest === undefined) continue;

    if (latest.statusCode !== null && PERMANENT_DELIVERY_HTTP_CODES.has(latest.statusCode)) {
      permanentFailureAlerts.push({
        guid,
        latestDeliveryId: latest.id,
        statusCode: latest.statusCode,
      });
      continue;
    }

    const isTransient =
      latest.statusCode === null
      || latest.statusCode === 408
      || latest.statusCode === 429
      || (latest.statusCode >= 500 && latest.statusCode <= 599);

    if (!isTransient) {
      continue;
    }

    if (sorted.length >= maxAttemptsPerGuid) {
      exhaustedGuids.push(guid);
      continue;
    }

    const first = sorted[0];
    candidates.push({
      id: latest.id,
      firstSeenMs: first?.deliveredAtMs ?? latest.deliveredAtMs,
    });
  }

  candidates.sort((a, b) => (a.firstSeenMs !== b.firstSeenMs ? a.firstSeenMs - b.firstSeenMs : a.id - b.id));

  return {
    redeliverDeliveryIds: candidates.slice(0, maxRedeliveriesPerSweep).map((item) => item.id),
    permanentFailureAlerts: permanentFailureAlerts.sort((a, b) => a.guid.localeCompare(b.guid)),
    exhaustedGuids: exhaustedGuids.sort(),
    skippedDeliveredGuids: skippedDeliveredGuids.sort(),
  };
}
