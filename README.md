# discord-agent-bridge

把 Discord 接到 [OpenMausBot](https://github.com/milind-soni/OpenMausBot) bot 的橋接服務：Discord 訊息進來，轉給 bot 處理，結果回到同一個頻道。適合個人或小團隊在 Discord 裡直接使喚 bot。

## 功能

- **存取控管**：限定伺服器、角色、使用者；預設不回 DM。
- **只在被叫到時才回**：`DISCORD_EXPLICIT_MENTION_ONLY=true` 時，只有訊息真的 @bot（或指定身分組）才回。
- **長任務「處理中」提示**：超過 `DISCORD_PROGRESS_ACK_SECONDS` 秒還沒結果，先回一則處理中訊息，完成後原地改成最終結果，不多發一則。
- **逾時與錯誤訊息可自訂**：`OPENMAUSBOT_TIMEOUT_MS`、`DISCORD_ERROR_TEXT`。
- **速率限制**、長訊息自動分段、Discord markdown 轉換、編輯訊息不重複回覆。
- **附件回傳**：回覆中寫 `附件: /絕對路徑` 即上傳該檔（限制在設定的資料夾內，每檔 10 MB、每則 10 個）。
- 另有 OpenAI 相容 API 後端（`AGENT_BACKEND=openai`），可不經 OpenMausBot 直接對話。

## 快速開始

```bash
npm ci
npm run build
cp .env.example .env   # 填入 DISCORD_BOT_TOKEN、OPENMAUSBOT_* 等
npm start
```

關鍵設定（完整清單見 `.env.example`）：

| 變數 | 說明 |
| --- | --- |
| `DISCORD_BOT_TOKEN` | Discord bot token（密碼等級，勿提交） |
| `AGENT_BACKEND` | `openmausbot` 或 `openai` |
| `OPENMAUSBOT_MESSAGES_URL` / `OPENMAUSBOT_API_KEY` | OpenMausBot bot API 位址與金鑰 |
| `OPENMAUSBOT_WAIT_SECONDS` / `OPENMAUSBOT_TIMEOUT_MS` | 單次等待秒數（最多 300）與總逾時 |
| `DISCORD_ALLOWED_GUILDS` / `DISCORD_ALLOWED_ROLES` / `DISCORD_ALLOWED_USERS` | 允許的伺服器、角色、使用者 |
| `DISCORD_EXPLICIT_MENTION_ONLY` | 只在真的 @ 時回覆 |
| `DISCORD_PROGRESS_ACK_SECONDS` | 超過幾秒先回處理中；0 = 關閉 |

常駐可參考 `discord-agent-bridge.service`（systemd）或 `docker-compose.yml`。

## 開發

```bash
npm test
npx tsc --noEmit
```

## 授權

MIT，見 `LICENSE`。
