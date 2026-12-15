import { expect, it, vi, beforeEach, afterEach } from "vitest";
import { Client, GatewayIntentBits as I, ChannelType } from "discord.js";
import { loadConfig } from "../config.js";
import { startBot } from "../discord/bot.js";
import { buildMessage, OpenMausBotBackend } from "../agent/openmausbot.js";
import { ROOM, words } from "./config.js";
const key = crypto.randomUUID();
const env = {
  AGENT_BACKEND: "openmausbot",
  DISCORD_BOT_TOKEN: crypto.randomUUID(),
  OPENMAUSBOT_API_KEY: crypto.randomUUID(),
  OPENMAUSBOT_MESSAGES_URL: "http://localhost",
  DISCORD_VOICE_CHANNEL_ID: ROOM,
  DISCORD_VOICE_API_KEY: key,
  DISCORD_VOICE_ENABLED: "true",
  DISCORD_IGNORED_CHANNELS: ROOM,
};
const backend = { name: "fake", generate: vi.fn() };
const spies = vi.hoisted(() => ({ module: vi.fn(), attach: vi.fn() }));
vi.mock("./index.js", () => {
  spies.module();
  return { attachVoice: spies.attach };
});
beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(Client.prototype, "login").mockResolvedValue("");
});
afterEach(() => {
  expect(
    JSON.stringify([vi.mocked(console.info).mock.calls, vi.mocked(console.warn).mock.calls]),
  ).not.toContain(key);
  vi.restoreAllMocks();
});
it.each([undefined, "false"])("A3 disabled %s", async (enabled) => {
  const c = loadConfig({ ...env, DISCORD_VOICE_ENABLED: enabled });
  const client = await startBot(c, backend);
  expect(client.options.intents.bitfield).toBe(I.Guilds | I.GuildMessages | I.MessageContent);
  expect(spies.module).not.toHaveBeenCalled();
  expect(spies.attach).not.toHaveBeenCalled();
});
it("A5 ignores room text even with mention", async () => {
  const client = await startBot(loadConfig(env), backend);
  expect(client.options.intents.has(I.GuildVoiceStates)).toBe(true);
  expect(spies.attach).toHaveBeenCalledOnce();
  const args = spies.attach.mock.calls[0];
  expect(args).toHaveLength(3);
  expect(args[2]).toBe(backend);
  expect(Object.keys(args[1]).sort()).toEqual([
    "allowAllUsers", "allowedGuilds", "allowedRoles", "allowedUsers", "voice",
  ]);
  Object.defineProperty(client, "user", { value: { id: "123" } });
  const error = vi.spyOn(console, "error");
  for (const handler of client.listeners("messageCreate"))
    await handler({
      channelId: ROOM,
      channel: { id: ROOM, type: ChannelType.GuildVoice },
      guildId: "g",
      content: "<@123> Hi",
      mentions: { users: new Map([["123", {}]]) },
    });
  expect(error).not.toHaveBeenCalled();
  expect(backend.generate).not.toHaveBeenCalled();
});
it("A4 pre-change golden and separate voice prompt", async () => {
  const golden =
    "（來自 Discord，經 discord-agent-bridge）\n伺服器: G\n頻道: #C\n討論串: T\n頻道主題: topic\nDiscord 使用者: A\n\n回覆用 Discord 看得到的 markdown：粗體 **、斜體 *、底線 __、刪除線 ~~、行內 `程式碼`、```區塊```、引用 >、標題用 #。\n不要用 markdown 表格（| 欄位 |），Discord 顯示不出來。比較資料改用 ```程式碼區塊``` 以空白對齊成表格（不加 |，中文字算兩格寬，欄寬一致）；欄位太多或內容太長排不下時，才改成每個項目一段，第一行 **項目**，後面每行 **欄名**：內容。連結放在區塊外面。\n要讀網頁內容（比價、商品頁、整站或 PDF）時，優先用 firecrawl 工具（firecrawl_scrape、firecrawl_map、firecrawl_crawl、firecrawl_parse），它在本機用 Chromium 跑，抓得到 momo 這類要跑 JavaScript 的頁面；一般關鍵字搜尋照舊用網路搜尋。\n要把圖片或檔案傳到 Discord：先存成檔案，再在回覆最後每個檔案寫一行 `附件: /絕對路徑`（不要放在程式碼區塊裡；每個檔案 10 MB 以內，一則最多 10 個）。在聊天裡附加的檔案不會傳到 Discord。\n只回最後結果：工具呼叫之間不要輸出任何文字（不要說正在點哪裡、等頁面、重試、先看筆記這類中間說明），整個回覆只在全部做完後寫一次。這個要求優先於其他「動作前先說一句」的習慣。\n頻道記憶：先讀 /home/opc/.openmausbot/workspaces/ee30b8c9-7c0a-4d18-9113-dfdc5f689721/memory/discord-C.md（沒有就看同資料夾的 discord-channels.md）；這則對話若出現值得長期記住的偏好、決定或進行中的事，更新那份筆記（沒有就照索引格式新建並登記到索引）。跨頻道都適用的偏好才寫進總記憶。\n\nHi";
  const messages: string[] = [];
  const b = new OpenMausBotBackend({
    messagesUrl: "http://localhost",
    apiKey: crypto.randomUUID(),
    waitSeconds: 5,
    fetchImpl: async (_, o) => {
      messages.push(JSON.parse(String(o?.body)).message);
      return Response.json({ reply: "ok" });
    },
  });
  for (const mode of [undefined, "text", "voice"] as const) {
    const request = {
      mode,
      conversationKey: "k",
      guildName: "G",
      channelName: "C",
      authorDisplayName: "A",
      threadName: "T",
      channelTopic: " topic ",
      content: "Hi",
    };
    if (mode === "voice") messages.push(buildMessage(request));
    else await b.generate(request);
  }
  expect(messages.slice(0, 2)).toEqual([golden, golden]);
  expect(messages[2]).toContain("語音頻道: C");
  expect(messages[2]).not.toContain("頻道記憶");
  expect(messages[2]).toContain("用你的記憶與工具把事情做完");
});
it("B defaults", () => {
  expect(loadConfig(env).voice).toEqual({
    enabled: true,
    channelId: ROOM,
    channelIds: [ROOM],
    apiKey: key,
    wakeWords: words.split(","),
    sttModel: "gpt-transcribe",
    sttLanguage: "zh",
    ttsVoice: "marin",
    silenceMs: 800,
    minUtteranceMs: 400,
    maxUtteranceMs: 20000,
    followupWindowMs: 8000,
    emptyLeaveMs: 3000,
    replyTimeoutMs: 60000,
    maxReplyChars: 300,
    maxTurnsPerMinute: 4,
    maxSttPerMinute: 30,
    debugTranscripts: false,
  });
});
const ranges = {
  SILENCE_MS: [300, 3000],
  MIN_UTTERANCE_MS: [100, 2000],
  MAX_UTTERANCE_MS: [2000, 60000],
  FOLLOWUP_WINDOW_MS: [0, 30000],
  EMPTY_LEAVE_MS: [0, 60000],
  REPLY_TIMEOUT_MS: [5000, 300000],
  MAX_REPLY_CHARS: [50, 1000],
  MAX_TURNS_PER_MINUTE: [1, 8],
  MAX_STT_PER_MINUTE: [1, 120],
};
for (const [name, values] of Object.entries({
  ...Object.fromEntries(
    Object.entries(ranges).map(([k, [l, h]]) => [k, [String(l - 1), String(h + 1), "1.5", "NaN"]]),
  ),
  ENABLED: ["maybe"],
  DEBUG_TRANSCRIPTS: ["invalid"],
  CHANNEL_ID: [undefined, "123", "not-a-snowflake"],
  API_KEY: [undefined, " "],
  WAKE_WORDS: ["x", "", Array(31).fill("lu").join(","), "l".repeat(21)],
  STT_MODEL: ["", "whisper-1", key],
  STT_LANGUAGE: [""],
  TTS_VOICE: ["", "eve", key],
})) {
  it("B invalid " + name, () => {
    const k = "DISCORD_VOICE_" + name;
    for (const bad of values)
      expect(loadConfig({ ...env, [k]: bad }).voice).toEqual({ enabled: false, disabledReason: k });
  });
}
it("B3 backend", () =>
  expect(
    loadConfig({
      ...env,
      AGENT_BACKEND: "openai",
      API_KEY: crypto.randomUUID(),
      API_BASE_URL: "http://localhost",
      MODEL: "test",
    }).voice,
  ).toEqual({ enabled: false, disabledReason: "AGENT_BACKEND" }));
it("B5 type and guild", async () => {
  const { validRoom } = await vi.importActual<typeof import("./index.js")>("./index.js");
  const room = { id: ROOM, guildId: "g", type: ChannelType.GuildVoice };
  expect(validRoom(room, ["g"], ROOM)).toBe(true);
  expect(validRoom(room, ["x"], ROOM)).toBe(false);
  expect(validRoom({ ...room, type: ChannelType.GuildStageVoice }, [], ROOM)).toBe(false);
  expect(validRoom({ ...room, id: "x" }, [], ROOM)).toBe(false);
});
it.each(["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"])(
  "E8 voice %s and ignored legacy language", (voice) => {
    for (const language of ["", "zh", "???"]) {
      const config = loadConfig({ ...env, DISCORD_VOICE_TTS_VOICE: voice, DISCORD_VOICE_TTS_LANGUAGE: language });
      expect(config.voice).toMatchObject({ enabled: true, ttsVoice: voice });
      expect(config.voice).not.toHaveProperty("ttsLanguage");
    }
  },
);
