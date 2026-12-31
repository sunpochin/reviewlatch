<!-- 檔案用途：繁中專案入口；所在層：根目錄；主要關聯：README.md、CONTRIBUTING.md、AGENTS.md、TECHNICAL.md、docs/。 -->
# ReviewLatch 審查閂

**嚴格唯讀、確定性、Agent 優先的 PR 交付門閂 —— 加上 30 秒已合併 PR 歷史 X 光健檢。**

[![CI](https://img.shields.io/github/actions/workflow/status/sunpochin/reviewlatch/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/sunpochin/reviewlatch/actions)
[![npm](https://img.shields.io/npm/v/reviewlatch?style=flat-square&color=cb3837)](https://www.npmjs.com/package/reviewlatch)
![Runtime](https://img.shields.io/badge/node%20%3E%3D18%20%7C%20bun%20%3E%3D1.4.2-zero%20deps-0ea5e9?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-3b82f6?style=flat-square)

[English](README.md) · [參與貢獻](CONTRIBUTING.md) · [防膨脹憲法](AGENTS.md) · [設定說明](docs/configuration.md) · [Agent 工作流程](docs/agent-workflow.md) · [安全邊界](docs/security.md) · [150 倉實證審計](docs/empirical-150-audit.md)

## 30 秒唯讀健檢：掃描最近 20 筆已合併 PR

登入 [GitHub CLI](https://cli.github.com/) 後，**不修改任何 GitHub 資料**，直接檢查最近 20 筆已合併 PR 的審查、討論與 CI 證據：

<p align="center">
  <img src="assets/audit-history-demo.gif" alt="ReviewLatch audit-history 30 秒唯讀終端機示範" width="100%" />
</p>

```sh
# 透過 Node.js >=18（或 bunx）免安裝執行：
npx reviewlatch audit-history --repo OWNER/REPO --limit 20

# 套用受信任的 reviewlatch.json 政策掃描：
npx reviewlatch audit-history --repo OWNER/REPO --config /trusted/reviewlatch.json --limit 20 --json

# 或從本機 clone 搭配 Bun >=1.4.2 直接執行：
bun src/cli.ts audit-history --repo OWNER/REPO --limit 20
```

無設定檔的基線模式（省略 `--config`）會將未審查 `head`、過期核准、未解討論與任何非 `SUCCESS` 檢查（含 `SKIPPED`、`NEUTRAL`、`PENDING`）標記為缺口，並彙報未釘選 GitHub App ID 的傳統 Commit Status（`unpinned-checks`）。

> **為什麼重要 — 149 個不重複開源組織、2,980 筆已合併 PR 的匿名唯讀實證：**
> - 即使排除 CI 檢查，仍有 **57.7%**（1,720 / 2,980）存在人為審查或討論缺口。
> - **10.0%**（298 / 2,980）帶著未解討論串直接合併 —— 其中 **42.3%**（126 / 298）其實已經在確切的合併 `head` 上取得正式 `APPROVED`。
> - 光靠 GitHub `APPROVED` 擋不住未解討論與過期審查。*（無 `--config` 的嚴格基線無法區分維護者刻意直推與意外繞過；詳見 [完整報告](docs/empirical-150-audit.md)。）*

## ReviewLatch 的定位

ReviewLatch **不是**用來取代 GitHub Branch Protection 或另一個 AI Reviewer，而是**預設拒絕（fail-closed）、嚴格唯讀的確定性門閂**，在合併前驗證確切 commit 是否具備最新審查證據、全綠必要檢查與零未解討論：

| 層級 | 代表工具 | 解決的問題 | 缺少 ReviewLatch 時的盲區 |
| --- | --- | --- | --- |
| **AI Reviewer** | Gemini Code Assist、OpenAI Codex、Claude Code Review、CodeRabbit | 機率型程式碼審查與建議 | Agent 審完後又推送修補 commit，CI 轉綠便以過期審查直接合併。 |
| **GitHub Rulesets** | Branch Protection、Dismiss stale reviews、Required checks | 伺服器端分支權威規則 | 無法回溯審計已合併歷史；缺乏本地唯讀合併前檢查來提供 Agent 可執行的明確缺口資訊。 |
| **企業級 Merge Queue** | Palantir Policy-Bot、Mergify、Aviator、Graphite | 組織級審批矩陣與合併佇列 | 需要 SaaS／自架 GitHub App 與寫入權限；對個人與小團隊過於沉重。 |
| **ReviewLatch** | `reviewlatch`（零依賴、純唯讀 CLI + Action） | 確定性唯讀交付門閂 + 30 秒歷史 X 光 | 透過 `gh` 在本機或 CI 執行，驗證 `HEAD == 已審版本`、討論串與釘選 App ID，輸出英文／JSON 診斷與 exit `0`/`1`/`2`。 |

<p align="center">
  <img src="assets/hero-latch-flow.svg" alt="ReviewLatch 交付門閂與最後一哩風險總覽" width="100%" />
</p>

## 30 秒離線試跑

不需 GitHub 憑證或網路即可重播合成範例：

```sh
git clone https://github.com/sunpochin/reviewlatch.git
cd reviewlatch
bun run demo
bun src/cli.ts check --config examples/reviewlatch.json --snapshot examples/stale.json
bun run demo:audit
bun run test
```

`ready` 範例回傳 exit `0`；過期審查與歷史審計範例回傳 exit `1`；無效輸入或 API 錯誤回傳 exit `2`。加上 `--json` 可取得機器可讀的純英文 JSON 輸出與 `remediation` 欄位。

## 檢查項目

| 條件 | 行為 |
| --- | --- |
| 審查版本 | 團隊模式（`review.minimum >= 1`）要求受信任且非作者的正式 `APPROVED` 涵蓋確切 `head`；變更 base 分支會使先前的審查失效。單人維護模式（`review.minimum: 0`、`review.logins: []`）略過核准數，但保留其餘所有門閂。 |
| 審查意見 | 未解討論串與尚未解除的 `CHANGES_REQUESTED` 會阻擋放行。 |
| 必要 CI | 所有設定的檢查都必須成功，並可釘選 GitHub App ID；遺失、略過、中立或未知結果一律阻擋。 |
| 合併就緒 | PR 必須為開啟中、非草稿、符合允許的 base 分支、無衝突，且 GitHub 回報 `CLEAN`。 |
| 發布邊界 | 設定於 `releaseBranches` 的目標分支必須明確傳入 `--release` 宣告已獲授權。 |
| 相依 PR | 若有其他開啟中的 PR 以本分支為 base，會阻擋合併；ReviewLatch 絕不自動改 base 或刪分支。 |
| 版本穩定性 | 蒐集證據前後各讀一次 PR revision，只要發生漂移即 fail closed（`changed`）。 |

ReviewLatch 嚴格唯讀，屬於協作 Agent 與人類的額外防線，而非存取控制邊界。請持續啟用 GitHub Branch Protection 與 Rulesets；詳見 [安全限制](docs/security.md) 與 [防膨脹憲法](AGENTS.md)。

## 貼進 `CLAUDE.md` / `AGENTS.md` / `.cursorrules`

將以下段落貼進你的 AI Coding Agent 指令，避免在過期審查或未解討論下直接合併：

```markdown
Before merging any PR:
1. Run `reviewlatch status <PR> --repo OWNER/REPO --config /trusted/reviewlatch.json --json`.
2. Stop immediately if exit code is non-zero or `decision.ready !== true`, and follow `remediation.safeNextAction` / `remediation.suggestedCommand` (pass `--release` only when targeting a configured release branch with explicit authorization).
3. Only with explicit user merge authorization, run the suggested native `gh` command:
   `gh pr merge <PR> --repo OWNER/REPO --match-head-commit <FULL_40_CHAR_SHA>`
```

`check`、`status`、`gate`、`threads` 與 exit-`2` 錯誤的 `--json` 輸出皆包含確定性的 `remediation` 物件（`code`、`retryable`、`evidenceStatus`、`safeNextAction`、`suggestedCommand`、`failingChecks`、`unresolvedThreadIds`）。5–10 行的可攜式薄掛鉤範本（Git `pre-push`、Claude Code `Stop` hook、Codex 工作流程、唯讀 GitHub Actions）請見 [Agent 工作流程](docs/agent-workflow.md#portable-thin-hook-templates-510-lines)。

## 接到實際 PR

安裝並登入 [GitHub CLI](https://cli.github.com/)（只需唯讀權限：`contents: read`、`pull-requests: read`、`checks: read`、`statuses: read`）。目前僅支援 **github.com**。

團隊核准模式請參考 `examples/reviewlatch.json`（`review.minimum >= 1`）；單人維護者＋AI 模式可參考本專案自身 dogfooding 的 [reviewlatch.json](reviewlatch.json)（`review.minimum: 0`、`review.logins: []`，保留釘選 CI、零未解討論、零 `CHANGES_REQUESTED` 與 `MERGEABLE` / `CLEAN` 檢查）。

> **為什麼「等待審查完成」與「單次快照門閂」同樣重要（匿名案例）：** 在單人維護者＋AI 工作流中，曾有 Agent 推完修正後見 CI 轉綠便在 39 秒內合併，錯過了 24 秒後才送達的 3 條新審查討論。ReviewLatch 是單次快照驗證器：`status` 會確定性阻擋**蒐集當下已存在**的未解討論、`CHANGES_REQUESTED` 與版本漂移，但無法攔截蒐集或合併後才抵達的新回饋（詳見 [競態限制](docs/security.md#remaining-race-window)）。請將「等待審查完成」與執行門閂分離，並搭配 `audit-history` 稽核事後缺口。

```sh
# 將以下範例代換為你的 repo 與 PR 編號（所有指令皆嚴格唯讀）。
bun src/cli.ts status 42 --repo OWNER/REPO --config /trusted/reviewlatch.json
bun src/cli.ts threads 42 --repo OWNER/REPO --config /trusted/reviewlatch.json
bun src/cli.ts gate 42 --repo OWNER/REPO --config /trusted/reviewlatch.json

# 僅在 status 回傳 exit 0 且獲得使用者明確授權後，以原生 gh 合併：
gh pr merge 42 --repo OWNER/REPO --match-head-commit FULL_40_CHARACTER_HEAD_SHA
```

`gate` 僅檢查審查新鮮度與討論狀態，刻意不等待 CI 與可合併性，避免自我死結。ReviewLatch **永遠不會**留言、解決討論、發佈 commit status 或執行合併。

## GitHub Actions

使用嚴格唯讀的 [composite action](action.yml) 並釘選 commit SHA；完整手動範例見 [examples/review-gate.yml](examples/review-gate.yml)。切勿在具備權限的工作流程中執行不受信任的 PR 程式碼。

可攜式交付流程見 [Agent 工作流程](docs/agent-workflow.md)，零依賴 Node/Bun ESM API 見 [函式庫整合](docs/library.md)。

## 配套生態系

| 層級 | 儲存庫 | 核心焦點 |
| --- | --- | --- |
| 1. 行為方法論 | [`sunpochin/agent-verification-skills`](https://github.com/sunpochin/agent-verification-skills) | 可攜式驗證手冊（`awm-*`），涵蓋上手、除錯、審查證據、前端檢查與 Skill 安全 |
| 2. Session 延續性 | [`sunpochin/antigravity-session-radar`](https://github.com/sunpochin/antigravity-session-radar) | 亞秒級 Session 探勘、安全閘門平行續跑與 `O(1)` 自動封存 |
| 3. 交付門閂 | [`sunpochin/reviewlatch`](https://github.com/sunpochin/reviewlatch) | 嚴格唯讀、確定性 PR 交付門閂與 `audit-history` X 光健檢（本專案） |

## 參與貢獻與授權

發 PR 前請先閱讀 [AGENTS.md](AGENTS.md)（防膨脹憲法）與 [CONTRIBUTING.md](CONTRIBUTING.md)；測試在 Bun 中以零依賴、免 GitHub token 方式執行。

修改程式碼前請閱讀 [TECHNICAL.md](TECHNICAL.md)。MIT © 2026 sunpochin，來源說明見 [NOTICE.md](NOTICE.md)。
