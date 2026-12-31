# 更新紀錄

## 未發布的小版

### 修了什麼

- 測試改在自己建的暫存複本裡跑，不再刪除或改寫你這個資料夾裡的 `data/`。`AGENTS.md` 的預設驗證流程不再叫 AI 跑測試。
- 接 Telegram、聊天、跑任務時，叫起來的 Claude 子程序預設帶 `--setting-sources ''` 和 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。你自己的全域 Claude 設定（`CLAUDE.md`、hook、人設、外掛）和自動記憶不會進那次請求。登入要用的環境變數仍會帶上。
- 真 Claude 任務寫得出結果檔。結果先寫在該任務的工作資料夾，再由程式搬進 `data/artifacts/`。安裝說明補上 `AIWFF_CLAUDE_ALLOWED_TOOLS=Write`。沒設 `AIWFF_CLAUDE_ALLOWED_TOOLS` 時，預設改成 `acceptEdits`，會自動接受改檔。
- 測試複本只抄測試要的檔。`.env`、`.env.*`（`.env.example` 除外）和金鑰檔不會進去。跑完、失敗、中斷都會刪掉複本。
- 聊天每一輪的暫存夾在該輪結束後刪掉，包含失敗、逾時、被停止。只刪自己建的那一個。
- `npm test`、`node --test` 和直接 `node` 一支測試檔，都會先進入同一套隔離複本。複本不含 `.env`、`data`、`bots`。子行程會清掉外面 shell 帶進來的 bot 與真 worker 設定。
- 真 Claude 任務 worker 會帶 `--settings`，指向專案 `.aiwff/claude-boundary.json`（不進版控）。內容是 `permissions.blockWritesOutsideWorkingDirectories`。這道擋的是寫到任務工作資料夾和 `data/artifacts` 以外的 Write、Edit、NotebookEdit。擋不住一般命令、MCP、hook。Bash 和 PowerShell 仍在拒絕清單。Claude Code 低於 2.1.317，或讀不到 `claude --version`，真 worker 不啟動。把允許工具寫成 `Write(*)` 不是這道牆。
- Windows 停掉真 worker 時，先綁行程建立時間，殺之前再核對；對不上就不殺，並留下紀錄。管道讀取有期限，不卡住主迴圈。機器上沒有 `csc.exe` 時改走 `taskkill`，紀錄會寫是哪一條路。
- 機器上沒有 Git 時，只有一定要用 Git 的那一題會跳過，並印出題名和原因。其餘測試照跑。
- Windows 上聊天逾時會先停掉那棵行程，再回 `chat_timeout`。行程被殺掉時的結束碼不會蓋掉這個原因。

### 誰會受影響

- 在這個專案裡跑過 `npm test` 的人。舊版有機會把 `data/` 整個清掉。
- 用 Telegram 或真 Claude 任務、而且回答會帶出你平常 Claude 人設或 hook 的人。這版預設不再帶那些內容。若你就是要帶上自己的全域設定，設 `AIWFF_CLAUDE_USER_SETTINGS=1`（設定會再次跟著送出，hook 也會跑）。
- 用 `apiKeyHelper`（設定檔裡跑一支指令拿金鑰）登入 Claude 的人。這版預設不讀使用者設定，那支指令不會跑，任務會失敗並顯示 `Not logged in · Please run /login`。要照用，請設 `AIWFF_CLAUDE_USER_SETTINGS=1`。
- 要真 Claude 寫結果檔的人。沒設 `AIWFF_CLAUDE_ALLOWED_TOOLS` 時，預設改成 `acceptEdits`，會自動接受改檔。也可以在 `.env` 設 `AIWFF_CLAUDE_ALLOWED_TOOLS=Write`，只放行 Write。Claude Code 需 2.1.317 或更新，真 worker 才會啟動。這道寫入邊界擋不住一般命令、MCP、hook。

### 舊使用者怎麼確認自己的資料還在

程式不會刪你的 `data/`。請自己看這三處還在、內容還是你的：`data/tasks/`、`data/artifacts/`、`data/conversations/`。若更早之前已經用舊版測試清掉，那些檔不會因為升級而回來。
