// 檔案用途：驗證 GHES、GitLab 與 Gitea 執行期配接器之防偷渡旗標、分頁完整性、fail-closed 規則與 head 鎖定合併；所在層：整合測試；主要關聯：src/adapters/ghes.ts、src/adapters/gitlab.ts、src/adapters/gitea.ts、src/evaluate。
import { describe, expect, test } from 'bun:test';
import { assertNoSmuggledHostFlag, buildGhEnv, GhesForgeAdapter, GhesForgeReader } from '../../src/adapters/ghes.ts';
import { GiteaForgeAdapter, GiteaForgeReader } from '../../src/adapters/gitea.ts';
import { GitLabForgeAdapter, GitLabForgeReader } from '../../src/adapters/gitlab.ts';
import { evaluate } from '../../src/gate.ts';
import { InputError, object, parseStrictJson, UNKNOWN_COMMIT_SHA } from '../../src/model.ts';
import { parsePolicy } from '../../src/policy.ts';

const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BASE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MERGE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

describe('GHES ForgeReader & ForgeAdapter', () => {
  test('blocks smuggled --hostname/--host flags while allowing body arguments containing --hostname text', () => {
    expect(() => assertNoSmuggledHostFlag(['repos/acme/app/pulls/1'])).not.toThrow();
    expect(() => assertNoSmuggledHostFlag(['-f', 'body=--hostname evil.example'])).not.toThrow();
    expect(() => assertNoSmuggledHostFlag(['repos/acme/app', '--hostname', 'evil.example'])).toThrow(InputError);
    expect(() => assertNoSmuggledHostFlag(['--hostname=evil.example'])).toThrow(InputError);
    expect(() => assertNoSmuggledHostFlag(['--host', 'evil.example'])).toThrow(InputError);

    const env = buildGhEnv({ GH_HOST: 'evil.example', PATH: '/usr/bin' }, 'ghes.corp.example');
    expect(env.GH_HOST).toBe('ghes.corp.example');
    expect(env.GH_PROMPT_DISABLED).toBe('1');
  });

  test('reads revision via host-pinned runner and executes head-locked merge via GhesForgeAdapter', () => {
    let calls = 0;
    const reader = new GhesForgeReader({
      host: 'ghes.corp.example',
      allowedHosts: ['ghes.corp.example'],
      runner: () => {
        calls += 1;
        return {
          data: {
            repository: {
              nameWithOwner: 'acme-corp/billing-api',
              pullRequest: {
                number: 12,
                state: 'OPEN',
                isDraft: false,
                isCrossRepository: false,
                headRefOid: HEAD_SHA,
                headRefName: 'feat/ghes',
                baseRefOid: BASE_SHA,
                baseRefName: 'main',
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                mergeCommit: null,
              },
            },
          },
        };
      },
    });
    const rev = reader.readRevision('acme-corp/billing-api', 12);
    expect(rev.head).toBe(HEAD_SHA);
    expect(rev.mergeState).toBe('CLEAN');
    expect(calls).toBe(1);

    const policy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/test', appId: 42 }],
      review: { kind: 'approval', logins: ['alice'], minimum: 1 },
      mergeMethod: 'squash',
    });
    const adapter = new GhesForgeAdapter({ host: 'ghes.corp.example', allowedHosts: ['ghes.corp.example'], policy, runner: () => ({}) });
    expect(() => adapter.mergeHeadLocked('acme-corp/billing-api', 12, HEAD_SHA, 'merge')).toThrow(InputError);
  });
});

describe('GitLab ForgeReader & ForgeAdapter', () => {
  test('encodes nested subgroup path once, keeps unpinned approvals fail-closed, and executes head-locked PUT merge', async () => {
    let putPayload: Record<string, unknown> | null = null;
    let mrState = 'opened';
    let mergeCommit: string | null = null;

    const adapter = new GitLabForgeAdapter({
      host: 'gitlab.corp.example',
      allowedHosts: ['gitlab.corp.example'],
      transport: async ({ method, path, body }) => {
        if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fplatform%2Fbilling-api') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              path_with_namespace: 'acme-corp/platform/billing-api',
              web_url: 'https://gitlab.corp.example/acme-corp/platform/billing-api',
            }),
          };
        }
        if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fplatform%2Fbilling-api/merge_requests/5') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              iid: 5,
              state: mrState,
              draft: false,
              sha: HEAD_SHA,
              diff_refs: { head_sha: HEAD_SHA, base_sha: BASE_SHA },
              source_branch: 'feat/gl',
              target_branch: 'main',
              source_project_id: 10,
              target_project_id: 10,
              has_conflicts: false,
              detailed_merge_status: 'mergeable',
              merge_commit_sha: mergeCommit,
              web_url: 'https://gitlab.corp.example/acme-corp/platform/billing-api/-/merge_requests/5',
              author: { username: 'bob-author' },
              updated_at: '2026-12-28T10:00:00Z',
              reviewers: [],
            }),
          };
        }
        if (method === 'GET' && path.includes('/statuses')) {
          return {
            status: 200,
            headers: { 'x-next-page': '' },
            body: JSON.stringify([{ id: 1, name: 'ci/gitlab', status: 'success' }]),
          };
        }
        if (method === 'GET' && path.includes('/discussions')) {
          return {
            status: 200,
            headers: { 'x-next-page': '' },
            body: JSON.stringify([
              { id: 'd1', notes: [{ id: 11, resolvable: true, resolved: true, position: { new_path: 'src/app.ts' } }] },
            ]),
          };
        }
        if (method === 'GET' && path.includes('/approvals')) {
          // 模擬沒有 commit_id 的傳統 GitLab approval（必須轉成 UNKNOWN_COMMIT_SHA 使其 fail closed）
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ approved_by: [{ user: { username: 'alice-reviewer' } }] }),
          };
        }
        if (method === 'GET' && path.includes('/notes')) {
          return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
        }
        if (method === 'PUT' && path.endsWith('/merge_requests/5/merge')) {
          putPayload = object(parseStrictJson(body ?? '{}'));
          mrState = 'merged';
          mergeCommit = MERGE_SHA;
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ state: 'merged', merge_commit_sha: MERGE_SHA }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });

    const policy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/gitlab', appId: null }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    });

    const snap = await adapter.collectSnapshot('acme-corp/platform/billing-api', 5, policy, { includeDependents: false });
    expect(snap.reviews[0]?.commit).toBe(UNKNOWN_COMMIT_SHA);
    const decision = evaluate(snap, policy, { purpose: 'merge', releaseAuthorized: false });
    expect(decision.ready).toBe(false);
    expect(decision.reasons.some((r) => r.code === 'reviewMissing')).toBe(true);

    // rebase 未顯式確認支援前不可偷偷轉成 merge。
    await expect(adapter.mergeHeadLocked('acme-corp/platform/billing-api', 5, HEAD_SHA, 'rebase')).rejects.toThrow(InputError);

    const mergeRes = await adapter.mergeHeadLocked('acme-corp/platform/billing-api', 5, HEAD_SHA, 'squash');
    expect(mergeRes.merged).toBe(true);
    expect(mergeRes.mergeCommit).toBe(MERGE_SHA);
    expect(putPayload?.sha).toBe(HEAD_SHA);
    expect(putPayload?.auto_merge).toBe(false);
    expect(putPayload?.should_remove_source_branch).toBe(false);
  });
});

describe('Gitea ForgeReader & ForgeAdapter', () => {
  test('fails closed on X-Total-Count shortfall, keeps mergeState UNKNOWN, and sends head_commit_id on merge', async () => {
    const readerShortfall = new GiteaForgeReader({
      host: 'gitea.acme.corp',
      allowedHosts: ['gitea.acme.corp'],
      transport: async ({ path }) => {
        if (path.endsWith('/pulls/3')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 3,
              state: 'open',
              merged: false,
              draft: false,
              mergeable: true,
              user: { login: 'bob-author' },
              html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy/pulls/3',
              head: { sha: HEAD_SHA, ref: 'feat/gt', repo_id: 1 },
              base: { sha: BASE_SHA, ref: 'main', repo_id: 1, repo: { full_name: 'acme-corp/edge-proxy', html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy' } },
            }),
          };
        }
        // X-Total-Count 宣稱 2 筆卻回空陣列 -> 必須 fail closed 阻擋靜默截斷。
        return { status: 200, headers: { 'x-total-count': '2' }, body: '[]' };
      },
    });
    await expect(readerShortfall.collectSnapshot('acme-corp/edge-proxy', 3, null, { includeDependents: false })).rejects.toThrow();

    let postMergeBody: Record<string, unknown> | null = null;
    let isMerged = false;
    const adapter = new GiteaForgeAdapter({
      host: 'gitea.acme.corp',
      allowedHosts: ['gitea.acme.corp'],
      transport: async ({ method, path, body }) => {
        if (method === 'GET' && path.endsWith('/pulls/3')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 3,
              state: isMerged ? 'closed' : 'open',
              merged: isMerged,
              merge_commit_sha: isMerged ? MERGE_SHA : null,
              draft: false,
              mergeable: true,
              user: { login: 'bob-author' },
              html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy/pulls/3',
              head: { sha: HEAD_SHA, ref: 'feat/gt', repo_id: 1 },
              base: { sha: BASE_SHA, ref: 'main', repo_id: 1, repo: { full_name: 'acme-corp/edge-proxy', html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy' } },
            }),
          };
        }
        if (method === 'POST' && path.endsWith('/pulls/3/merge')) {
          postMergeBody = object(parseStrictJson(body ?? '{}'));
          isMerged = true;
          return { status: 200, headers: {}, body: '' };
        }
        return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
      },
    });

    const rev = await adapter.readRevision('acme-corp/edge-proxy', 3);
    expect(rev.mergeState).toBe('UNKNOWN');
    const merged = await adapter.mergeHeadLocked('acme-corp/edge-proxy', 3, HEAD_SHA, 'merge');
    expect(merged.merged).toBe(true);
    expect(merged.mergeCommit).toBe(MERGE_SHA);
    expect(postMergeBody?.head_commit_id).toBe(HEAD_SHA);
    expect(postMergeBody?.merge_when_checks_succeed).toBe(false);
    expect(postMergeBody?.delete_branch_after_merge).toBe(false);
    expect(postMergeBody?.force_merge).toBe(false);
  });
});
