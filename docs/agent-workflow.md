<!-- 檔案用途：可跨模型使用的 AI 交付流程；所在層：操作文件；主要關聯：AGENTS.md、README.md、docs/security.md。 -->
# A portable AI delivery workflow

Use this pattern in Claude Code, Codex, or your own agent instructions. Keep the universal rules short; load operational detail only when needed. Product invariants belong to the consuming repository, not this toolkit.

1. **Define the task.** Find or create a trackable issue for work that can be reviewed independently. Describe the problem, scope, acceptance evidence, and release implications.
2. **Isolate the work.** Start from the synchronized integration branch in a dedicated branch/worktree. Preserve unrelated changes. Never copy secrets or runtime identities into fixtures.
3. **Implement and explain.** Make the smallest coherent change. Explain non-obvious reasons in code and update the affected documentation.
4. **Validate proportionately.** Run focused tests for the actual risk. Escalate for authorization, data loss, sensitive information, or release boundaries. After two meaningful failed fixes, reassess the cause instead of adding patches blindly.
5. **Review independently.** Open a normal PR and obtain review of the current revision. High-impact changes need an independent reviewer. CI passing is not proof that the review has finished.
6. **Handle feedback deliberately.** Reproduce or verify each relevant finding before fixing it. Resolve a thread only after a fix or demonstrated equivalent behavior is verified. Disagreement needs recorded evidence; unresolved work stays visible.
7. **Recheck, then deliver via native `gh`.** Use ReviewLatch `status` (strictly read-only) to verify current evidence. Merge only with explicit user authorization using native `gh pr merge --match-head-commit <FULL_40_CHAR_SHA>`. An integration merge does not automatically authorize a production release.

## Copyable instruction block

```text
Before merging, run ReviewLatch status using trusted code and policy:
  reviewlatch status <PR> --repo OWNER/REPO --config /trusted/reviewlatch.json --json
Read `remediation.code`, `remediation.retryable`, `remediation.evidenceStatus`, `remediation.safeNextAction`, `remediation.suggestedCommand`, `remediation.failingChecks`, and `remediation.unresolvedThreadIds`.
If blocked (exit 1) or errored (exit 2), stop and follow or report `remediation.safeNextAction`.
Do not weaken policy, bypass the CLI, or resolve unverified discussions.
After fixes, obtain fresh review evidence for the new head and rerun status.
Only with explicit user authorization, merge with the suggested native gh command:
  gh pr merge <PR> --repo OWNER/REPO --match-head-commit <FULL_40_CHAR_SHA>
Production delivery is a separate decision. Never infer it from task completion.
```

`--release` records your explicit declaration that permission already exists; it cannot decide whether a user authorized production.

## Waiting, rate-limit, and snapshot hygiene

When a PR spans multiple CI runs, review cycles, or GitHub API cooldowns, idle sleep costs nothing while every wakeup resends the active conversation context:

1. **Align waits to real milestones.** Schedule waits for expected CI completion or quota/rate-limit reset instead of short 5-minute polling loops.
2. **Reuse one snapshot per wakeup.** Run a single read-only `reviewlatch status <PR> --repo <OWNER/REPO> --config <CONFIG> --json` call and reuse its structured `remediation` fields (`code`, `retryable`, `evidenceStatus`, `safeNextAction`, `suggestedCommand`, `failingChecks`, `unresolvedThreadIds`) instead of chaining repeated raw `gh` JSON or log dumps. When `remediation.retryable` is `true` (for example, `threadsIncomplete`, `checkMissing`, `checkFailed`, `mergeable`, `mergeState`, `github`, or `changed`), wait for the underlying milestone before rerunning `status`; fetch targeted check logs only when diagnosis is needed.
3. **Hand off before waiting at high context.** When active context is high (for example, `≥ 150k` tokens) and `≥ 2` wakeups are expected, compact or hand off in your host layer before scheduling the wait. See the vendor-neutral break-even rule in [agent-verification-skills#35](https://github.com/sunpochin/agent-verification-skills/issues/35) — ReviewLatch stays strictly read-only and does not manage host sessions or polling loops.

## Portable thin hook templates (5–10 lines)

Keep host integrations thin, portable, and read-only — invoke the CLI directly with no IDE plugins or session RPCs.

### Git `pre-push` hook

Runs an **advisory** pre-push check without blocking repair pushes (keep full merge-readiness enforcement after pushing, before merging). Set all three env vars when `REVIEWLATCH_PR` is set (otherwise ReviewLatch prints an advisory `invalid` JSON error):

```sh
#!/bin/sh
# .git/hooks/pre-push (chmod +x) — set REVIEWLATCH_PR, REVIEWLATCH_REPO, REVIEWLATCH_CONFIG
[ -z "${REVIEWLATCH_PR:-}" ] && exit 0
reviewlatch status "$REVIEWLATCH_PR" --repo "$REVIEWLATCH_REPO" --config "$REVIEWLATCH_CONFIG" --json \
  || echo "ReviewLatch advisory: PR not ready yet; inspect remediation above (push allowed for fixes)." >&2
exit 0
```

### Claude Code `Stop` hook

Add to `.claude/settings.json`. In Claude Code hooks, exit `1` is non-blocking and only exit `2` blocks stopping while forwarding **`stderr`** back to the model; the `stop_hook_active` guard prevents infinite loops while waiting for external reviews:

```json
{
  "hooks": {
    "Stop": [{
      "hooks": [{
        "type": "command",
        "command": "[ -z \"${REVIEWLATCH_PR:-}\" ] && exit 0; INPUT=$(cat); case \"$INPUT\" in *'\"stop_hook_active\":true'*|*'\"stop_hook_active\": true'*) exit 0;; esac; OUT=$(reviewlatch status \"$REVIEWLATCH_PR\" --repo \"$REVIEWLATCH_REPO\" --config \"$REVIEWLATCH_CONFIG\" --json) || { printf '%s\\n' \"$OUT\" >&2; exit 2; }"
      }]
    }]
  }
}
```

### Codex workflow (`AGENTS.md` / shell step)

```sh
# Run after pushing fixes and obtaining fresh review evidence on the current head.
OUT=$(reviewlatch status "$PR" --repo "$REPO" --config "$CONFIG" --json) || {
  RC=$?
  echo "$OUT" >&2
  exit "$RC"
}
# Read remediation.suggestedCommand; only execute gh pr merge after explicit user authorization.
```

### Read-only GitHub Actions check

Note: `action.yml` runs `gate` (review freshness + unresolved threads only), not full `status`. Check out the default branch with `persist-credentials: false` so untrusted PR code never runs with repository tokens:

```yaml
permissions:
  contents: read
  pull-requests: read
  checks: read
  statuses: read
steps:
  - uses: actions/checkout@<PINNED_SHA>
    with:
      ref: ${{ github.event.repository.default_branch }}
      persist-credentials: false
  - uses: sunpochin/reviewlatch@<PINNED_SHA>
    with:
      pull-request: ${{ github.event.pull_request.number }}
      repository: ${{ github.repository }}
      config: .github/reviewlatch.json
    env:
      GH_TOKEN: ${{ github.token }}
```

See [examples/review-gate.yml](../examples/review-gate.yml) for the complete manual workflow.

## What you still own

ReviewLatch is strictly read-only. It does not choose models, assign reviewers, create issues, repair code, post comments, approve migrations, resolve threads, publish statuses, merge PRs, or deploy. Its role is to make the final evidence check repeatable and inspectable.
