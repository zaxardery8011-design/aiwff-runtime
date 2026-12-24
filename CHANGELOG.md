# 更新紀錄

## 未發布的小版

這版還沒推上 GitHub。

### 修了什麼

- 測試改在自己建的暫存複本裡跑，不再刪除或改寫你這個資料夾裡的 `data/`。`AGENTS.md` 的預設驗證流程不再叫 AI 跑測試。
- 接 Telegram、聊天、跑任務時，叫起來的 Claude 子程序預設帶 `--setting-sources ''` 和 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。你自己的全域 Claude 設定（`CLAUDE.md`、hook、人設、外掛）和自動記憶不會進那次請求。登入要用的環境變數仍會帶上。
- 真 Claude 任務寫得出結果檔。結果先寫在該任務的工作資料夾，再由程式搬進 `data/artifacts/`。安裝說明補上 `AIWFF_CLAUDE_ALLOWED_TOOLS=Write`。沒設 `AIWFF_CLAUDE_ALLOWED_TOOLS` 時，預設改成 `acceptEdits`，會自動接受改檔。
- 測試複本只抄測試要的檔。`.env`、`.env.*`（`.env.example` 除外）和金鑰檔不會進去。跑完、失敗、中斷都會刪掉複本。
- 聊天每一輪的暫存夾在該輪結束後刪掉，包含失敗、逾時、被停止。只刪自己建的那一個。

### 誰會受影響

- 在這個專案裡跑過 `npm test` 的人。舊版有機會把 `data/` 整個清掉。
- 用 Telegram 或真 Claude 任務、而且回答會帶出你平常 Claude 人設或 hook 的人。這版預設不再帶那些內容。若你就是要帶上自己的全域設定，設 `AIWFF_CLAUDE_USER_SETTINGS=1`（設定會再次跟著送出，hook 也會跑）。
- 要真 Claude 寫結果檔的人。沒設 `AIWFF_CLAUDE_ALLOWED_TOOLS` 時，預設改成 `acceptEdits`，會自動接受改檔。也可以在 `.env` 設 `AIWFF_CLAUDE_ALLOWED_TOOLS=Write`，只放行 Write。

### 舊使用者怎麼確認自己的資料還在

程式不會刪你的 `data/`。請自己看這三處還在、內容還是你的：`data/tasks/`、`data/artifacts/`、`data/conversations/`。若更早之前已經用舊版測試清掉，那些檔不會因為升級而回來。
