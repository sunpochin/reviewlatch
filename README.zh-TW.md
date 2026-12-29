<!-- 檔案用途：繁中專案入口；所在層：根目錄；主要關聯：README.md、CONTRIBUTING.md、docs/agent-workflow.md。 -->
# ReviewLatch 審查閂

> [!NOTE]
> 本繁體中文說明文件於重構期間暫時凍結，以 [`README.md`](README.md)（英文版）作為唯一真相來源（Single Source of Truth）；待核心瘦身與 `--json` 規格定案後將一次性批次同步。

**跨模型 AI Coding 工作流的最後一哩安全栓 —— 加上 30 秒歷史照妖鏡，只讓確實審過目前版本的 PR 合併。**

[English](README.md) · [參與貢獻](CONTRIBUTING.md) · [設定說明](docs/configuration.md) · [AI 工作流程](docs/agent-workflow.md) · [安全邊界](docs/security.md) · [紅藍對抗報告](docs/adversarial-benchmark.md) · [150 倉實證審計](docs/empirical-150-audit.md) · [25 倉基線](docs/empirical-oss-audit.md) · [互動圖表](docs/empirical-150-chart.html)

## 30 秒唯讀健檢：掃描自己專案的已合併 PR

登入 [GitHub CLI](https://cli.github.com/) 後，不修改任何 GitHub 資料，直接檢查最近 20 筆已合併 PR 是否曾發生「審後偷推、未解討論、缺少 CI 或未釘選 App 來源」：

<p align="center">
  <img src="assets/audit-history-demo.gif" alt="ReviewLatch audit-history 30 秒唯讀終端機示範" width="100%" />
</p>

```sh
# 透過 Node.js >=18（或 bunx）免安裝直接掃描：
npx reviewlatch audit-history --repo OWNER/REPO --limit 20 --locale zh

# 套用信任的 reviewlatch.json 政策掃描（適合含有條件式選用工作流的專案）：
npx reviewlatch audit-history --repo OWNER/REPO --config /trusted/reviewlatch.json --limit 20 --json

# 或從本機 clone 直接執行（需 Bun >=1.4.2）：
bun src/cli.ts audit-history --repo OWNER/REPO --limit 20 --locale zh
```

無設定檔的基線模式會把所有非 `SUCCESS`（含 `SKIPPED`／`NEUTRAL`／`PENDING`）檢查視為缺口；經典 Commit Status（無 GitHub App ID）則會彙報為 `unpinned-checks` 來源警示。

> **為什麼需要這層門閂？149 個不重複開源組織、2,980 筆已合併 PR 匿名唯讀實證：**
> - 即使排除 CI check，仍有 **57.7%**（1,720 / 2,980）的 PR 存在人為審查或討論缺口。
> - **10.0%**（298 / 2,980）的 PR 帶著未解討論串直接合併 —— 其中 **42.3%**（126 / 298）其實已經拿到最新 `head` 的正式 `APPROVED`。
> - 光靠 GitHub `APPROVED`，擋不住未解對話與過期審查。*（無 `--config` 的嚴格基線無法區分 maintainer 刻意直推與意外繞過；詳見 [完整報告](docs/empirical-150-audit.md) 與 [互動圖表](docs/empirical-150-chart.html)。）*

## 定位對照：ReviewLatch 解決什麼盲區？

ReviewLatch **不是**要取代 GitHub Branch Protection，也不是另一個 AI Reviewer；它是鎖住跨模型 AI 開發最後一哩路的**確定性門閂**：

| 類別 | 代表工具 | 解決什麼 | 沒有 ReviewLatch 時的盲區 |
| --- | --- | --- | --- |
| **大廠 AI Reviewer** | Gemini Code Assist、OpenAI Codex、Claude Code Review、CodeRabbit | 機率型程式碼審查與建議 | AI 剛審完，Agent 又偷推一個 commit，CI 轉綠就直接合併。 |
| **GitHub 原生防護** | Branch Protection / Rulesets | 伺服器端保護分支規則 | 無法回溯掃描已合併 PR 歷史；機器人 `COMMENTED` 摘要（`**Reviewed commit:**`）鎖不住當前 `HEAD`；缺少合併前本地雙重讀取 TOCTOU 鎖。 |
| **企業級 Merge Queue** | Palantir Policy-Bot、Mergify、Aviator、Graphite | 複雜組織審批矩陣與排隊合併 | 重型 SaaS 或需自架並授與寫入權限，對每天用 Claude/Codex/Gemini 的個人與小團隊過於沉重。 |
| **ReviewLatch** | `reviewlatch`（零依賴 CLI + Action） | 跨模型確定性門閂 + 30 秒歷史健檢 | 本機或 CI 透過 `gh` 執行，嚴格驗證 `HEAD == 已審版本`（支援 `approval`、`codex` 與零行內意見 `gemini` 模式）、未解討論、釘選 App ID 與 `--expect-head` 雙讀鎖。 |

<p align="center">
  <img src="assets/hero-latch-flow.svg" alt="ReviewLatch 交付門閂架構與風險對照圖" width="100%" />
</p>

## 30 秒離線試跑

不需 GitHub 登入、不需安裝任何相依套件：

```sh
git clone https://github.com/sunpochin/reviewlatch.git
cd reviewlatch
bun run demo
bun src/cli.ts check --config examples/reviewlatch.json --snapshot examples/stale.json --locale zh
bun run demo:audit -- --locale zh
bun run test
```

第一份為可合併範例（exit `0`）；第二份為過期審查、第三份為離線歷史審計範例（皆為 exit `1`）；輸入或 API 錯誤回傳 `2`。支援 `--locale en` / `zh` / `id` / `ja` / `ko` / `es` 六語與 `--json`。

## 貼進 `CLAUDE.md` / `AGENTS.md` / `.cursorrules`

```markdown
合併任何 PR 前必須執行：
1. `reviewlatch status <PR> --repo OWNER/REPO --config /trusted/reviewlatch.json --json`
2. 若 `decision.ready !== true` 或 `snapshot.threads` 仍有 `resolved === false` 的未結案討論，立即停止（僅在目標為發布分支且已獲明確授權時加 `--release`）。
3. 僅在使用者明確授權合併後，執行：
   `reviewlatch merge <PR> --repo OWNER/REPO --config /trusted/reviewlatch.json --execute --expect-head <完整40碼SHA>`
```

## 經過 326 題紅藍對抗與良性對照淬鍊

ReviewLatch 經歷 4 輪自動化紅藍對抗演進測試（詳見 [紅藍對抗報告](docs/adversarial-benchmark.md)）：從第 1 輪 44.2%（31 類繞過手法、249 題）與第 2 輪 36.0%（306 題，含零寬字元／Kelvin 符號登入偽造、TOCTOU 合併競態、Markdown code-span 假標記與嚴重度洗白），一路修補至 **326/326 全數通過（100.0% 召回率、0% 誤報）**。

## 接到自己的專案

```sh
bun src/cli.ts status 42 --repo OWNER/REPO --config /trusted/reviewlatch.json --locale zh
bun src/cli.ts merge 42 --repo OWNER/REPO --config /trusted/reviewlatch.json --locale zh
# 確認授權後才加 --execute --expect-head 完整40碼SHA（發布分支另須 --release）
```

`gate` 只檢查審查與討論，避免 CI 等待自己死結；`review-post`、`threads --resolve / --reply` 預設皆為 dry-run；`handoff-plan` 可配合 [`antigravity-compaction-guard`](https://github.com/Riho-He/antigravity-compaction-guard) 在跨 session 長對話保留 `agy-review-state:v1` 輪次。本工具目前僅支援 `github.com`，屬輔助門閂而非存取控制邊界，且無法讓審查／討論／合併完全具原子性，請務必維持 GitHub Branch Protection 與 Rulesets 啟用；詳見 [安全邊界](docs/security.md) 與 [NOTICE.md](NOTICE.md)。

## 配套生態系（3 層 Agent 可靠度套件）

| 層級 | 儲存庫 | 核心焦點 |
| --- | --- | --- |
| 1. 行為方法論 | [`sunpochin/agent-verification-skills`](https://github.com/sunpochin/agent-verification-skills) | 5 套可攜式驗證工作手冊（`awm-*`），涵蓋專案上手、除錯、審查證據、前端檢驗與 Skill 安全 |
| 2. Session 延續性 | [`sunpochin/antigravity-session-radar`](https://github.com/sunpochin/antigravity-session-radar) | 亞秒級 Session 探勘、安全閘門平行續跑與 `O(1)` 自動封存 |
| 3. 交付門閂 | [`sunpochin/reviewlatch`](https://github.com/sunpochin/reviewlatch) | Fail-closed GitHub PR 門閂、唯讀 `audit-history`、Merge-Head 鎖與跨模型審查迴圈 SSOT（本專案） |

## 參與貢獻

想幫忙新增 **CodeRabbit / Claude / Copilot** 審查摘要解析器、補充日／韓／西語系，或挑戰用合成測試擊穿純決策核心嗎？請見 [CONTRIBUTING.md](CONTRIBUTING.md)，全部測試在 1 秒內跑完且不需要任何外部憑證。
