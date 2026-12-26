<!-- 檔案用途：繁中專案入口；所在層：根目錄；主要關聯：README.md、docs/agent-workflow.md。 -->
# ReviewLatch 審查閂

**讓 AI 寫完的 PR，只在目前這一版確實審過後才合併。**

[English](README.md) · [設定說明](docs/configuration.md) · [紅藍對抗報告](docs/adversarial-benchmark.md) · [貢獻指南](CONTRIBUTING.md) · [安全邊界](docs/security.md)

<p align="center">
  <img src="assets/hero-latch-flow.svg" alt="ReviewLatch 交付門閂架構與風險對照圖" width="100%" />
</p>

ReviewLatch 把實際專案累積的 AI 交付流程抽成小工具：確認審查對應目前版本、列出未結案意見、檢查 CI、審計已合併歷史風險，最後才有意識地合併。沒有帶出原產品程式、使用者資料或部署設定。

名字來自 **Review + Latch（門閂）**：AI 可以幫你做事，但交付前還需要把關。

## 30 秒唯讀健檢：掃描自己專案的已合併 PR

登入 GitHub CLI 後，即可在不做任何寫入的前提下，檢查最近已合併的 PR 是否曾出現「審後偷推、未解討論、缺少 CI 或未釘選檢查來源」。無設定檔的基線模式會把所有非 `SUCCESS`（含 `SKIPPED`／`NEUTRAL`／`PENDING`）檢查視為缺口；若專案有選用性條件工作流，建議加上 `--config` 限定必要檢查：

```sh
bun src/cli.ts audit-history --repo OWNER/REPO --limit 20 --locale zh
bun src/cli.ts audit-history --repo OWNER/REPO --config /trusted/reviewlatch.json --limit 20 --json
```

已通過 **326 組紅藍動態對抗基準集**（涵蓋分頁截斷、身分冒充、TOCTOU 競態、Markdown／Unicode 偽裝、嚴重度洗白、行號退回與設定邊界，**326/326 攔截率、0% 誤報**），完整方法與覆蓋率請見 [紅藍對抗強化報告](docs/adversarial-benchmark.md)。

## 離線體驗（免登入、零相依套件）

安裝 Bun 1.4.2 以上版本，以下示範不需要 GitHub 登入，也不用安裝相依套件：

```sh
git clone https://github.com/sunpochin/reviewlatch.git
cd reviewlatch
bun run demo
bun src/cli.ts check --config examples/reviewlatch.json --snapshot examples/stale.json --locale zh
bun run demo:audit -- --locale zh
bun run test
```

第一份是假資料的可合併範例；第二份故意使用舊版審查、第三份為離線歷史審計範例，兩者都會被擋下。結束碼 `0` 表示符合本次檢查、`1` 表示未符合、`2` 表示輸入或 API 出錯。文字輸出支援英文、繁中、印尼文；自動化可用 `--json`。

## 第一版包含什麼

- 可設定的目標分支、必要 CI、可信任審查者與發布分支。
- 人工 approval 或帶有 commit 聲明的 Codex 審查證據。
- PR 狀態摘要與未結案討論清單。
- 預設唯讀的合併預檢；真的合併必須指定完整 head SHA，送出前再查一次。
- GitHub Actions adapter，以及可放進各種 AI 工具的工作流程。
- 跨專案獨立審查張貼（`review-post`）與審查討論顯式結案／回覆（`threads --resolve / --reply`），寫入預設 dry-run，須明確加 `--execute` 才送出，並附選用之通用 [Antigravity 外掛](integrations/antigravity-plugin/README.md)。
- 職責邊界清晰：對話中段的上下文監控與交接交給 [`antigravity-compaction-guard`](https://github.com/Riho-He/antigravity-compaction-guard) 等專職工具，PR 交付最後一哩路交給 ReviewLatch；內建的唯讀 `handoff-plan` 可從 GitHub `agy-review-state:v1` 收據算出五段式交接草稿與安全 `idle`/`continue` 判定，兩者鬆散協作、各司其職。

`status` 是完整合併預檢，`gate` 只檢查審查與討論，避免 CI 等待自己的死結。`gate --publish` 才會寫入 GitHub status。工具不會主動叫 bot 重審、不會自動關閉討論，也不會自行決定發布。

## 接到自己的專案

先安裝並登入 GitHub CLI，把 `examples/reviewlatch.json` 複製到可信任的位置，填入實際 reviewer、CI 名稱和分支。範例中的帳號是假的，不能直接拿來審正式 PR。

```sh
bun src/cli.ts status 42 --repo OWNER/REPO --config /trusted/reviewlatch.json --locale zh
bun src/cli.ts merge 42 --repo OWNER/REPO --config /trusted/reviewlatch.json --locale zh
```

第二行仍然只檢查。確認使用者授權後，才加上 `--execute --expect-head 完整40碼SHA`；發布分支另須 `--release`。這個旗標只是宣告已獲授權，不能取代真人授權或 GitHub 權限。

目前只支援 github.com，還沒有發布到 npm。GitHub ruleset 與 branch protection 仍需保留：CLI 無法阻止別人繞過它，也無法把審查、討論、base 分支與合併鎖成同一筆原子操作。

## 配套生態系（3 層 Agent 可靠度套件）

| 層級 | 儲存庫 | 職責 |
| --- | --- | --- |
| 1. 行為方法論 | [`sunpochin/agent-verification-skills`](https://github.com/sunpochin/agent-verification-skills) | 5 套可攜式驗證手冊（`awm-*`），涵蓋專案接手、除錯、審查證據、前端檢視與外部 skill 安全檢查 |
| 2. 會話連續性 | [`sunpochin/antigravity-session-radar`](https://github.com/sunpochin/antigravity-session-radar) | 亞秒級對話探索、安全平行續跑與 `O(1)` 自動封存 |
| 3. 交付強制門閂 | [`sunpochin/reviewlatch`](https://github.com/sunpochin/reviewlatch) | Fail-closed GitHub PR 門閂、唯讀 `audit-history`、合併 SHA 鎖定與跨廠商審查規則 SSOT（本專案） |

## 參與貢獻

歡迎透過 [CONTRIBUTING.md](CONTRIBUTING.md) 提交合成資料的繞過測試案例、新語系翻譯或 Adapter 提案。

初版以合成資料測試，不會為了驗證工具而合併真實產品 PR。詳細限制見 [安全邊界](docs/security.md)，原始脈絡與致謝見 [NOTICE.md](NOTICE.md)。
