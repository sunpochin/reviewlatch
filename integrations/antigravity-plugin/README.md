<!-- 檔案用途：說明 AGY PR Review Loop Antigravity 外掛的安裝與參數化用法；所在層：integrations/antigravity-plugin；主要關聯：plugin.json、SKILL.md、workflows/agy-pr-review-loop.py。 -->
# AGY PR Review Loop（Antigravity Plugin）

## ELI5：這個外掛怎麼用？

把「開獨立小房間請沒看過開發過程的 AI 挑毛病 → 只修真正會影響正確性的問題 → 最多修三輪停損 → 等全部自動檢查過關才鎖版本合併」這整套好習慣，做成**所有專案共用的一個外掛**。裝進本機一次，不管在 `dance-stamp`、`family-health-note` 還是新專案，只要專案根目錄有一份薄薄的 `reviewlatch.json`，外掛就會自動照著那個專案的規則跑。

## 安裝方式（macOS / Linux）

```sh
mkdir -p ~/.gemini/config/plugins/agy-pr-review-loop
cp -R integrations/antigravity-plugin/* ~/.gemini/config/plugins/agy-pr-review-loop/
```

## 技術架構與專案設定

- 本外掛**不綁任何專案名稱、預設分支或醫療／媒體詞彙**，所有專案規則均由工作區的 `AGENTS.md` 與 `reviewlatch.json` 決定。
- 預設透過專案根目錄的 `bun run pr:status` / `pr:threads` / `pr:merge` / `agy:review-post`（或直接指向 `vendor/reviewlatch/src/cli.ts`）執行所有 GitHub 讀取與顯式寫入。
- 嚴格遵循 `reviewlatch` 安全不變量：所有寫入預設 dry-run，合併必須帶 `--execute --expect-head <40-char SHA>`，絕不在獨立審查內文夾帶 `@codex`；Route A 與 Route B 執行 `threads` 回覆時皆優先使用 `--body-file` 寫檔後傳路徑，避免將自然語言塞進終端機指令而誤觸宿主靜態安全掃描器。

## 長對話自動接力續跑（可選搭配 `Compaction Guard`）

<!-- 說明為何採選用整合：讓未安裝 Compaction Guard 的外部使用者零負擔，同時讓啟用 auto_continue 的重度使用者在多輪審查撞到上下文門檻時不中斷，且遇到停損或合併閘門仍 fail-closed 停下。 -->
多輪獨立審查與自動修復容易超過 `260k`／`300k` tokens 上下文門檻。若本機已安裝 `Compaction Guard` 並希望長迴圈開新 Session 時自動接續（不必手動點入新視窗輸入 `continue`），可於 `~/.antigravity-anchors/policy.json`（權限 `0600`）啟用：

```json
{
  "auto_continue": true,
  "auto_relay": true
}
```

啟用後，本外掛在**已獲授權且尚未完成的審查／修復步驟**觸發上下文交接時，會要求 AI Agent 先以 `write_file` 將五段式交接草稿與續跑指令寫入 `<artifactDir>/scratch/`（`handoff-note.md` 與 `continue-prompt.txt`），再於 `handoff_session.py relay --automatic --mode continue` 中僅傳入 `--anchor-file` 與 `--continue-prompt-file` 路徑（避免將自然語言塞進 shell heredoc 或 inline `--continue-prompt` 字串而誤觸宿主靜態指令安全掃描器），帶上 `PR 編號、隔離 worktree 路徑、40 字元 HEAD SHA 與目前輪次（1..3）` 無縫續跑；但一旦抵達 **3 輪停損（`round >= 3`）、爭議審查意見、未授權合併或 `--release` 發布閘門**，仍強制退回 `--mode idle`（同樣先寫檔再傳 `--anchor-file`）停下等待人類決策，絕不因換新 Session 而重算輪次或自動升權。
