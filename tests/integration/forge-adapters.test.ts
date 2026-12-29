// 檔案用途：驗證 GHES、GitLab 與 Gitea 執行期配接器之防偷渡旗標、分頁完整性、fail-closed 規則與 head 鎖定合併；所在層：整合測試；主要關聯：src/adapters/ghes.ts、src/adapters/gitlab.ts、src/adapters/gitea.ts、src/evaluate。
import { describe, expect, test } from 'bun:test';
import { assertNoSmuggledHostFlag, buildGhEnv, GhesForgeAdapter, GhesForgeReader } from '../../src/adapters/ghes.ts';
import { ForgeContractError, GiteaForgeAdapter, GiteaForgeReader } from '../../src/adapters/gitea.ts';
import { GitLabForgeAdapter, GitLabForgeReader } from '../../src/adapters/gitlab.ts';
import { StrictHttpClient } from '../../src/adapters/http.ts';
import { evaluate } from '../../src/gate.ts';
import { OperationError } from '../../src/github.ts';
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
        if (method === 'GET' && path.includes('/reviewers')) {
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

  test('fails closed on missing or non-boolean GitLab discussion resolvable metadata and on rev2 draft/mergeable/mergeState/isCrossRepo flips', async () => {
    for (const badNotes of [
      [{ id: 11, resolved: false, position: { new_path: 'src/app.ts' } }],
      [{ id: 12, resolvable: 'true', resolved: false, position: { new_path: 'src/app.ts' } }],
      [{ id: 13, system: true, body: 'changed target branch' }],
    ]) {
      const badDiscussionReader = new GitLabForgeReader({
        host: 'gitlab.corp.example',
        allowedHosts: ['gitlab.corp.example'],
        transport: async ({ method, path }) => {
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                path_with_namespace: 'acme-corp/billing-api',
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api',
              }),
            };
          }
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api/merge_requests/5') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                iid: 5,
                state: 'opened',
                draft: false,
                sha: HEAD_SHA,
                diff_refs: { head_sha: HEAD_SHA, base_sha: BASE_SHA },
                source_branch: 'feat/gl',
                target_branch: 'main',
                source_project_id: 10,
                target_project_id: 10,
                has_conflicts: false,
                detailed_merge_status: 'mergeable',
                merge_commit_sha: null,
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api/-/merge_requests/5',
                author: { username: 'bob-author' },
                updated_at: '2026-12-28T10:00:00Z',
                reviewers: [],
              }),
            };
          }
          if (method === 'GET' && path.includes('/discussions')) {
            return {
              status: 200,
              headers: { 'x-next-page': '' },
              body: JSON.stringify([{ id: 'd1', notes: badNotes }]),
            };
          }
          if (method === 'GET' && path.includes('/approvals')) {
            return { status: 200, headers: {}, body: JSON.stringify({ approved_by: [] }) };
          }
          return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
        },
      });

      await expect(
        badDiscussionReader.collectSnapshot('acme-corp/billing-api', 5, null, { includeDependents: false }),
      ).rejects.toMatchObject({ name: 'OperationError', code: 'github' });
    }

    // rev2 雙次讀取期間若 MR 被標為草稿（draft: true / detailed_merge_status: 'draft_status'），必須拋出 OperationError('changed')
    let mrReadCount = 0;
    const raceReader = new GitLabForgeReader({
      host: 'gitlab.corp.example',
      allowedHosts: ['gitlab.corp.example'],
      transport: async ({ method, path }) => {
        if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              path_with_namespace: 'acme-corp/billing-api',
              web_url: 'https://gitlab.corp.example/acme-corp/billing-api',
            }),
          };
        }
        if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api/merge_requests/5') {
          mrReadCount += 1;
          // collectSnapshot 由同一份 MR 回應建立 rev1 (1)，結尾再呼叫 readRevision rev2 (2)
          const flippedToDraft = mrReadCount >= 2;
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              iid: 5,
              state: 'opened',
              draft: flippedToDraft,
              sha: HEAD_SHA,
              diff_refs: { head_sha: HEAD_SHA, base_sha: BASE_SHA },
              source_branch: 'feat/gl',
              target_branch: 'main',
              source_project_id: 10,
              target_project_id: 10,
              has_conflicts: false,
              detailed_merge_status: flippedToDraft ? 'draft_status' : 'mergeable',
              merge_commit_sha: null,
              web_url: 'https://gitlab.corp.example/acme-corp/billing-api/-/merge_requests/5',
              author: { username: 'bob-author' },
              updated_at: '2026-12-28T10:00:00Z',
              reviewers: [],
            }),
          };
        }
        if (method === 'GET' && path.includes('/approvals')) {
          return { status: 200, headers: {}, body: JSON.stringify({ approved_by: [] }) };
        }
        return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
      },
    });

    await expect(
      raceReader.collectSnapshot('acme-corp/billing-api', 5, null, { includeDependents: false }),
    ).rejects.toMatchObject({ name: 'OperationError', code: 'changed' });

    // GitLab /approvals 缺少 approved_by 或型別非陣列時必須拋出 ForgeContractError('gitlab', 'approvals.approved_by')
    for (const badApprovals of [{}, { approved_by: null }, { approved_by: 'alice' }]) {
      const badApprovalsReader = new GitLabForgeReader({
        host: 'gitlab.corp.example',
        allowedHosts: ['gitlab.corp.example'],
        transport: async ({ method, path }) => {
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                path_with_namespace: 'acme-corp/billing-api',
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api',
              }),
            };
          }
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api/merge_requests/5') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                iid: 5,
                state: 'opened',
                draft: false,
                sha: HEAD_SHA,
                diff_refs: { head_sha: HEAD_SHA, base_sha: BASE_SHA },
                source_branch: 'feat/gl',
                target_branch: 'main',
                source_project_id: 10,
                target_project_id: 10,
                has_conflicts: false,
                detailed_merge_status: 'mergeable',
                merge_commit_sha: null,
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api/-/merge_requests/5',
                author: { username: 'bob-author' },
                updated_at: '2026-12-28T10:00:00Z',
                reviewers: [],
              }),
            };
          }
          if (method === 'GET' && path.includes('/approvals')) {
            return { status: 200, headers: {}, body: JSON.stringify(badApprovals) };
          }
          return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
        },
      });

      await expect(
        badApprovalsReader.collectSnapshot('acme-corp/billing-api', 5, null, { includeDependents: false }),
      ).rejects.toMatchObject({
        name: 'ForgeContractError',
        forge: 'gitlab',
        field: 'approvals.approved_by',
      });
    }

    // GitLab 分頁讀取中途若 x-total 漂移（增刪討論串導致滑動視窗漏讀）、消失、或首頁省略後中途突然出現，必須拋出 ForgeContractError('gitlab', 'x-total.drift')
    const glDriftScenarios: Array<{ page1Headers: Record<string, string>; page2Headers: Record<string, string> }> = [
      { page1Headers: { 'x-next-page': '2', 'x-total': '101' }, page2Headers: { 'x-next-page': '', 'x-total': '100' } },
      { page1Headers: { 'x-next-page': '2', 'x-total': '101' }, page2Headers: { 'x-next-page': '', 'x-total': '102' } },
      { page1Headers: { 'x-next-page': '2', 'x-total': '101' }, page2Headers: { 'x-next-page': '' } },
      { page1Headers: { 'x-next-page': '2' }, page2Headers: { 'x-next-page': '', 'x-total': '101' } },
    ];
    for (const scenario of glDriftScenarios) {
      const glDriftReader = new GitLabForgeReader({
        host: 'gitlab.corp.example',
        allowedHosts: ['gitlab.corp.example'],
        transport: async ({ method, path }) => {
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                path_with_namespace: 'acme-corp/billing-api',
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api',
              }),
            };
          }
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling-api/merge_requests/5') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                iid: 5,
                state: 'opened',
                draft: false,
                sha: HEAD_SHA,
                diff_refs: { head_sha: HEAD_SHA, base_sha: BASE_SHA },
                source_branch: 'feat/gl',
                target_branch: 'main',
                source_project_id: 10,
                target_project_id: 10,
                has_conflicts: false,
                detailed_merge_status: 'mergeable',
                merge_commit_sha: null,
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api/-/merge_requests/5',
                author: { username: 'bob-author' },
                updated_at: '2026-12-28T10:00:00Z',
                reviewers: [],
              }),
            };
          }
          if (method === 'GET' && path.includes('/approvals')) {
            return { status: 200, headers: {}, body: JSON.stringify({ approved_by: [] }) };
          }
          if (method === 'GET' && path.includes('/discussions') && path.endsWith('&page=1')) {
            const page1Rows = Array.from({ length: 100 }, (_, idx) => ({
              id: `disc-${idx + 1}`,
              individual_note: false,
              notes: [
                {
                  id: idx + 1,
                  resolvable: true,
                  resolved: true,
                  system: false,
                  author: { username: 'alice-reviewer' },
                  body: 'ok',
                  created_at: '2026-12-28T10:00:00Z',
                },
              ],
            }));
            return { status: 200, headers: scenario.page1Headers, body: JSON.stringify(page1Rows) };
          }
          if (method === 'GET' && path.includes('/discussions') && path.endsWith('&page=2')) {
            return { status: 200, headers: scenario.page2Headers, body: '[]' };
          }
          return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
        },
      });

      await expect(
        glDriftReader.collectSnapshot('acme-corp/billing-api', 5, null, { includeDependents: false }),
      ).rejects.toMatchObject({
        name: 'ForgeContractError',
        forge: 'gitlab',
        field: 'x-total.drift',
      });
    }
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
        if (method === 'GET' && path === '/api/v1/version') {
          return { status: 200, headers: {}, body: JSON.stringify({ version: '1.22.0' }) };
        }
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

  test('defaults missing inline comment resolved field to false and throws ForgeContractError on malformed review id or comments_count', async () => {
    const basePrJson = JSON.stringify({
      number: 9,
      state: 'open',
      merged: false,
      draft: false,
      mergeable: true,
      user: { login: 'bob-author' },
      html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy/pulls/9',
      head: { sha: HEAD_SHA, ref: 'feat/gt-threads', repo_id: 1 },
      base: {
        sha: BASE_SHA,
        ref: 'main',
        repo_id: 1,
        repo: { full_name: 'acme-corp/edge-proxy', html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy' },
      },
    });

    const readerUnresolvedDefault = new GiteaForgeReader({
      host: 'gitea.acme.corp',
      allowedHosts: ['gitea.acme.corp'],
      transport: async ({ path }) => {
        if (path.endsWith('/pulls/9')) {
          return { status: 200, headers: {}, body: basePrJson };
        }
        if (path.includes('/pulls/9/reviews/101/comments')) {
          // Gitea PullReviewComment 常省略 resolved 布林欄位，必須預設 false（未結案 fail closed）
          return {
            status: 200,
            headers: { 'x-total-count': '2' },
            body: JSON.stringify([
              { id: 501, path: 'src/handler.ts' },
              { id: 502, path: 'src/router.ts', resolved: true },
            ]),
          };
        }
        if (path.includes('/pulls/9/reviews')) {
          return {
            status: 200,
            headers: { 'x-total-count': '1' },
            body: JSON.stringify([
              {
                id: 101,
                state: 'APPROVED',
                stale: false,
                comments_count: 2,
                commit_id: HEAD_SHA,
                submitted_at: '2026-12-28T10:00:00Z',
                body: 'LGTM with inline note',
                user: { login: 'alice-reviewer' },
              },
            ]),
          };
        }
        if (path.includes('/statuses')) {
          return {
            status: 200,
            headers: { 'x-total-count': '1' },
            body: JSON.stringify([{ context: 'ci/gitea', status: 'success' }]),
          };
        }
        return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
      },
    });

    const policy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/gitea', appId: null }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    });

    const snap = await readerUnresolvedDefault.collectSnapshot('acme-corp/edge-proxy', 9, policy, {
      includeDependents: false,
    });
    expect(snap.threads).toEqual([
      { id: '501', resolved: false, path: 'src/handler.ts' },
      { id: '502', resolved: true, path: 'src/router.ts' },
    ]);
    const decision = evaluate(snap, policy, { purpose: 'review' });
    expect(decision.ready).toBe(false);
    expect(decision.reasons.some((r) => r.code === 'threads')).toBe(true);

    for (const badReview of [
      { id: 'not-a-number', state: 'APPROVED', comments_count: 1 },
      { id: 0, state: 'APPROVED', comments_count: 0 },
      { id: 102, state: 'APPROVED', comments_count: '1' },
      { id: 103, state: 'APPROVED' },
    ]) {
      const readerMalformed = new GiteaForgeReader({
        host: 'gitea.acme.corp',
        allowedHosts: ['gitea.acme.corp'],
        transport: async ({ path }) => {
          if (path.endsWith('/pulls/9')) {
            return { status: 200, headers: {}, body: basePrJson };
          }
          if (path.includes('/pulls/9/reviews')) {
            return {
              status: 200,
              headers: { 'x-total-count': '1' },
              body: JSON.stringify([badReview]),
            };
          }
          return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
        },
      });
      await expect(
        readerMalformed.collectSnapshot('acme-corp/edge-proxy', 9, policy, { includeDependents: false }),
      ).rejects.toThrow(ForgeContractError);
    }
  });

  test('rejects Gitea < 1.16.0 or malformed /api/v1/version BEFORE sending any merge POST, and detects rev2 draft/mergeable flips', async () => {
    for (const badVersionBody of [
      JSON.stringify({ version: '1.15.11' }),
      JSON.stringify({ version: 'v1.15.99' }),
      JSON.stringify({ version: 'unknown' }),
      JSON.stringify({}),
    ]) {
      let mergePostCount = 0;
      const legacyAdapter = new GiteaForgeAdapter({
        host: 'gitea.acme.corp',
        allowedHosts: ['gitea.acme.corp'],
        transport: async ({ method, path }) => {
          if (method === 'GET' && path === '/api/v1/version') {
            return { status: 200, headers: {}, body: badVersionBody };
          }
          if (method === 'POST' && path.endsWith('/merge')) {
            mergePostCount += 1;
            return { status: 200, headers: {}, body: '' };
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });

      await expect(
        legacyAdapter.mergeHeadLocked('acme-corp/edge-proxy', 3, HEAD_SHA, 'squash'),
      ).rejects.toThrow(OperationError);
      await expect(
        legacyAdapter.mergeHeadLocked('acme-corp/edge-proxy', 3, HEAD_SHA, 'squash'),
      ).rejects.toMatchObject({ code: 'github' });
      expect(mergePostCount).toBe(0);
    }

    // rev2 雙次讀取期間若 PR 轉為草稿（draft: true）或可合併狀態翻轉，必須拋出 OperationError('changed')
    let prReads = 0;
    const giteaRaceReader = new GiteaForgeReader({
      host: 'gitea.acme.corp',
      allowedHosts: ['gitea.acme.corp'],
      transport: async ({ path }) => {
        if (path.endsWith('/pulls/9')) {
          prReads += 1;
          const flippedDraft = prReads >= 3;
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              number: 9,
              state: 'open',
              merged: false,
              draft: flippedDraft,
              mergeable: true,
              user: { login: 'bob-author' },
              html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy/pulls/9',
              head: { sha: HEAD_SHA, ref: 'feat/gt-race', repo_id: 1 },
              base: {
                sha: BASE_SHA,
                ref: 'main',
                repo_id: 1,
                repo: {
                  full_name: 'acme-corp/edge-proxy',
                  html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy',
                },
              },
            }),
          };
        }
        return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
      },
    });

    await expect(
      giteaRaceReader.collectSnapshot('acme-corp/edge-proxy', 9, null, { includeDependents: false }),
    ).rejects.toMatchObject({ name: 'OperationError', code: 'changed' });

    // 分頁讀取中途若 X-Total-Count 漂移（例如 page=1 為 55、page=2 變為 54 或遺失標頭），必須立即拋出 ForgeContractError fail closed
    for (const page2Headers of [{ 'x-total-count': '54' }, { 'x-total-count': '56' }, {}]) {
      const driftReader = new GiteaForgeReader({
        host: 'gitea.acme.corp',
        allowedHosts: ['gitea.acme.corp'],
        transport: async ({ path }) => {
          if (path.endsWith('/pulls/9')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                number: 9,
                state: 'open',
                merged: false,
                draft: false,
                mergeable: true,
                user: { login: 'bob-author' },
                html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy/pulls/9',
                head: { sha: HEAD_SHA, ref: 'feat/gt-drift', repo_id: 1 },
                base: {
                  sha: BASE_SHA,
                  ref: 'main',
                  repo_id: 1,
                  repo: {
                    full_name: 'acme-corp/edge-proxy',
                    html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy',
                  },
                },
              }),
            };
          }
          if (path.includes('/pulls/9/reviews') && path.includes('page=1')) {
            const fiftyReviews = Array.from({ length: 50 }, (_, idx) => ({
              id: idx + 1,
              state: 'COMMENTED',
              stale: false,
              comments_count: 0,
              commit_id: HEAD_SHA,
              submitted_at: '2026-12-28T10:00:00Z',
              body: 'note',
              user: { login: 'alice-reviewer' },
            }));
            return {
              status: 200,
              headers: { 'x-total-count': '55' },
              body: JSON.stringify(fiftyReviews),
            };
          }
          if (path.includes('/pulls/9/reviews') && path.includes('page=2')) {
            return {
              status: 200,
              headers: page2Headers,
              body: JSON.stringify([
                {
                  id: 51,
                  state: 'COMMENTED',
                  stale: false,
                  comments_count: 0,
                  commit_id: HEAD_SHA,
                  submitted_at: '2026-12-28T10:01:00Z',
                  body: 'note 51',
                  user: { login: 'alice-reviewer' },
                },
              ]),
            };
          }
          return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
        },
      });

      await expect(
        driftReader.collectSnapshot('acme-corp/edge-proxy', 9, null, { includeDependents: false }),
      ).rejects.toThrow(ForgeContractError);
    }
  });

  test('fails closed on missing/invalid GitLab approved_by.created_at when commit_id is present and on non-boolean GHES isDraft/isCrossRepository', async () => {
    for (const badApproval of [
      { user: { username: 'alice-reviewer' }, commit_id: HEAD_SHA },
      { user: { username: 'alice-reviewer' }, commit_id: HEAD_SHA, created_at: '' },
      { user: { username: 'alice-reviewer' }, commit_id: HEAD_SHA, created_at: 'not-a-timestamp' },
    ]) {
      const glReader = new GitLabForgeReader({
        host: 'gitlab.corp.example',
        allowedHosts: ['gitlab.corp.example'],
        transport: async ({ method, path }) => {
          if (method === 'GET' && path.endsWith('/projects/acme-corp%2Fbilling')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                id: 7,
                path_with_namespace: 'acme-corp/billing',
                web_url: 'https://gitlab.corp.example/acme-corp/billing',
              }),
            };
          }
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling/merge_requests/5') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                iid: 5,
                state: 'opened',
                draft: false,
                sha: HEAD_SHA,
                source_branch: 'feat/x',
                target_branch: 'main',
                source_project_id: 7,
                target_project_id: 7,
                has_conflicts: false,
                detailed_merge_status: 'mergeable',
                merge_commit_sha: null,
                web_url: 'https://gitlab.corp.example/acme-corp/billing/-/merge_requests/5',
                author: { username: 'bob-author' },
                created_at: '2026-12-28T01:00:00Z',
                updated_at: '2026-12-28T09:00:00Z',
                reviewers: [],
                diff_refs: { base_sha: BASE_SHA, head_sha: HEAD_SHA },
              }),
            };
          }
          if (method === 'GET' && path.includes('/approvals')) {
            return { status: 200, headers: {}, body: JSON.stringify({ approved_by: [badApproval] }) };
          }
          return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
        },
      });
      await expect(
        glReader.collectSnapshot('acme-corp/billing', 5, null, { includeDependents: false }),
      ).rejects.toMatchObject({ name: 'ForgeContractError', field: 'approved_by.created_at' });
    }

    const { GhesForgeReader } = await import('../../src/adapters/ghes.ts');
    for (const badPr of [
      { isDraft: undefined, isCrossRepository: false },
      { isDraft: 'false', isCrossRepository: false },
      { isDraft: false, isCrossRepository: undefined },
      { isDraft: false, isCrossRepository: 'true' },
    ]) {
      const ghesReader = new GhesForgeReader({
        runner: () => ({
          data: {
            repository: {
              nameWithOwner: 'acme-corp/billing',
              pullRequest: {
                number: 5,
                state: 'OPEN',
                isDraft: badPr.isDraft,
                headRefOid: HEAD_SHA,
                headRefName: 'feat/x',
                baseRefOid: BASE_SHA,
                baseRefName: 'main',
                isCrossRepository: badPr.isCrossRepository,
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                mergeCommit: null,
              },
            },
          },
        }),
      });
      expect(() => ghesReader.readRevision('acme-corp/billing', 5)).toThrow(InputError);
    }

    // GitLab requested_changes 時間戳無效或 reviewers 非陣列時必須拋出 ForgeContractError，防止 src/gate.ts 靜默略過。
    for (const badMrPatch of [
      { reviewers: 'not-an-array', updated_at: '2026-12-28T09:00:00Z' },
      { reviewers: null, updated_at: '2026-12-28T09:00:00Z' },
      { reviewers: [{ username: 'alice-reviewer', state: 'requested_changes' }], updated_at: 'not-a-timestamp' },
      { reviewers: [{ username: 'alice-reviewer', state: 'requested_changes' }], updated_at: '2026-02-30T00:00:00Z' },
    ]) {
      const glBadRevReader = new GitLabForgeReader({
        host: 'gitlab.corp.example',
        allowedHosts: ['gitlab.corp.example'],
        transport: async ({ method, path }) => {
          if (method === 'GET' && path.endsWith('/projects/acme-corp%2Fbilling')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                id: 7,
                path_with_namespace: 'acme-corp/billing',
                web_url: 'https://gitlab.corp.example/acme-corp/billing',
              }),
            };
          }
          if (method === 'GET' && path === '/api/v4/projects/acme-corp%2Fbilling/merge_requests/5') {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                iid: 5,
                state: 'opened',
                draft: false,
                sha: HEAD_SHA,
                source_branch: 'feat/x',
                target_branch: 'main',
                source_project_id: 7,
                target_project_id: 7,
                has_conflicts: false,
                detailed_merge_status: 'mergeable',
                merge_commit_sha: null,
                web_url: 'https://gitlab.corp.example/acme-corp/billing/-/merge_requests/5',
                author: { username: 'bob-author' },
                created_at: '2026-12-28T01:00:00Z',
                updated_at: badMrPatch.updated_at,
                reviewers: badMrPatch.reviewers,
                diff_refs: { base_sha: BASE_SHA, head_sha: HEAD_SHA },
              }),
            };
          }
          if (method === 'GET' && path.includes('/approvals')) {
            return { status: 200, headers: {}, body: JSON.stringify({ approved_by: [] }) };
          }
          return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
        },
      });
      await expect(
        glBadRevReader.collectSnapshot('acme-corp/billing', 5, null, { includeDependents: false }),
      ).rejects.toThrow(ForgeContractError);
    }

    // Gitea review.stale 必須為明確布林值，且 stale: true 的 APPROVED 必須降級為 UNKNOWN_COMMIT_SHA；pr.draft 非布林時必須拋出 InputError。
    const giteaPolicy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/gitea', appId: null }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    });
    const mkGiteaPrBody = (draftVal: unknown, title = 'feat: normal title') =>
      JSON.stringify({
        number: 12,
        title,
        state: 'open',
        merged: false,
        ...(draftVal === 'OMIT' ? {} : { draft: draftVal }),
        mergeable: true,
        user: { login: 'bob-author' },
        html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy/pulls/12',
        head: { sha: HEAD_SHA, ref: 'feat/gt-stale', repo_id: 1 },
        base: {
          sha: BASE_SHA,
          ref: 'main',
          repo_id: 1,
          repo: { full_name: 'acme-corp/edge-proxy', html_url: 'https://gitea.acme.corp/acme-corp/edge-proxy' },
        },
      });

    for (const badDraft of ['true', 'false', 1, null]) {
      const badDraftReader = new GiteaForgeReader({
        host: 'gitea.acme.corp',
        allowedHosts: ['gitea.acme.corp'],
        transport: async () => ({ status: 200, headers: {}, body: mkGiteaPrBody(badDraft) }),
      });
      await expect(badDraftReader.readRevision('acme-corp/edge-proxy', 12)).rejects.toThrow(InputError);
    }
    const legacyWipReader = new GiteaForgeReader({
      host: 'gitea.acme.corp',
      allowedHosts: ['gitea.acme.corp'],
      transport: async () => ({ status: 200, headers: {}, body: mkGiteaPrBody('OMIT', 'WIP: legacy draft') }),
    });
    expect((await legacyWipReader.readRevision('acme-corp/edge-proxy', 12)).draft).toBe(true);

    const staleApprovedReader = new GiteaForgeReader({
      host: 'gitea.acme.corp',
      allowedHosts: ['gitea.acme.corp'],
      transport: async ({ path }) => {
        if (path.endsWith('/pulls/12')) return { status: 200, headers: {}, body: mkGiteaPrBody(false) };
        if (path.includes('/pulls/12/reviews')) {
          return {
            status: 200,
            headers: { 'x-total-count': '1' },
            body: JSON.stringify([
              {
                id: 1,
                state: 'APPROVED',
                stale: true,
                comments_count: 0,
                commit_id: HEAD_SHA,
                submitted_at: '2026-12-28T10:00:00Z',
                body: 'stale approval',
                user: { login: 'alice-reviewer' },
              },
            ]),
          };
        }
        if (path.includes('/statuses')) {
          return {
            status: 200,
            headers: { 'x-total-count': '1' },
            body: JSON.stringify([{ context: 'ci/gitea', status: 'success' }]),
          };
        }
        return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
      },
    });
    const staleSnap = await staleApprovedReader.collectSnapshot('acme-corp/edge-proxy', 12, giteaPolicy, {
      includeDependents: false,
    });
    expect(evaluate(staleSnap, giteaPolicy, { purpose: 'review' }).ready).toBe(false);

    for (const badStale of ['true', 1, null, undefined]) {
      const badStaleReader = new GiteaForgeReader({
        host: 'gitea.acme.corp',
        allowedHosts: ['gitea.acme.corp'],
        transport: async ({ path }) => {
          if (path.endsWith('/pulls/12')) return { status: 200, headers: {}, body: mkGiteaPrBody(false) };
          if (path.includes('/pulls/12/reviews')) {
            return {
              status: 200,
              headers: { 'x-total-count': '1' },
              body: JSON.stringify([
                {
                  id: 1,
                  state: 'APPROVED',
                  ...(badStale === undefined ? {} : { stale: badStale }),
                  comments_count: 0,
                  commit_id: HEAD_SHA,
                  submitted_at: '2026-12-28T10:00:00Z',
                  body: 'malformed stale',
                  user: { login: 'alice-reviewer' },
                },
              ]),
            };
          }
          return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
        },
      });
      await expect(
        badStaleReader.collectSnapshot('acme-corp/edge-proxy', 12, giteaPolicy, { includeDependents: false }),
      ).rejects.toMatchObject({ name: 'ForgeContractError', field: 'review.stale' });
    }
  });

  test('deduplicates Gitea commit statuses by context (pending/failure -> success) and fails closed on unorderable conflicts', async () => {
    const makeReader = (rows: unknown[]) =>
      new GiteaForgeReader({
        host: 'gitea.corp.example',
        allowedHosts: ['gitea.corp.example'],
        transport: async ({ path }) => {
          if (path.endsWith('/pulls/12')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                number: 12,
                state: 'open',
                draft: false,
                merged: false,
                mergeable: true,
                html_url: 'https://gitea.corp.example/acme-corp/edge-proxy/pulls/12',
                user: { login: 'bob-author' },
                head: { sha: HEAD_SHA, ref: 'feat/status', repo: { full_name: 'acme-corp/edge-proxy', html_url: 'https://gitea.corp.example/acme-corp/edge-proxy' } },
                base: { sha: BASE_SHA, ref: 'main', repo: { full_name: 'acme-corp/edge-proxy', html_url: 'https://gitea.corp.example/acme-corp/edge-proxy' } },
              }),
            };
          }
          if (path.includes('/statuses')) {
            return {
              status: 200,
              headers: { 'x-total-count': String(rows.length) },
              body: JSON.stringify(rows),
            };
          }
          return { status: 200, headers: { 'x-total-count': '0' }, body: '[]' };
        },
      });

    const policy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/gitea', appId: null }],
      review: { kind: 'approval', logins: ['alice-reviewer'], minimum: 1 },
      mergeMethod: 'squash',
    });

    // 同秒 pending -> success 轉換透過遞增 id 去重後應得到 SUCCESS。
    const readerRerun = makeReader([
      { id: 1, context: 'ci/gitea', status: 'pending', created_at: '2026-12-28T10:00:00Z' },
      { id: 2, context: 'ci/gitea', status: 'failure', created_at: '2026-12-28T10:00:00Z' },
      { id: 3, context: 'ci/gitea', status: 'success', created_at: '2026-12-28T10:00:00Z' },
    ]);
    const snapOk = await readerRerun.collectSnapshot('acme-corp/edge-proxy', 12, policy, { includeDependents: false });
    expect(snapOk.checks).toEqual([{ name: 'ci/gitea', state: 'SUCCESS', appId: null }]);

    // 缺少時間戳與 id 且狀態互相矛盾時必須 fail closed 為 FAILURE。
    const readerConflict = makeReader([
      { context: 'ci/gitea', status: 'success' },
      { context: 'ci/gitea', status: 'failure' },
    ]);
    const snapConflict = await readerConflict.collectSnapshot('acme-corp/edge-proxy', 12, policy, { includeDependents: false });
    expect(snapConflict.checks).toEqual([{ name: 'ci/gitea', state: 'FAILURE', appId: null }]);
  });

  test('reads GitLab requested_changes from /reviewers, rejects split-read approval conflict, and retains unpinned bot failure notes', async () => {
    const makeGitLabReader = (opts: {
      reviewers: unknown[];
      approvals: unknown[];
      notes?: unknown[];
      mrReviewers?: unknown;
    }) =>
      new GitLabForgeReader({
        host: 'gitlab.corp.example',
        allowedHosts: ['gitlab.corp.example'],
        transport: async ({ path }) => {
          if (path.endsWith('/projects/acme-corp%2Fbilling-api')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                path_with_namespace: 'acme-corp/billing-api',
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api',
              }),
            };
          }
          if (path.endsWith('/merge_requests/9')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                iid: 9,
                state: 'opened',
                draft: false,
                sha: HEAD_SHA,
                diff_refs: { head_sha: HEAD_SHA, base_sha: BASE_SHA },
                source_branch: 'feat/gl',
                target_branch: 'main',
                source_project_id: 1,
                target_project_id: 1,
                has_conflicts: false,
                detailed_merge_status: 'mergeable',
                web_url: 'https://gitlab.corp.example/acme-corp/billing-api/-/merge_requests/9',
                author: { username: 'bob-author' },
                updated_at: '2026-12-28T10:00:00Z',
                reviewers: opts.mrReviewers ?? [{ username: 'alice-reviewer', state: 'active' }],
              }),
            };
          }
          if (path.includes('/reviewers')) {
            return { status: 200, headers: { 'x-next-page': '' }, body: JSON.stringify(opts.reviewers) };
          }
          if (path.includes('/approvals')) {
            return { status: 200, headers: {}, body: JSON.stringify({ approved_by: opts.approvals }) };
          }
          if (path.includes('/notes')) {
            return { status: 200, headers: { 'x-next-page': '' }, body: JSON.stringify(opts.notes ?? []) };
          }
          return { status: 200, headers: { 'x-next-page': '' }, body: '[]' };
        },
      });

    const geminiPolicy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'gitlab/pipeline', appId: null }],
      review: { kind: 'gemini', logins: ['gemini-bot'], minimum: 1 },
      mergeMethod: 'squash',
    });

    // 1) /reviewers 回傳 requested_changes（username 在 user.username）應正確產生 CHANGES_REQUESTED
    const rChanges = makeGitLabReader({
      reviewers: [{ user: { username: 'alice-reviewer' }, state: 'requested_changes', created_at: '2026-12-28T10:05:00Z' }],
      approvals: [],
    });
    const snapChanges = await rChanges.collectSnapshot('acme-corp/billing-api', 9, null, { includeDependents: false });
    expect(snapChanges.reviews).toEqual([
      { login: 'alice-reviewer', state: 'CHANGES_REQUESTED', commit: HEAD_SHA, body: '', at: '2026-12-28T10:05:00Z' },
    ]);

    // 2) 同一審查者同時出現在 requested_changes 與 approved_by 應拋出 OperationError('changed')
    const rConflict = makeGitLabReader({
      reviewers: [{ user: { username: 'alice-reviewer' }, state: 'requested_changes', created_at: '2026-12-28T10:05:00Z' }],
      approvals: [{ user: { username: 'alice-reviewer' }, commit_id: HEAD_SHA, created_at: '2026-12-28T10:06:00Z' }],
    });
    await expect(
      rConflict.collectSnapshot('acme-corp/billing-api', 9, null, { includeDependents: false }),
    ).rejects.toMatchObject({ name: 'OperationError' });

    // 3) 缺乏 40 碼 SHA 的受信任 bot 失敗留言仍須以 UNKNOWN_COMMIT_SHA 保留並採用 updated_at
    const rBotNote = makeGitLabReader({
      reviewers: [],
      approvals: [],
      notes: [
        {
          id: 77,
          system: false,
          author: { username: 'gemini-bot' },
          body: 'Unable to review this pull request due to quota limit.',
          created_at: '2026-12-28T09:00:00Z',
          updated_at: '2026-12-28T11:00:00Z',
        },
      ],
    });
    const snapBot = await rBotNote.collectSnapshot('acme-corp/billing-api', 9, geminiPolicy, { includeDependents: false });
    expect(snapBot.reviews).toEqual([
      {
        login: 'gemini-bot',
        state: 'COMMENTED',
        commit: UNKNOWN_COMMIT_SHA,
        body: 'Unable to review this pull request due to quota limit.',
        at: '2026-12-28T11:00:00.000Z',
      },
    ]);

    // 4) 非法 requested_changes 時間戳與畸形 mr.reviewers 均應 fail closed
    const rBadTime = makeGitLabReader({
      reviewers: [{ user: { username: 'alice-reviewer' }, state: 'requested_changes', created_at: 'not-a-date' }],
      approvals: [],
    });
    await expect(
      rBadTime.collectSnapshot('acme-corp/billing-api', 9, null, { includeDependents: false }),
    ).rejects.toMatchObject({ name: 'OperationError' });
    const rBadMrReviewers = makeGitLabReader({ reviewers: [], approvals: [], mrReviewers: 'invalid' });
    await expect(
      rBadMrReviewers.collectSnapshot('acme-corp/billing-api', 9, null, { includeDependents: false }),
    ).rejects.toMatchObject({ name: 'ForgeContractError', field: 'mr.reviewers' });
  });

  test('GhesForgeReader fails closed on unsupported asOfInstant instead of ignoring opts', () => {
    const reader = new GhesForgeReader({
      host: 'ghes.corp.example',
      allowedHosts: ['ghes.corp.example'],
      runner: () => {
        throw new Error('should not execute');
      },
    });
    expect(() =>
      reader.collectSnapshot('acme-corp/billing', 5, null, { includeDependents: true, asOfInstant: 1_000 }),
    ).toThrow(InputError);
  });

  test('Round 2 regressions: Gitea order-independent status dedup, issue comment bot failures, asOfInstant, and GitLab note hygiene', async () => {
    const codexPolicy = parsePolicy({
      schemaVersion: 1,
      baseBranches: ['main'],
      releaseBranches: [],
      requiredChecks: [{ name: 'ci/gitea', appId: null }],
      review: { kind: 'codex', logins: ['codex-bot'], minimum: 1 },
      mergeMethod: 'squash',
    });

    // 1) Gitea 狀態去重須與陣列順序無關：混合無時間戳紀錄與同秒缺 id 矛盾紀錄一律 fail closed 為 FAILURE。
    const makeGiteaStatusReader = (statuses: unknown[], issueComments: unknown[] = []) =>
      new GiteaForgeReader({
        host: 'gitea.corp.example',
        allowedHosts: ['gitea.corp.example'],
        transport: async ({ path }) => {
          if (path.includes('/pulls/5') && !path.includes('/reviews')) {
            return {
              status: 200,
              headers: {},
              body: JSON.stringify({
                number: 5,
                state: 'open',
                merged: false,
                draft: false,
                mergeable: true,
                html_url: 'https://gitea.corp.example/acme-corp/billing/pulls/5',
                user: { login: 'jane.doe' },
                head: { sha: HEAD_SHA, ref: 'feat/r2', repo: { id: 1, full_name: 'acme-corp/billing', html_url: 'https://gitea.corp.example/acme-corp/billing' } },
                base: { sha: BASE_SHA, ref: 'main', repo: { id: 1, full_name: 'acme-corp/billing', html_url: 'https://gitea.corp.example/acme-corp/billing' } },
              }),
            };
          }
          if (path.includes('/statuses')) return { status: 200, headers: {}, body: JSON.stringify(statuses) };
          if (path.includes('/reviews')) return { status: 200, headers: {}, body: '[]' };
          if (path.includes('/timeline')) return { status: 200, headers: {}, body: '[]' };
          if (path.includes('/issues/5/comments')) return { status: 200, headers: {}, body: JSON.stringify(issueComments) };
          return { status: 404, headers: {}, body: '{}' };
        },
      });

    const mixedA = [
      { id: 1, context: 'ci/gitea', status: 'success', created_at: '2026-12-28T10:00:00Z' },
      { id: 2, context: 'ci/gitea', status: 'failure', created_at: null },
      { id: 3, context: 'ci/gitea', status: 'success', created_at: '2026-12-28T10:01:00Z' },
    ];
    const mixedB = [mixedA[0], mixedA[2], mixedA[1]];
    const snapA = await makeGiteaStatusReader(mixedA).collectSnapshot('acme-corp/billing', 5, null, { includeDependents: false });
    const snapB = await makeGiteaStatusReader(mixedB).collectSnapshot('acme-corp/billing', 5, null, { includeDependents: false });
    expect(snapA.checks).toEqual([{ name: 'ci/gitea', state: 'FAILURE', appId: null }]);
    expect(snapB.checks).toEqual([{ name: 'ci/gitea', state: 'FAILURE', appId: null }]);

    const tiedMissingId = [
      { id: 1, context: 'ci/gitea', status: 'pending', created_at: '2026-12-28T10:00:00Z' },
      { context: 'ci/gitea', status: 'failure', created_at: '2026-12-28T10:00:00Z' },
      { id: 2, context: 'ci/gitea', status: 'success', created_at: '2026-12-28T10:00:00Z' },
    ];
    const snapTie = await makeGiteaStatusReader(tiedMissingId).collectSnapshot('acme-corp/billing', 5, null, { includeDependents: false });
    expect(snapTie.checks).toEqual([{ name: 'ci/gitea', state: 'FAILURE', appId: null }]);

    // 2) Gitea 拒絕 asOfInstant，且會讀取 /issues/{pr}/comments 保留受信任 Codex 配額失敗留言。
    const giteaWithFailureComment = makeGiteaStatusReader(
      [{ id: 10, context: 'ci/gitea', status: 'success', created_at: '2026-12-28T10:00:00Z' }],
      [
        {
          id: 99,
          user: { login: 'codex-bot' },
          body: 'You have reached your Codex usage limit for today.',
          created_at: '2026-12-28T10:05:00Z',
          updated_at: '2026-12-28T10:06:00Z',
        },
      ],
    );
    await expect(
      giteaWithFailureComment.collectSnapshot('acme-corp/billing', 5, codexPolicy, { includeDependents: false, asOfInstant: 1_000 }),
    ).rejects.toThrow(InputError);
    const snapGiteaCodex = await giteaWithFailureComment.collectSnapshot('acme-corp/billing', 5, codexPolicy, { includeDependents: false });
    expect(snapGiteaCodex.author).toBe('jane.doe');
    expect(snapGiteaCodex.reviews.length).toBe(1);
    expect(snapGiteaCodex.reviews[0]?.body).toContain('<!-- codex-pull-request-review-summary -->');
    expect(snapGiteaCodex.reviews[0]?.at).toBe('2026-12-28T10:06:00.000Z');

    // 3) GitLab 拒絕 asOfInstant、乾淨留言嚴格採用 created_at、解析受信任短 SHA 且不輸出非法短 SHA commit、並保留純文字 Codex 配額失敗留言。
    const shortSha = HEAD_SHA.slice(0, 7);
    const glReader = new GitLabForgeReader({
      host: 'gitlab.corp.example',
      allowedHosts: ['gitlab.corp.example'],
      transport: async ({ path }) => {
        if (path.endsWith('/api/v4/projects/acme-corp%2Fbilling-api')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              id: 1,
              path_with_namespace: 'acme-corp/billing-api',
              web_url: 'https://gitlab.corp.example/acme-corp/billing-api',
            }),
          };
        }
        if (path.endsWith('/merge_requests/9')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              iid: 9,
              state: 'opened',
              draft: false,
              work_in_progress: false,
              sha: HEAD_SHA,
              source_branch: 'feat/gl',
              target_branch: 'main',
              source_project_id: 1,
              target_project_id: 1,
              merge_status: 'can_be_merged',
              detailed_merge_status: 'mergeable',
              has_conflicts: false,
              merge_commit_sha: null,
              web_url: 'https://gitlab.corp.example/acme-corp/billing-api/-/merge_requests/9',
              author: { username: 'project_42_bot_1a2b' },
              updated_at: '2026-12-28T10:00:00Z',
              reviewers: [],
              diff_refs: { base_sha: BASE_SHA, head_sha: HEAD_SHA },
            }),
          };
        }
        if (path.endsWith(`/repository/commits/${shortSha}`)) {
          return { status: 200, headers: {}, body: JSON.stringify({ id: HEAD_SHA }) };
        }
        if (path.includes('/approvals')) return { status: 200, headers: {}, body: JSON.stringify({ approved_by: [] }) };
        if (path.includes('/notes')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify([
              {
                id: 1,
                system: false,
                author: { username: 'random_user' },
                body: `**Reviewed commit:** \`1234567\``,
                created_at: '2026-12-28T09:00:00Z',
                updated_at: '2026-12-28T12:00:00Z',
              },
              {
                id: 2,
                system: false,
                author: { username: 'codex-bot' },
                body: `**Reviewed commit:** \`${shortSha}\``,
                created_at: '2026-12-28T09:30:00Z',
                updated_at: '2026-12-28T12:30:00Z',
              },
              {
                id: 3,
                system: false,
                author: { username: 'codex-bot' },
                body: 'You have reached your Codex usage limits.',
                created_at: '2026-12-28T10:15:00Z',
                updated_at: '2026-12-28T10:20:00Z',
              },
            ]),
          };
        }
        if (path.includes('/discussions') || path.includes('/statuses') || path.includes('/reviewers')) {
          return { status: 200, headers: {}, body: '[]' };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    });
    await expect(
      glReader.collectSnapshot('acme-corp/billing-api', 9, codexPolicy, { includeDependents: false, asOfInstant: 1_000 }),
    ).rejects.toThrow(InputError);
    const glSnap = await glReader.collectSnapshot('acme-corp/billing-api', 9, codexPolicy, { includeDependents: false });
    expect(glSnap.author).toBe('project_42_bot_1a2b');
    expect(glSnap.reviews).toHaveLength(2);
    expect(glSnap.reviews[0]).toEqual({
      login: 'codex-bot',
      state: 'COMMENTED',
      commit: HEAD_SHA,
      body: `**Reviewed commit:** \`${shortSha}\``,
      at: '2026-12-28T09:30:00.000Z',
    });
    expect(glSnap.reviews[1]?.commit).toBe(UNKNOWN_COMMIT_SHA);
    expect(glSnap.reviews[1]?.body).toContain('<!-- codex-pull-request-review-summary -->');
    expect(glSnap.reviews[1]?.at).toBe('2026-12-28T10:20:00.000Z');

    // 4) StrictHttpClient 須將卡死的 DNS 解析納入 timeoutMs 期限。
    const dnsTimeoutClient = new StrictHttpClient({
      allowedHosts: ['api.example.com'],
      timeoutMs: 30,
      resolveHost: async () => await new Promise<string[]>(() => {}),
    });
    await expect(
      dnsTimeoutClient.request({ host: 'api.example.com', path: '/health' }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});
