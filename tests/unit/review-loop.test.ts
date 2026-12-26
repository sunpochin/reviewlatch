/* 檔案用途：驗證獨立審查 payload、停損決策、行內 thread 降級與預設 dry-run 寫入邊界；所在層：單元測試；主要關聯：review-loop.ts、review-post.ts。 */
import { expect, test } from 'bun:test';
import {
  assertNoGeminiCommand,
  buildInlineThreadApiArgs,
  evaluateRoundDecision,
  formatPrSummaryComment,
  isBlockingFinding,
  validateReviewPayload,
} from '../../src/review-loop.ts';
import { validateReplyBody } from '../../src/threads-write.ts';
import { OperationError } from '../../src/github.ts';
import { postReviewRound } from '../../src/review-post.ts';
import { HEAD, BASE } from '../fixtures.ts';

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    prNumber: 42,
    round: 1,
    maxRounds: 3,
    headSha: HEAD,
    baseRef: 'main',
    mergeBaseSha: BASE,
    reviewerModel: 'reviewer-model-example',
    implementerModel: 'implementer-model-example',
    reviewerContext: 'clean-subagent',
    checkedAreas: ['input validation', 'error handling'],
    verificationCommands: ['bun run test'],
    limitations: ['synthetic test only'],
    findings: [],
    ...overrides,
  };
}

test('validates payload, rejects @codex mentions, and classifies impact-class P2 as blocking', () => {
  const valid = validateReviewPayload(
    basePayload({
      findings: [
        {
          severity: 'P2',
          impactClass: true,
          path: 'src/example.ts',
          line: 12,
          title: 'Missing guard',
          detail: 'Unchecked bounds on input slice.',
          suggestedFix: 'Validate bounds before slicing.',
        },
        {
          severity: 'P3',
          impactClass: false,
          path: 'src/style.ts',
          title: 'Minor naming',
          detail: 'Variable could be clearer.',
          suggestedFix: 'Rename variable.',
        },
      ],
    }),
  );
  expect(valid.findings.filter(isBlockingFinding)).toHaveLength(1);

  expect(() =>
    validateReviewPayload(basePayload({ baseRef: '@codex review please' })),
  ).toThrow();
  expect(() =>
    validateReviewPayload(basePayload({ maxRounds: 4 })),
  ).toThrow();
  expect(() =>
    validateReviewPayload(basePayload({ previousCommentUrl: 'https://github.com/example-org/example-app/pull/42#issuecomment-1' })),
  ).toThrow();
  expect(() =>
    validateReviewPayload(basePayload({ round: 2, previousCommentUrl: 'javascript:alert(1)' })),
  ).toThrow();
  expect(
    validateReviewPayload(basePayload({ round: 2, previousCommentUrl: 'https://github.com/example-org/example-app/pull/42#issuecomment-1' })).previousCommentUrl,
  ).toBe('https://github.com/example-org/example-app/pull/42#issuecomment-1');
  expect(() =>
    validateReviewPayload(
      basePayload({
        findings: [
          {
            severity: 'P1',
            impactClass: false,
            path: '../outside.ts',
            title: 'Bad path',
            detail: 'Traversal path.',
            suggestedFix: 'Use repo-relative path.',
          },
        ],
      }),
    ),
  ).toThrow();
});

test('enforces stop-loss at round 3 and escalates fixer from round 2', () => {
  const blocking = [
    {
      severity: 'P1' as const,
      impactClass: false,
      path: 'src/a.ts',
      title: 'Bug',
      detail: 'Fails edge case.',
      suggestedFix: 'Handle edge case.',
    },
  ];
  expect(evaluateRoundDecision({ round: 1, maxRounds: 3, findings: blocking }).nextFixerRole).toBe('implementer');
  expect(evaluateRoundDecision({ round: 2, maxRounds: 3, findings: blocking }).nextFixerRole).toBe('escalated');
  expect(evaluateRoundDecision({ round: 3, maxRounds: 3, findings: blocking }).action).toBe('stop_loss');
  expect(evaluateRoundDecision({ round: 1, maxRounds: 3, findings: [] }).action).toBe('clean');
  expect(evaluateRoundDecision({ round: 1, maxRounds: 3, findings: blocking, headAdvanced: false }).action).toBe('needs_owner_decision');
});

test('postReviewRound dry-run performs zero writes and execute posts summary + line fallback', () => {
  const payload = validateReviewPayload(
    basePayload({
      findings: [
        {
          severity: 'P1',
          impactClass: false,
          path: 'src/a.ts',
          line: 99,
          title: 'Off-diff line',
          detail: 'Line outside hunk triggers file-level fallback.',
          suggestedFix: 'Add missing check.',
        },
      ],
    }),
  );

  let called = 0;
  const dry = postReviewRound(() => { called += 1; return {}; }, 'example-org/example-app', payload, { execute: false });
  expect(dry.dryRun).toBe(true);
  expect(dry.blockingFindingsCount).toBe(1);
  expect(called).toBe(0);

  const summary = formatPrSummaryComment(payload);
  expect(summary).toContain('agy-review-state:v1');

  const calls: string[][] = [];
  const res = postReviewRound(
    (args) => {
      calls.push(args);
      if (args[0]!.includes('/issues/42/comments')) return { html_url: 'https://github.com/example-org/example-app/pull/42#issuecomment-1' };
      if (args.some((a) => a.startsWith('line='))) throw new OperationError('github', { invalidLine: true });
      return { html_url: 'https://github.com/example-org/example-app/pull/42#discussion_r1' };
    },
    'example-org/example-app',
    payload,
    { execute: true },
  );

  expect(res.dryRun).toBe(false);
  expect(res.summaryUrl).toContain('issuecomment-1');
  expect(res.failedThreads).toHaveLength(0);
  expect(res.postedThreads).toEqual([
    { path: 'src/a.ts', line: null, level: 'file', url: 'https://github.com/example-org/example-app/pull/42#discussion_r1' },
  ]);
  expect(calls.length).toBe(3);

  // 非明確 422 行號拒絕（例如 timeout 或一般 github 錯誤）不可退回檔案層級重送，避免產生雙重未結案 thread。
  const ambiguousCalls: string[][] = [];
  const failed = postReviewRound(
    (args) => {
      ambiguousCalls.push(args);
      if (args[0]!.includes('/issues/42/comments')) return { html_url: 'https://github.com/example-org/example-app/pull/42#issuecomment-2' };
      throw new OperationError('github');
    },
    'example-org/example-app',
    payload,
    { execute: true },
  );
  expect(failed.postedThreads).toEqual([]);
  expect(failed.failedThreads).toHaveLength(1);
  expect(ambiguousCalls.length).toBe(2);

  const fileArgs = buildInlineThreadApiArgs({ owner: 'example-org', name: 'example-app' }, payload, payload.findings[0]!, '/tmp/body.md', true);
  expect(fileArgs).toContain('subject_type=file');
});

test('antigravity plugin documents conditional compaction-guard auto-continue with fail-closed idle gates and no personal paths', async () => {
  // 確保跨專案共用的 Antigravity 外掛維持條件式 auto_continue、遇停損/授權閘門必退回 --mode idle，且不洩漏個人本機絕對路徑。
  const skillText = await Bun.file(new URL('../../integrations/antigravity-plugin/skills/agy-pr-review-loop/SKILL.md', import.meta.url)).text();
  const readmeText = await Bun.file(new URL('../../integrations/antigravity-plugin/README.md', import.meta.url)).text();

  for (const doc of [skillText, readmeText]) {
    expect(doc).toContain('檔案用途：');
    expect(doc).toContain('auto_continue');
    expect(doc).toContain('--mode continue');
    expect(doc).toContain('--mode idle');
    expect(doc).not.toMatch(/\/(?:Users|home)\/(?!example(?:\/|\b))[^/\s]+/);
  }
  expect(skillText).toContain('round >= 3');
  expect(skillText).toContain('Never infer new merge or release authorization from a session handoff.');

  // 強制改用檔案參數（--anchor-file / --continue-prompt-file / --body-file），防止自然語言透過 shell heredoc 或 inline 參數誤觸 Host 靜態指令安全掃描器。
  expect(skillText).toContain('--anchor-file');
  expect(skillText).toContain('--continue-prompt-file');
  expect(skillText).toContain('--body-file');
  expect(readmeText).toContain('--anchor-file');
  expect(readmeText).toContain('--continue-prompt-file');
  expect(skillText).not.toMatch(/--continue-prompt\s+["'<]/);
  expect(skillText).not.toMatch(/--reply\s+["'<]/);
});

test('antigravity plugin defines opt-in cross-vendor BLOCKED_GATE re-review and quota fallback', async () => {
  // 驗證公開外掛同時具備跨廠商複審、配額降級、工作樹隔離唯讀旗標，以及不主動張貼 @codex 觸發留言。
  const skillText = await Bun.file(new URL('../../integrations/antigravity-plugin/skills/agy-pr-review-loop/SKILL.md', import.meta.url)).text();
  const readmeText = await Bun.file(new URL('../../integrations/antigravity-plugin/README.md', import.meta.url)).text();
  const workflowText = await Bun.file(new URL('../../integrations/antigravity-plugin/workflows/agy-pr-review-loop.py', import.meta.url)).text();

  for (const doc of [skillText, readmeText]) {
    expect(doc).toContain('BLOCKED_GATE');
    expect(doc).toContain('credit balance');
    expect(doc).toContain('--sandbox read-only');
    expect(doc).toContain('--disallowedTools Edit,Write,NotebookEdit,Bash');
    expect(doc).toContain('ReviewRoundPayload.reviewerModel');
    expect(doc).toContain('gemini-code-assist[bot]');
    expect(doc).not.toContain('@codex review');
  }
  expect(skillText).toContain('Quota / availability fallback chain');
  expect(skillText).toContain('strictly **read-only**');
  expect(skillText).toContain('trigger_gemini_review');
  expect(readmeText).toContain('trigger_gemini_review');

  expect(workflowText).toContain('ALLOWED_REVIEW_VENDORS');
  expect(workflowText).toContain('ALLOWED_FIXER_VENDORS');
  expect(workflowText).toContain('cross_vendor_review');
  expect(workflowText).toContain('cross_vendor_order');
  expect(workflowText).toContain('trigger_gemini_review');
  expect(workflowText).toContain('build_gemini_assist_prompt');
  expect(workflowText).toContain('GEMINI_ASSIST_SCHEMA');
  expect(workflowText).toContain('--sandbox read-only');
  expect(workflowText).toContain('--disallowedTools Edit,Write,NotebookEdit,Bash');
  expect(workflowText).toContain('ReviewRoundPayload.reviewerModel');
  expect(workflowText).toContain('ReviewRoundPayload.limitations');
  expect(workflowText).not.toContain('@codex review');

  // 確保跨廠商複審指令出現在 write payload 與 finish 之前，避免先結束才檢查 cross_vendor_block。
  const crossIdx = workflowText.indexOf('Cross-vendor second opinion is ENABLED');
  const blockIdx = workflowText.indexOf('{cross_vendor_block}');
  const finishIdx = workflowText.indexOf('Return REVIEW_SCHEMA JSON via finish.');
  expect(crossIdx).toBeGreaterThan(-1);
  expect(blockIdx).toBeGreaterThan(crossIdx);
  expect(finishIdx).toBeGreaterThan(blockIdx);

  // 直接以 Python 驗證 require_vendor_order、strict bool、fixer_vendor 過濾與 build_review_prompt 渲染結果。
  const repoCwd = Bun.fileURLToPath(new URL('../../', import.meta.url));
  const prefixEnd = workflowText.indexOf('PREPARE_SCHEMA =');
  expect(prefixEnd).toBeGreaterThan(0);
  const pyCheck = `
import os, json, re, shlex, shutil, tempfile
from urllib.parse import urlparse
args = {"pr_number": 7, "worktree_path": os.getcwd(), "repo_slug": "example-org/example-app", "cross_vendor_order": None, "fixer_vendor": "codex", "cross_vendor_review": True}
${workflowText.slice(workflowText.indexOf('ALLOWED_MODELS ='), prefixEnd)}
assert cross_vendor_review is True
assert effective_vendor_order == ["claude", "gemini", "alternate", "self"], effective_vendor_order
assert require_vendor_order(["claude", "claude", "self"]) == ["claude", "self"]
for bad in [[], None, "codex", ["unknown"], ["CODEX"], [True]]:
    try:
        require_vendor_order(bad)
        raise AssertionError(f"should fail: {bad!r}")
    except ValueError:
        pass

# 驗證 build_review_prompt：claude 命令不含雙引號內嵌 q_wt、步驟順序正確、無 self 時步驟 7 顯式 fail-closed
special_wt = "/tmp/wt-$(echo pwn) spaced"
prompt_fail_closed = build_review_prompt(
    active_pr=7, q_repo="example-org/example-app", q_wt=shlex.quote(special_wt),
    q_cfg="reviewlatch.json", q_cli="src/cli.ts", q_base="main", base_ref="main",
    head_sha="a" * 40, merge_base_sha="b" * 40, round_idx=1, max_rounds=3,
    payload_path="/tmp/r1.json", high_risk=False, previous_comment_url=None,
    cross_vendor_review=True, effective_vendor_order=["claude", "codex"], fixer_vendor="gemini",
)
assert "--disallowedTools Edit,Write,NotebookEdit,Bash" in prompt_fail_closed
claude_line = next(ln for ln in prompt_fail_closed.splitlines() if "claude -p" in ln)
assert shlex.quote(special_wt) in claude_line.split("&&", 1)[0]
assert shlex.quote(special_wt) not in claude_line.split("claude -p", 1)[1]
assert "7. Unless Step 4 failed closed without a reviewer" in prompt_fail_closed
assert prompt_fail_closed.index("4. Cross-vendor") < prompt_fail_closed.index("7. Unless Step 4")
assert prompt_fail_closed.index("7. Unless Step 4") < prompt_fail_closed.index("Return REVIEW_SCHEMA JSON via finish.")

prompt_disabled = build_review_prompt(
    active_pr=7, q_repo="example-org/example-app", q_wt=shlex.quote(special_wt),
    q_cfg="reviewlatch.json", q_cli="src/cli.ts", q_base="main", base_ref="main",
    head_sha="a" * 40, merge_base_sha="b" * 40, round_idx=1, max_rounds=3,
    payload_path="/tmp/r1.json", high_risk=False, previous_comment_url=None,
    cross_vendor_review=False, effective_vendor_order=[], fixer_vendor="gemini",
)
assert "4. Classify findings" in prompt_disabled
assert "6. Write payload JSON" in prompt_disabled
assert "Unless Step 4 failed closed" not in prompt_disabled
assert trigger_gemini_review is False

gemini_prompt = build_gemini_assist_prompt(
    active_pr=7, q_repo="example-org/example-app", q_wt=shlex.quote(special_wt),
    q_cfg="reviewlatch.json", q_cli="src/cli.ts", head_sha="a" * 40, round_idx=1, max_rounds=3,
)
assert "gemini-code-assist[bot]" in gemini_prompt
assert "inline_comment_count == 0" in gemini_prompt
assert "unresolved_thread_count == 0" in gemini_prompt
assert "GEMINI_ASSIST_SCHEMA" in gemini_prompt
`;
  const proc = Bun.spawnSync(['python3', '-B', '-c', pyCheck], {
    cwd: repoCwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(proc.exitCode).toBe(0);

  // 驗證 cross_vendor_review 與 trigger_gemini_review 拒絕字串布林值、不合法 fixer_vendor 與過濾後空清單。
  for (const [badArgs, expectedMsg] of [
    [{ pr_number: 7, worktree_path: repoCwd, repo_slug: 'example-org/example-app', cross_vendor_review: 'false' }, 'cross_vendor_review must be a boolean'],
    [{ pr_number: 7, worktree_path: repoCwd, repo_slug: 'example-org/example-app', trigger_gemini_review: 'true' }, 'trigger_gemini_review must be a boolean'],
    [{ pr_number: 7, worktree_path: repoCwd, repo_slug: 'example-org/example-app', trigger_gemini_review: 1 }, 'trigger_gemini_review must be a boolean'],
    [{ pr_number: 7, worktree_path: repoCwd, repo_slug: 'example-org/example-app', fixer_vendor: 'openai' }, 'fixer_vendor must be one of'],
    [{ pr_number: 7, worktree_path: repoCwd, repo_slug: 'example-org/example-app', cross_vendor_review: true, fixer_vendor: 'codex', cross_vendor_order: ['codex'] }, 'no eligible reviewer'],
  ] as const) {
    const errCheck = `
import os, json, re, shlex, shutil, tempfile
from urllib.parse import urlparse
args = json.loads(${JSON.stringify(JSON.stringify(badArgs))})
${workflowText.slice(workflowText.indexOf('ALLOWED_MODELS ='), prefixEnd)}
`;
    const badProc = Bun.spawnSync(['python3', '-B', '-c', errCheck], {
      cwd: repoCwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(badProc.exitCode).not.toBe(0);
    expect(badProc.stderr.toString()).toContain(expectedMsg);
  }
});

test('assertNoGeminiCommand blocks /gemini slash commands while allowing benign repo and config paths', () => {
  for (const cmd of [
    '/gemini review',
    '/gemini summary',
    '/gemini help',
    '/gemini',
    'Please check\n  /gemini\nthanks',
    '/<!-- x -->gemini review',
    '&#47;gemini review',
    '/\u0261em\u0456n\u0456 review',
  ]) {
    expect(() => assertNoGeminiCommand(cmd, 'detail')).toThrow('geminiCommand:detail');
  }
  expect(() => validateReviewPayload(basePayload({ baseRef: '/gemini review' }))).toThrow('geminiCommand:baseRef');
  expect(() => validateReplyBody('Fixed in abcdef1\n/gemini review')).toThrow('geminiCommand:reply');

  for (const benign of [
    '.gemini/agents/foo.md',
    'google-gemini/gemini-cli',
    '/Users/example/.gemini/config',
    '/gemini/foo.ts',
    'Fixed in abcdef1: verified with gemini-code-assist checks.',
  ]) {
    expect(() => assertNoGeminiCommand(benign, 'detail')).not.toThrow();
    expect(() => validateReplyBody(benign)).not.toThrow();
  }
});
