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
- 嚴格遵循 `reviewlatch` 安全不變量：所有寫入預設 dry-run，合併必須帶 `--execute --expect-head <40-char SHA>`，絕不在獨立審查內文或回覆夾帶 `@codex` 提及或 `/gemini` bot 斜線指令；Route A 與 Route B 執行 `threads` 回覆時皆優先使用 `--body-file` 寫檔後傳路徑，避免將自然語言塞進終端機指令而誤觸宿主靜態安全掃描器。
- **支援 `gemini-code-assist[bot]`（`review.kind: "gemini"` 與選配外部 Bot 迴圈）**：核心政策支援 `review.kind: "gemini"`（嚴格 fail-closed：必須在當前 `HEAD` 上具有 `## Code Review` 且帶 **0 則行內意見**、無未解討論串與無配額／失敗訊息才放行）；外掛層於獲得明確授權（`trigger_gemini_review: True`）時，亦會追蹤 `gemini-code-assist[bot]` 行內意見（`security-critical` / `critical` / `high` 等阻擋項目）、驗證修復、透過 `--body-file` 回覆與結案後再次請求審查，直到當前 `HEAD` 達到 0 則新行內意見或達 3 輪停損上限。

## 長對話自動接力續跑（可選搭配 `Compaction Guard`）

<!-- 說明為何採選用整合：讓未安裝 Compaction Guard 的外部使用者零負擔，同時讓啟用 auto_continue 的重度使用者在多輪審查撞到上下文門檻時不中斷，且遇到停損或合併閘門仍 fail-closed 停下。 -->
多輪獨立審查與自動修復容易超過 `260k`／`300k` tokens 上下文門檻。若本機已安裝 `Compaction Guard` 並希望長迴圈開新 Session 時自動接續（不必手動點入新視窗輸入 `continue`），可於 `~/.antigravity-anchors/policy.json`（權限 `0600`）啟用：

```json
{
  "auto_continue": true,
  "auto_relay": true
}
```

啟用後，本外掛在**已獲授權且尚未完成的審查／修復步驟**觸發上下文交接時，會先執行 `reviewlatch handoff-plan <N> --repo <OWNER/REPO> --config <config> --auto-continue --anchor-out "<artifactDir>/scratch/handoff-note.md" --prompt-out "<artifactDir>/scratch/continue-prompt.txt" --json`，從 GitHub PR 上的 `agy-review-state:v1` 收據**機械還原目前輪次（1..3）與 `relayMode`** 並產出五段式交接草稿（或以 `write_file` 寫入 `<artifactDir>/scratch/`），再於 `handoff_session.py relay --automatic --mode continue`（當 `relayMode === "continue"`）中僅傳入 `--anchor-file` 與 `--continue-prompt-file` 路徑（避免將自然語言塞進 shell heredoc 或 inline `--continue-prompt` 字串而誤觸宿主靜態指令安全掃描器）；一旦抵達 **3 輪停損（`round >= 3`）、損毀收據、爭議審查意見、已過審待合併閘門（`awaiting_delivery_gate`）或 `--release` 發布邊界**，`handoff-plan` 與外掛皆強制退回 `--mode idle`（僅傳 `--anchor-file` 停下等待人類決策），絕不因換新 Session 而重算輪次或自動升權。

## BLOCKED_GATE「繼續修」跨廠商複審與配額降級

<!-- 記錄使用者明確要求對 BLOCKED_GATE 繼續修之後的跨廠商審查與降級策略，避免單一模型盲點與配額鎖死。 -->
當 PR 或工作會話停在 `BLOCKED_GATE`（例如達 3 輪停損、有爭議意見或 reviewer 配額已滿）且使用者明確指示**「繼續修」**時，修完後不得只用原開發上下文自己審自己，而會依下列順序執行唯讀複審：

1. **優先找不同公司的模型複審**：預設開發為 Gemini 時，先嘗試 OpenAI GPT（本機隔離且唯讀的 `codex exec -C <worktree> --sandbox read-only --ephemeral` 或 `codex exec -C <worktree> --sandbox read-only --ephemeral review --base origin/<baseRef>`），其次嘗試 Anthropic Claude（隔離、透過 stdin 傳入 diff 且禁用寫入與 Bash 工具的 `cd <worktree> && git diff <mergeBaseSha>..<headSha> | claude -p --permission-mode plan --no-session-persistence --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config`）。
2. **遇到 Quota / Rate Limit 自動降級**：若該廠商回報配額耗盡（`429`、`quota`、`rate limit`、`usage limit`、`capacity`、`credit balance`）或 CLI 不可用，立即依序改用：次順位跨廠商模型 → 同廠商其他層級模型 → **乾淨上下文自身模型**（全新零歷史的 `research` subagent）。
3. **審計留痕與安全不變量**：所有外部審查僅限唯讀檢視，嚴禁修改檔案、自動發出 GitHub 審查請求留言或於 `reviewlatch` payload／回覆夾帶 `@codex`，並於 `ReviewRoundPayload.reviewerModel`／`limitations` 及最終回報寫明實際使用的模型與降級原因。

## 外部人類留言暫停閘門（搭配 ReviewLatch #49）

<!-- 外部留言含未驗證帳號與潛在提示注入，因此外掛與 CLI 核心一致採 fail-closed 停駐，並禁止將原始留言內文注入交接草稿。 -->
在核准、自動修復下一輪或執行 `reviewlatch merge` 前，外掛（`SKILL.md` 硬性護欄 #10 與 `workflows/agy-pr-review-loop.py`）會同步檢查：

1. **PR 本身**：一般留言（`issues/<N>/comments`）、審查本文（`pulls/<N>/reviews`）、行內留言（`pulls/<N>/comments`）。
2. **關聯 Issues**：GraphQL `closingIssuesReferences` 分頁清單與內文 `Fixes` / `Closes` / `Resolves` / `Refs` / `References` / `Relates to #N` 參照。

- **僅排除明確設定的信任名單**：`externalComments.trustedLogins`（須為 `authorType: "User"` 且非 `[bot]` 後綴）、`externalComments.allowlistedBots`（須為 `authorType: "Bot"`）與明確確認過的 `externalComments.acknowledgedIds`；絕不隱式信任 `review.logins` 或 PR 作者。
- **預設 fail closed**：遇帳號缺失（`login: null` / `user: null`）、`Mannequin`、`Organization`、`Unknown`、非 ASCII 帳號、偽裝 `[bot]` 後綴、未核准 Bot，或外部證據缺失／被截斷時，一律停駐並回傳 `external_human_comment` 或 `external_comments_incomplete`。
- **交接保護**：`reviewlatch handoff-plan` 會輸出 `relayMode: "idle"`（不寫入 `prompt-out`），並在 `anchorMarkdown` 中僅保留經消毒的中繼資料（`source`、`issueNumber`、不加 `@` 前綴的 `login`、`authorType`、`reason`、`at` 與經檢查的 `https://github.com/...` URL，最多列 10 筆），絕不帶入原始外部留言本文，防止提示注入與觸發外部 bot。
- **五項人工交接摘要**：暫停時不自動核准、修改、推送、回覆、結案討論串或合併，而是輸出（1）留言者帳號與身分／原因、（2）直連 URL、（3）中性摘要、（4）本 PR 是否已涵蓋或受影響、（5）建議下一步，等待使用者明確指示。

## 本機已安裝外掛副本對齊檢查與同步

修改儲存庫內的 `integrations/antigravity-plugin/` 不會自動更新本機 `~/.gemini/config/plugins/agy-pr-review-loop/` 的已安裝副本。升級或審查外掛變更前後，請先檢查是否有漂移，再視需要同步：

```sh
# 檢查已安裝副本與儲存庫內容是否一致
diff -ru integrations/antigravity-plugin ~/.gemini/config/plugins/agy-pr-review-loop

# 同步最新版至本機安裝目錄
mkdir -p ~/.gemini/config/plugins/agy-pr-review-loop
cp -R integrations/antigravity-plugin/* ~/.gemini/config/plugins/agy-pr-review-loop/
```
