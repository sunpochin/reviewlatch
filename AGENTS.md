<!-- 檔案用途：本工具的協作不變量與防膨脹憲法；所在層：根目錄；主要關聯：TECHNICAL.md、docs/security.md。 -->
# Contributor Instructions & Anti-Bloat Constitution

## 1. Core Identity & Threat Model

ReviewLatch is a **strictly read-only, deterministic, agent-first PR delivery latch** (plus a lean read-only `audit-history` X-ray).

- **Threat model**: a local cooperating developer / AI coding agent CLI and CI verifier.
- **Not** an adversarial multi-tenant sandbox, **not** an access-control boundary, and **not** a server-side enforcement engine. GitHub Branch Protection and Rulesets remain the server-side authority.

## 2. Anti-Bloat Constitution (Explicit Non-Goals — Do Not Expand Into These)

Any agent or contributor proposing a change MUST stay inside these boundaries:

- **Strictly read-only**: Never add GitHub mutations (`merge`, PR comments, review posting, thread resolution/replies, status publishing, label edits, auto-merge, or review requests) or host-state file writers. Emit actionable commands (for example, `gh pr merge <N> --repo <OWNER/REPO> --match-head-commit <SHA>`) for authorized humans or native `gh`.
- **No unstructured bot-prose / Markdown parsers**: Never add free-text comment regexes, custom CommonMark parsers, or vendor-specific AI bot prose heuristics. Rely only on structured GitHub API signals and deterministic `HEAD`-bound execution evidence. *(Existing legacy bot parsers in `src/gate.ts` are frozen/deprecated pending P1 removal in #58.)*
- **No misaligned red-team / Unicode security theater**: Do not add homoglyph folding maps, multi-pass HTML entity decoders, or large adversarial red-team suites targeting hostile untrusted commenters. Test real fail-closed invariants only.
- **No parallel-language test replicas**: Test TypeScript directly in TypeScript (`bun run test`); never maintain Python or other-language replica suites mirroring TypeScript core logic.
- **English-only CLI runtime; decoupled README translations**: CLI stdout/stderr, JSON keys, and `action.yml` validation errors are English-only. Human-facing README translations (`README.zh-TW.md`) use `README.md` as Single Source of Truth and stay frozen during active refactors.
- **Zero IDE/host coupling**: Never embed Antigravity/Compaction Guard plugins, session state machines, or host-specific RPC/workflow scripts. Integrate via 5–10 line portable thin hooks.
- **No speculative enterprise/research bloat**: Do not add speculative multi-forge RFCs (GHES/GitLab/Gitea), server-side GitHub App frameworks, doc-gardening daemons, finding-to-rule compilers, SARIF export, or multi-thousand-line batch OSS scraping scripts.

## 3. Pre-Change Anti-Bloat Review Checklist

Before adding any file, subcommand, flag, policy field, or more than 100 lines, reviewers and agents MUST check and justify in the PR:

- [ ] Does this preserve strictly read-only, deterministic, fail-closed semantics?
- [ ] Can this be solved by deleting or simplifying existing code instead of adding a new abstraction or flag?
- [ ] Does it fit the cooperating-agent/CI threat model (not misaligned security theater or host coupling)?
- [ ] Does it avoid duplicating GitHub Rulesets or native `gh` CLI behavior?
- [ ] Does it keep zero runtime and zero dev dependencies?

## 4. Engineering Invariants

- Read `TECHNICAL.md` and only the relevant module before editing.
- Preserve two-layer isolation: pure zero-I/O decision core (`src/index.ts`, `src/model.ts`, `src/policy.ts`, `src/checks.ts`, `src/readiness.ts`, `src/gate.ts`, `src/history.ts`) vs read-only GitHub adapter (`src/github.ts`) and read-only CLI (`src/cli.ts`, `src/bin.ts`, `src/messages.ts`).
- Fail closed on missing, malformed, or drifting evidence (`exit 1` blocked, `exit 2` error); never add silent waivers.
- Use fictitious identities and synthetic data only in tests; never copy private project names, history, operational identifiers, tokens, or real snapshots.
- Explain non-obvious rationale with Traditional Chinese comments. Human-maintained files start with a `檔案用途：` navigation header in lines 1–5 (strict JSON and standard license text are exempt).
- Keep changes isolated in a feature branch, run `bun run test`, `bun run build`, `bun run demo`, and `bun run smoke:node`, document actual verification, and never claim live GitHub execution or real merges when only mocks or offline fixtures ran.
- Release, publication, or destructive operations require explicit user authorization; never infer production authorization from a passing test.
