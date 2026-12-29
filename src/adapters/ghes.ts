// 檔案用途：提供支援 GitHub.com 與 GHES (--host) 的唯讀 ForgeReader 與 CLI 專用 ForgeAdapter；所在層：平台配接器層（不匯入至 src/index.ts）；主要關聯：src/adapters/contract.ts、src/github.ts、src/model.ts、docs/rfc-ghes-host.md。
import { spawnSync } from 'node:child_process';
import {
  normalizeAllowedHost,
  validateRepositoryPath,
  type ForgeAdapter,
  type ForgeReader,
  type MergeHeadLockedResult,
  type RevisionIdentity,
  type SnapshotCollectOptions,
} from './contract.ts';
import { mergePullRequest } from '../delivery.ts';
import { collectOptionalPolicySnapshot, isInvalidLineRejection, OperationError, readRevision, type Runner } from '../github.ts';
import { boolean, InputError, integer, nonBlankString, object, sha, type Snapshot } from '../model.ts';
import type { Policy } from '../policy.ts';

const VALUE_TAKING_GH_FLAGS = new Set([
  '-f', '-F', '--field', '--raw-field', '-H', '--header', '-X', '--method', '--jq', '--template', '--input', '--cache',
]);

export function assertNoSmuggledHostFlag(args: readonly string[]): void {
  // 掃描 argv 旗標位（跳過已知吃值旗標之參數值並於 -- 停止），攔截偷渡的 --hostname / --host 覆寫攻擊。
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') break;
    if (token === '--hostname' || token === '--host' || token.startsWith('--hostname=') || token.startsWith('--host=')) {
      throw new InputError('hostMismatch');
    }
    if (VALUE_TAKING_GH_FLAGS.has(token)) {
      i++;
    }
  }
}

export function buildGhEnv(baseEnv: NodeJS.ProcessEnv, canonicalHost: string): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    GH_PROMPT_DISABLED: '1',
    GH_PAGER: 'cat',
    GH_HOST: canonicalHost,
  };
}

export function createGhRunner(host = 'github.com', allowedHosts?: readonly string[]): Runner {
  const canonicalHost = normalizeAllowedHost(host, allowedHosts);
  return (args: string[]): unknown => {
    assertNoSmuggledHostFlag(args);
    const result = spawnSync('gh', ['api', '--hostname', canonicalHost, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
      env: buildGhEnv(process.env, canonicalHost),
    });
    if (result.error) throw new OperationError('github');
    if (result.status !== 0) {
      throw new OperationError('github', {
        invalidLine: isInvalidLineRejection(result.stderr ?? '', result.stdout ?? ''),
      });
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new OperationError('github');
    }
  };
}

function parseRevisionState(raw: unknown): RevisionIdentity['state'] {
  switch (raw) {
    case 'OPEN':
    case 'CLOSED':
    case 'MERGED':
      return raw;
    default:
      throw new OperationError('github');
  }
}

export class GhesForgeReader implements ForgeReader {
  public readonly kind = 'github' as const;
  public readonly host: string;
  protected readonly run: Runner;

  constructor(options: { host?: string; allowedHosts?: readonly string[]; runner?: Runner } = {}) {
    this.host = normalizeAllowedHost(options.host ?? 'github.com', options.allowedHosts);
    this.run = options.runner ?? createGhRunner(this.host, options.allowedHosts);
  }

  public readRevision(target: string, number: number): RevisionIdentity {
    const repo = validateRepositoryPath('github', target);
    const prNumber = integer(number, 'number');
    const pr = readRevision(this.run, repo, prNumber);
    const mergeCommitObj = pr.mergeCommit === null || pr.mergeCommit === undefined
      ? null
      : object(pr.mergeCommit, 'mergeCommit');
    return {
      state: parseRevisionState(pr.state),
      draft: boolean(pr.isDraft, 'isDraft'),
      head: sha(pr.headRefOid, 'headRefOid'),
      headBranch: nonBlankString(pr.headRefName, 'headRefName'),
      base: sha(pr.baseRefOid, 'baseRefOid'),
      baseBranch: nonBlankString(pr.baseRefName, 'baseRefName'),
      isCrossRepo: boolean(pr.isCrossRepository, 'isCrossRepository'),
      mergeable: nonBlankString(pr.mergeable, 'mergeable'),
      mergeState: nonBlankString(pr.mergeStateStatus, 'mergeStateStatus'),
      mergeCommit: mergeCommitObj ? sha(mergeCommitObj.oid, 'mergeCommit.oid') : null,
    };
  }

  public collectSnapshot(
    target: string,
    number: number,
    policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Snapshot {
    const repo = validateRepositoryPath('github', target);
    const prNumber = integer(number, 'number');
    // src/github.ts 目前不支援歷史時點 asOfInstant；必須 fail closed 拒絕，嚴禁靜默忽略並回傳合併後即時狀態。
    if (opts.asOfInstant !== undefined) {
      throw new InputError('asOfInstant');
    }
    // 透過 collectOptionalPolicySnapshot 支援 policy === null，並忠實轉發 opts.includeDependents。
    return collectOptionalPolicySnapshot(this.run, repo, prNumber, policy, {
      includeDependents: opts.includeDependents,
    });
  }
}

// 僅供本機 CLI 使用；伺服器端 Gate-Only Worker 型別上只依賴唯讀 ForgeReader。
export class GhesForgeAdapter extends GhesForgeReader implements ForgeAdapter {
  private readonly policy: Policy;
  private readonly releaseAuthorized: boolean;

  constructor(options: {
    host?: string;
    allowedHosts?: readonly string[];
    runner?: Runner;
    policy: Policy;
    releaseAuthorized?: boolean;
  }) {
    super(options);
    this.policy = options.policy;
    this.releaseAuthorized = options.releaseAuthorized === true;
  }

  public mergeHeadLocked(
    target: string,
    number: number,
    expectedHead: string,
    method: Policy['mergeMethod'],
  ): MergeHeadLockedResult {
    const repo = validateRepositoryPath('github', target);
    const prNumber = integer(number, 'number');
    const headSha = sha(expectedHead, 'expectedHead');
    if (method !== this.policy.mergeMethod) {
      throw new InputError('mergeMethod');
    }
    const res = mergePullRequest(this.run, repo, prNumber, this.policy, {
      execute: true,
      expectedHead: headSha,
      releaseAuthorized: this.releaseAuthorized,
    });
    return {
      merged: res.merged,
      mergeCommit: res.mergeCommit ?? '',
    };
  }
}
