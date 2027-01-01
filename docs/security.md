<!-- 檔案用途：界定信任來源與保護範圍；所在層：安全文件；主要關聯：github.ts、action.yml、AGENTS.md。 -->
# Security model and limitations

ReviewLatch is a **strictly read-only** verifier that helps cooperating developers and coding agents catch missing, stale, or incomplete PR evidence before merging. It is not a sandbox, a GitHub ruleset, or proof of correctness. An actor who bypasses the CLI, edits its policy, controls a trusted reviewer, or uses administrative privileges is outside this boundary.

## Trusted inputs

- The executable and policy must come from a trusted, reviewed revision.
- Reviewer logins must identify people or integrations your team trusts.
- Prefer GitHub App-pinned required checks. A name-only classic status can be created by other actors with status-write access.
- GitHub CLI authentication supplies read authority only (`contents: read`, `pull-requests: read`, `checks: read`, `statuses: read`). ReviewLatch never requests write permissions and never mutates GitHub or local host state.

## Failure behavior

Incomplete API responses, invalid data, missing pagination cursors, unknown merge states, duplicate node IDs, GraphQL responses with own `errors` properties, and required checks that did not succeed stop the operation fail-closed. Canonical repository mismatches (for example, renamed or redirected repositories where GitHub returns a different `nameWithOwner`) also fail closed with `repoMismatch` rather than silently following redirects. No missing list is treated as an empty list. `collectSnapshot` reads the PR revision before and after evidence collection and fails with `changed` if head, base, branch names, draft state, or open state drifted.

## Remaining race window

Because ReviewLatch is strictly read-only, merge execution belongs to GitHub or native `gh pr merge --match-head-commit <SHA>`. GitHub's merge endpoint atomically compares the head SHA, not the full set of review threads, reviewer states, and base SHA. Those can change after ReviewLatch reads them. Branch protection, required approvals/checks, conversation resolution, and up-to-date-branch rules must enforce your server-side policy.

Base-branch retargeting requires a new review. Configure GitHub's strict/up-to-date requirements if your project requires validation against the latest base.

## Actions boundary

Use a pinned ReviewLatch commit and trusted configuration from the default branch. Keep workflow permissions strictly read-only (`contents: read`, `pull-requests: read`, `checks: read`, `statuses: read`). Never execute untrusted PR code in privileged workflows. Tokens must be provided via `GH_TOKEN`; never place credentials in policy, snapshots, argv, or commits. Shell arguments in the action are passed through quoted environment variables.

No tests merge real PRs. Synthetic tests cover policy, pagination, stale evidence, changed revisions, read-only enforcement, and the Layer 2 whitebox adversarial corpus (see [Layer 2 Security Audit](security-audit-layer2.md)).

For a sensitive vulnerability, use GitHub's private vulnerability reporting if enabled, or contact the maintainer through the public profile to arrange a private channel. Do not post secrets or private repository data in public issues.
