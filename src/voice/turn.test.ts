import { vi, it, expect, beforeEach, afterEach } from "vitest";
import { TurnController } from "./turn.js";
import { loadVoiceConfig, words, ROOM, type Enabled } from "./config.js";
import { PhraseCache } from "./phrases.js";
import { ProviderError } from "./stt.js";
import { matchWake } from "./wakeWord.js";
import { Capture } from "./capture.js";
import { eligible } from "./access.js";
const c = loadVoiceConfig({
  AGENT_BACKEND: "openmausbot",
  DISCORD_VOICE_CHANNEL_ID: ROOM,
  DISCORD_VOICE_API_KEY: crypto.randomUUID(),
  DISCORD_VOICE_ENABLED: "true",
}) as Enabled;
const a = { name: "a\n\0" + "長".repeat(100), id: "1", roles: ["x"], bot: false },
  b = { ...a, id: "2" };
const pcm = Buffer.alloc(16000);
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function setup(config: Partial<Enabled> = {}) {
  const transcribe = vi.fn(async () => "露露，問題");
  const synthesize = vi.fn(async () => Buffer.from("answer"));
  const generate = vi.fn(async (_req: any) => ({ text: "回答" }));
  const play = vi.fn(async (_audio: Buffer, _signal: AbortSignal) => {});
  const stop = vi.fn();
  const cache = new PhraseCache();
  for (const key of ["ack", "thinking", "timeout", "error", "sttDown"] as const)
    cache.set(key, Buffer.from(key));
  const t = new TurnController({ ...c, ...config }, ROOM + ":1", {
    stt: { transcribe },
    tts: { synthesize },
    backend: { answerWithoutTools: generate },
    player: { play, stop },
    cache,
    now: () => Date.now(),
    channelName: "C",
    guildName: "G",
    gate: () => true,
    clear: vi.fn(),
  });
  return { t, transcribe, synthesize, play, generate, stop, cache, hear: (s = a) => t.hear(s, pcm) };
}
it.each([
  ["Lulu 今天台北天氣怎樣", "今天台北天氣怎樣"],
  ["欸露露，幫我查匯率", "幫我查匯率"],
  ["明天幾點開會啊，Lulu？", "明天幾點開會啊"],
  ["Lu Lu, what time is it", "what time is it"],
  ["露露", ""],
  ["我昨天跟露露說過了", null],
  ["陸陸續續有人來了", null],
  ["今天天氣不錯", null],
  ["", null],
  ["嘿 hi ＬｕＬｕ，Hello!", "Hello!"],
])("D1 %s", (input, content) =>
  expect(matchWake(input!, c.wakeWords)).toEqual({ matched: content !== null, content: content ?? "" }),
);
it.each(words.split(","))("D1 positions %s", (w) => {
  expect(matchWake(w + "問題", c.wakeWords).content).toBe("問題");
  expect(matchWake("問題" + w + "呀", c.wakeWords).content).toBe("問題");
  expect(matchWake("問題" + w + "問題", c.wakeWords).matched).toBe(false);
});
it("D2 successful reply renews the followup window only for the same speaker", async () => {
  const f = setup();
  f.transcribe.mockResolvedValueOnce("露露").mockResolvedValue("幾點");
  await f.hear();
  expect(f.play.mock.calls[0][0].toString()).toBe("ack");
  await advance(500);
  await f.hear(b);
  expect(f.generate).not.toHaveBeenCalled();
  await f.hear();
  expect(f.generate).toHaveBeenCalledOnce();
  await advance(c.followupWindowMs - 1);
  await f.hear(b);
  expect(f.generate).toHaveBeenCalledOnce();
  await f.hear();
  expect(f.generate).toHaveBeenCalledTimes(2);
  expect(f.generate.mock.calls[1][0]).toEqual(f.generate.mock.calls[0][0]);
  await advance(c.followupWindowMs);
  await f.hear();
  expect(f.generate).toHaveBeenCalledTimes(2);
  expect(f.generate.mock.calls[0][0]).toEqual({
    mode: "voice",
    conversationKey: "voice:" + ROOM + ":1:0",
    content: "幾點",
    authorDisplayName: "a" + "長".repeat(63),
    channelName: "C",
    guildName: "G",
  });
});
it.each([0, 8000])("D2 expired/disabled %s", async (followupWindowMs) => {
  const f = setup({ followupWindowMs });
  f.transcribe.mockResolvedValueOnce("露露").mockResolvedValue("幾點");
  await f.hear();
  await advance(followupWindowMs);
  await f.hear();
  expect(f.generate).not.toHaveBeenCalled();
  expect(f.play).toHaveBeenCalledTimes(followupWindowMs ? 1 : 0);
});
it("D3 simultaneous STT and in-flight cap", async () => {
  const f = setup();
  await Promise.all([f.hear(), f.hear(b), f.hear()]);
  expect(f.transcribe).toHaveBeenCalledTimes(2);
  expect(f.generate).toHaveBeenCalledOnce();
  expect(f.synthesize).toHaveBeenCalledOnce();
});
it.each(["THINKING", "SPEAKING"])("D4/D7 %s", async (phase) => {
  const f = setup(),
    late = Promise.withResolvers<string>(),
    answer = Promise.withResolvers<{ text: string }>(),
    played = Promise.withResolvers<void>();
  f.transcribe.mockReturnValueOnce(late.promise);
  if (phase === "THINKING") f.generate.mockReturnValue(answer.promise);
  else f.play.mockReturnValue(played.promise);
  const jobs = [f.hear(b), f.hear()];
  await advance();
  expect(f.t.state).toBe(phase);
  const cap = new Capture(
    c,
    () => f.t.listening(),
    () => a,
    vi.fn(),
  );
  expect(cap.open(a.id, vi.fn())).toBeUndefined();
  late.resolve("Lulu hello");
  await f.hear();
  await advance();
  expect(f.generate).toHaveBeenCalledOnce();
  expect(f.transcribe).toHaveBeenCalledTimes(2);
  f.t.close();
  expect(f.stop).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  answer.resolve({ text: "late" });
  played.resolve();
  await Promise.all(jobs);
  expect(f.t.state).toBe(phase);
  expect(f.play).toHaveBeenCalledTimes(phase === "THINKING" ? 0 : 1);
});
it("D5 timeout rotates and ignores late reply", async () => {
  const f = setup(),
    deferred = Promise.withResolvers<{ text: string }>();
  f.generate.mockReturnValueOnce(deferred.promise);
  const job = f.hear();
  await advance(60000);
  await job;
  expect(f.play.mock.calls.map(([buf]) => buf.toString())).toEqual(["thinking", "timeout"]);
  deferred.resolve({ text: "late" });
  await advance(500);
  await f.hear();
  expect(f.synthesize).toHaveBeenCalledOnce();
  expect(f.generate.mock.calls[1][0].conversationKey).not.toBe(f.generate.mock.calls[0][0].conversationKey);
});
it("thinking prompt finishes first", async () => {
  const f = setup(),
    d = Promise.withResolvers<{ text: string }>(),
    p = Promise.withResolvers<void>();
  f.generate.mockReturnValueOnce(d.promise);
  f.play.mockReturnValueOnce(p.promise);
  const job = f.hear();
  await advance(4000);
  d.resolve({ text: "answer" });
  await advance();
  expect(f.play).toHaveBeenCalledOnce();
  p.resolve();
  await job;
  expect(f.play).toHaveBeenCalledTimes(2);
});
it.each(["409", "429", "502", "needs_approval", "network"])("D6 %s", async (reason) => {
  const f = setup();
  f.generate.mockRejectedValueOnce(new Error(reason));
  await f.hear();
  expect(f.play.mock.calls[0][0].toString()).toBe("error");
  expect(f.synthesize).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(reason);
  await advance(500);
  await f.hear();
  expect(f.generate.mock.calls[1][0].conversationKey).toMatch(/:1$/);
});
it.each(["stt", "backend", "tts", "play"])("D8 pending %s", async (kind) => {
  const f = setup();
  const stuck = new Promise<never>(() => {});
  ({ stt: f.transcribe, backend: f.generate, tts: f.synthesize, play: f.play })[kind]!.mockReturnValue(stuck);
  const job = f.hear();
  await advance({ stt: 10000, backend: 60000, tts: 140000, play: 140000 }[kind]);
  await job;
  expect(f.t.state).toBe("LISTENING");
  if (kind === "backend") {
    expect(f.t.listening()).toBe(false);
    await advance(500);
  }
  expect(f.t.listening()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it("D9 sliding limits", async () => {
  const f = setup({ maxTurnsPerMinute: 1, maxSttPerMinute: 2 });
  await f.hear();
  await advance(500);
  await f.hear();
  await f.hear();
  expect(f.generate).toHaveBeenCalledOnce();
  expect(f.transcribe).toHaveBeenCalledTimes(2);
  await advance(60000);
  await f.hear();
  expect(f.generate).toHaveBeenCalledTimes(2);
});
it("D10 capture limits, silence, gate and access", async () => {
  const p = { allowAllUsers: false, allowedUsers: [], allowedRoles: ["x"] };
  expect(eligible(p, a)).toBe(true);
  expect(eligible({ ...p, allowedRoles: [] }, a)).toBe(false);
  expect(eligible({ ...p, allowAllUsers: true }, { ...a, bot: true })).toBe(false);
  const emit = vi.fn(),
    close = vi.fn();
  let gate = true;
  const cap = new Capture(
    c,
    () => gate,
    (id) => (eligible(p, { ...a, roles: id === "denied" ? [] : a.roles, bot: id === "bot" }) ? a : undefined),
    emit,
  );
  for (const id of ["denied", "bot"]) expect(cap.open(id, close)).toBeUndefined();
  const [one, two, three, four, five] = ["1", "2", "3", "4", "5"].map((id) => cap.open(id, close));
  expect(five).toBeUndefined();
  expect(four).toBeDefined();
  one!.packet(() => Buffer.alloc(399 * 32));
  two!.packet(() => Buffer.alloc(21000 * 32));
  expect(emit.mock.calls[0][1].length).toBe(20000 * 32);
  three!.packet(() => pcm);
  await advance(800);
  expect(emit).toHaveBeenCalledTimes(2);
  gate = false;
  const decode = vi.fn();
  four!.packet(decode);
  expect(decode).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});
it.each([401, 403, 500])("E2 breaker %s", async (status) => {
  const f = setup();
  f.transcribe.mockRejectedValue(new ProviderError(status));
  const n = status === 500 ? 3 : 1,
    ms = n === 3 ? 60000 : 600000;
  for (let i = 0; i < n; i++) await f.hear();
  await advance(ms - 1);
  await f.hear();
  expect(f.transcribe).toHaveBeenCalledTimes(n);
  expect(f.play).toHaveBeenCalledTimes(n === 3 ? 1 : 0);
  await advance(1);
  await f.hear();
  expect(f.transcribe).toHaveBeenCalledTimes(n + 1);
});
it("drops stale STT even after cooldown", async () => {
  const f = setup(),
    d = Promise.withResolvers<string>();
  f.transcribe.mockReturnValueOnce(d.promise);
  const slow = f.hear();
  await f.hear(b);
  await advance(600);
  d.resolve("露露 遲到");
  await slow;
  expect(f.generate).toHaveBeenCalledOnce();
});
it("no uncalled transcript in log or backend", async () => {
  const f = setup();
  f.transcribe.mockResolvedValue("昨天提到露露但沒有叫名");
  await f.hear();
  expect(f.generate).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain("昨天");
});
it("cache misses and failed TTS stay silent", async () => {
  const f = setup();
  f.cache.clear();
  f.transcribe.mockResolvedValueOnce("露露").mockResolvedValue("問題");
  f.synthesize.mockRejectedValue(new Error("private"));
  await f.hear();
  await f.hear();
  expect(f.generate).toHaveBeenCalledOnce();
  expect(f.play).not.toHaveBeenCalled();
  expect(f.t.listening()).toBe(true);
});
