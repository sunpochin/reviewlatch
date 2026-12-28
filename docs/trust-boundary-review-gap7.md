<!-- 檔案用途：記錄 Gap 7 獨立信任邊界審查第 1 輪修補成果與第 2 輪因跨廠商額度耗盡而 fail-closed 暫停狀態；所在層：安全審查紀錄；主要關聯：src/adapters/contract.ts、src/server/app.ts、src/adapters/http.ts。 -->
# Trust-Boundary Security Review Log (Gap 7 / PR #44)

## Round 1 — Phase 1 Pure Contract & Server-Gate RFC (`src/adapters/contract.ts`, `docs/rfc-github-app-server-gate.md`)

Completed via cross-vendor independent security review and landed in commits `ff8f8f9`, `bd3194a`, and `4b5a790`:
- Separated read-only `ForgeReader` / `AsyncForgeReader` from CLI-only `ForgeAdapter` / `AsyncForgeAdapter` (`mergeHeadLocked`) so server-side Gate-Only workers cannot invoke merge endpoints at the type level.
- Enforced zero-I/O host allowlisting (`AllowedHostsByForge` + `normalizeAllowedHost`) blocking `.internal`, cluster/cloud metadata hosts, wildcard-DNS IP reflectors (`.nip.io`, `.sslip.io`, `.xip.io`, `.lvh.me`, `.localtest.me` including bare apexes), and 4-octet decimal/octal/hex IPv4 quads.
- Replaced ephemeral `503` webhook leases with a write-ahead durable dirty-target outbox persisted prior to `202 Accepted`, fresh Check Run `POST in_progress` invalidation, an App delivery poller, and bounded open-PR reconciliation sweeps.

## Round 2 — Server-Gate & Runtime Adapters (`src/server/*`, `src/adapters/{http,ghes,gitlab,gitea}.ts`, `deploy/*`)

- **Status**: **PENDING / FAIL-CLOSED ON CROSS-VENDOR QUOTA EXHAUSTION** (per Constitution Section 10 and `AGENTS.md`, no same-vendor fallback was substituted).
- **Observed blocker**:
  - Antigravity `agy` Claude & GPT models (`claude-opus-5-5-high`, `claude-sonnet-5-5-low`): `Weekly Limit Remaining 0%` (resets `2027-01-02 03:03 CST`), `Five Hour Limit Remaining: disabled`.
  - Local `codex` CLI: `You've hit your usage limit` (resets `07:00 CST`).
  - Local `claude` CLI: `Failed to authenticate: OAuth session expired and could not be refreshed`.
- **Required before merging PR #44**: Execute the independent Round 2 trust-boundary audit (`claude-opus-5-5-high` or another ready cross-vendor reviewer) over `src/server/*`, `src/adapters/*`, and `deploy/*` once quota resets or OAuth is re-authenticated.
