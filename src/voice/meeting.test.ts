import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadVoiceConfig, ROOM, type Enabled } from "./config.js";
import { Meeting } from "./meeting.js";
import { PhraseCache } from "./phrases.js";
import { OpenAIVoiceResponder, TurnController } from "./turn.js";

const config = loadVoiceConfig({
  DISCORD_VOICE_ENABLED: "true",
  DISCORD_VOICE_CHANNEL_ID: ROOM,
  DISCORD_VOICE_API_KEY: crypto.randomUUID(),
  AGENT_BACKEND: "openmausbot",
}) as Enabled;
const start = Date.parse("2026-12-15T08:51:00.000Z");
const file = new Date(start).toISOString() + ".md";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "voice-meeting-"));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected request"); }));
});
afterEach(async () => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
const read = () => readFile(join(dir, file), "utf8");
const reply = (content: string, extra = {}) => Response.json({
  choices: [{ finish_reason: "stop", message: { role: "assistant", content, ...extra } }],
});
function setup() {
  let now = start;
  const http = vi.fn(async (_url: unknown, _opts?: RequestInit) => reply("**週五交付。**"));
  const backend = new OpenAIVoiceResponder(config.apiKey, http);
  const meeting = new Meeting(start, config, backend.summarizeWithoutTools.bind(backend), dir);
  const play = vi.fn(async () => {});
  const synthesize = vi.fn(async (_text: string) => Buffer.alloc(2));
  const turn = new TurnController(config, "voice:test", {
    meeting, backend, cache: new PhraseCache(), player: { play, stop: vi.fn() },
    stt: { transcribe: async (pcm) => pcm.toString() }, tts: { synthesize },
    now: () => now, gate: () => true, canReply: (id) => id !== "禁止",
    clear: vi.fn(), channelName: "會議室", guildName: "測試",
  });
  const hear = async (text: string, name = "小明") => {
    await turn.hear({ name, id: name, bot: false, roles: [] }, Buffer.from(text));
    now += 600;
  };
  const body = (i = 0) => JSON.parse(String(http.mock.calls[i][1]?.body));
  const entries = (i = 0) => JSON.parse(body(i).messages[1].content);
  return { http, meeting, turn, hear, body, entries, play, synthesize };
}

it("會議記錄只寫檔，不朗讀，之後還能繼續記", async () => {
  const f = setup();
  await f.hear("週五交付第一版。", "小芳");
  expect(await f.meeting.writeQuiet()).toBe("ok");
  expect(f.synthesize).not.toHaveBeenCalled();
  expect(await read()).toContain("週五交付。");
  await f.hear("再補一點。", "小芳");
  expect(await f.meeting.writeQuiet()).toBe("ok");
  expect(f.synthesize).not.toHaveBeenCalled();
  f.turn.close();
});
it.each(["露露，總結。", "會議紀錄，Lulu", "Lulu，會議總結！"])("%s 只朗讀無工具摘要，朗讀後只存同一份摘要", async (command) => {
  const f = setup();
  await f.hear("週五交付第一版。", "小芳");
  await f.hear("不能收錄", "禁止");
  await f.hear("總結");
  expect(f.http).not.toHaveBeenCalled();
  let filesDuringPlayback: string[] | undefined;
  f.play.mockImplementationOnce(async () => {
    filesDuringPlayback = await readdir(dir);
  });
  await f.hear(command);
  expect(filesDuringPlayback).toEqual([]);
  expect(f.entries()).toEqual([
    { time: new Date(start).toISOString(), speaker: "小芳", text: "週五交付第一版。" },
    { time: new Date(start + 1200).toISOString(), speaker: "小明", text: "總結" },
    { time: new Date(start + 1800).toISOString(), speaker: "小明", text: command },
  ]);
  expect(f.http.mock.calls[0][0]).toBe("https://api.openai.com/v1/chat/completions");
  expect(f.body()).toMatchObject({ model: "gpt-6.2-sol", tools: [], tool_choice: "none" });
  expect(f.body().messages[0].content).toContain("繁體中文");
  expect(f.synthesize.mock.calls[0][0]).toBe("週五交付。");
  expect(f.play).toHaveBeenCalledOnce();
  expect(await read()).toBe("時間：2026-12-15T08:51:00.000Z\n\n說話者：小芳、小明\n\n## 摘要\n\n週五交付。\n");
  expect((await stat(join(dir, file))).mode & 0o777).toBe(0o600);
  f.turn.close();
  await f.meeting.finish();
  expect(f.http).toHaveBeenCalledOnce();
});

it("追問窗只接受同一人，摘要不混入一般問答上下文", async () => {
  const f = setup();
  await f.hear("露露");
  await f.hear("總結", "小芳");
  expect(f.http).not.toHaveBeenCalled();
  await f.hear("會議紀錄。");
  expect(f.entries()).toHaveLength(3);
  await f.hear("總結怎麼寫？");
  expect(f.body(1).messages).toHaveLength(2);
  expect(f.body(1).messages[1].content).toBe("總結怎麼寫？");
  await f.hear("露露，會議總結");
  expect(f.body(2).messages).toHaveLength(2);
  expect(f.entries(2)).toHaveLength(5);
});

it("以發言時間保留最近 200 則，離房靜默存檔，下一場重新開始", async () => {
  const f = setup();
  for (let i = 201; i >= 0; i--) f.meeting.record(start + i, "甲", "內容" + i);
  f.turn.close();
  await Promise.all([f.meeting.finish(), f.meeting.finish()]);
  expect(f.entries()).toHaveLength(200);
  expect(f.entries()[0].text).toBe("內容2");
  expect(f.entries()[199].text).toBe("內容201");
  expect(f.http).toHaveBeenCalledOnce();
  expect(f.synthesize).not.toHaveBeenCalled();
  expect(f.play).not.toHaveBeenCalled();
  expect(await read()).toContain("週五交付。");
  const next = setup();
  await next.hear("露露，總結");
  expect(next.entries()).toHaveLength(1);
});

it("無發言不推論、不建檔", async () => {
  const f = setup();
  await f.hear("   ");
  await f.meeting.finish();
  expect(f.http).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

it("總結後有新發言，離房只更新同一檔", async () => {
  const f = setup();
  await f.hear("露露，總結");
  await f.hear("改下週一交付", "小芳");
  f.http.mockResolvedValueOnce(reply("改為週一交付。"));
  f.turn.close();
  await f.meeting.finish();
  expect(f.entries(1).at(-1).text).toBe("改下週一交付");
  expect(f.play).toHaveBeenCalledOnce();
  expect(await readdir(dir)).toEqual([file]);
  expect(await read()).toContain("改為週一交付。");
});

it("推論中離房不重送、不朗讀，仍寫入摘要", async () => {
  const f = setup();
  const request = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  f.http.mockImplementationOnce(() => { started.resolve(); return request.promise; });
  const turn = f.hear("Lulu，總結");
  await started.promise;
  f.turn.close();
  const closing = f.meeting.finish();
  request.resolve(reply("週四開會。"));
  await Promise.all([turn, closing]);
  expect(f.http).toHaveBeenCalledOnce();
  expect(f.synthesize).not.toHaveBeenCalled();
  expect(await read()).toContain("週四開會。");
});

it("遮蔽姓名、逐字稿與摘要中的憑證", async () => {
  const f = setup();
  const sensitive = crypto.randomUUID();
  await f.hear("API key=" + sensitive, "甲\n" + config.apiKey);
  f.http.mockResolvedValueOnce(reply("決議保密。" + config.apiKey + "。token=" + sensitive + "。.env"));
  await f.hear("露露，總結");
  for (const value of [JSON.stringify(f.entries()), await read(), f.synthesize.mock.calls[0][0]]) {
    expect(value).not.toContain(config.apiKey);
    expect(value).not.toContain(sensitive);
    expect(value).not.toMatch(/token|\.env|API key/i);
  }
});

it("摘要含工具呼叫時拒絕，離房只留下失敗標記", async () => {
  const f = setup();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await f.hear("測試發言");
  f.http.mockResolvedValueOnce(reply("已付款", { tool_calls: [{ type: "function" }] }));
  await f.meeting.finish();
  expect(await read()).toContain("摘要產生失敗");
  expect(await read()).not.toMatch(/已付款|測試發言/);
  expect(f.synthesize).not.toHaveBeenCalled();
});
