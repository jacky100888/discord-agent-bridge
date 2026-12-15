import { channel } from "node:diagnostics_channel";
import { vi, it, expect, beforeEach, afterEach } from "vitest";
import { loadVoiceConfig, ROOM, type Enabled } from "./config.js";
import { OpenAIStt } from "./stt.js";
import { OpenAITts, maxBytes, stereo } from "./tts.js";
import { toSpeechText } from "./speech.js";
import { PhraseCache } from "./phrases.js";
const key = crypto.randomUUID();
const c = loadVoiceConfig({
  AGENT_BACKEND: "openmausbot",
  DISCORD_VOICE_CHANNEL_ID: ROOM,
  DISCORD_VOICE_API_KEY: key,
  DISCORD_VOICE_ENABLED: "true",
}) as Enabled;
const signal = new AbortController().signal;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  sockets.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("no network");
    }),
  );
});
afterEach(() => {
  expect(sockets.every((ws) => ws.close.mock.calls.length === 1)).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(key);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("E1 STT multipart WAV", async () => {
  const http = vi.fn(async (_url: unknown, _req?: RequestInit) => Response.json({ text: " 露露 " }));
  expect(await new OpenAIStt({ ...c, sttLanguage: "en", wakeWords: ["other"] }, http).transcribe(Buffer.alloc(32), signal)).toBe("露露");
  const [url, req] = http.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
  expect(req!.method).toBe("POST");
  expect(req!.redirect).toBe("error");
  expect(req!.headers).toEqual({ Authorization: "Bearer " + key });
  const body = req!.body as FormData;
  expect([...body.keys()]).toEqual(["model", "language", "response_format", "stream", "keywords", "keywords", "file"]);
  expect([body.get("model"), body.get("language"), body.get("response_format"), body.get("stream"), ...body.getAll("keywords")]).toEqual([
    "gpt-transcribe",
    "en",
    "json",
    "false",
    "Lulu",
    "露露",
  ]);
  expect((body.get("file") as File).name).toMatch(/\.wav$/);
  const h = Buffer.from(await (body.get("file") as File).arrayBuffer());
  expect(h.toString("ascii", 0, 4)).toBe("RIFF");
  expect(h.toString("ascii", 8, 12)).toBe("WAVE");
  expect([
    h.readUInt16LE(20),
    h.readUInt16LE(22),
    h.readUInt32LE(24),
    h.readUInt16LE(34),
    h.readUInt32LE(40),
  ]).toEqual([1, 1, 16000, 16, 32]);
});
it.each([401, 403, 429, 500, "json", "missing", "network", "stalled"])(
  "E2 STT never retries %s",
  async (kind) => {
    const http = vi.fn(async () => {
      if (typeof kind === "number") return new Response(key, { status: kind });
      if (kind === "network") throw new Error(key);
      if (kind === "stalled") return new Promise<Response>(() => {});
      return kind === "json" ? new Response("bad") : Response.json({});
    });
    const check = expect(new OpenAIStt(c, http).transcribe(Buffer.alloc(2), signal)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10000);
    await check;
    expect(http).toHaveBeenCalledOnce();
  },
);
const sockets: FakeSocket[] = [];
class FakeSocket {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  close = vi.fn();
  sent: any[] = [];
  constructor(readonly url: string, readonly options: unknown) {
    channel("undici:request:create").publish({ request: this });
    sockets.push(this);
  }
  send(value: string) { this.sent.push(JSON.parse(value)); }
  emit(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
  audio(bytes = Buffer.from([1, 2, 3, 4])) {
    this.emit({ type: "response.output_audio.delta", delta: bytes.toString("base64") });
  }
  done(status = "completed", output: object[] = []) {
    this.emit({ type: "response.done", response: { status, output } });
  }
  fail(statusCode: number) {
    channel("undici:request:headers").publish({ request: this, response: { statusCode } });
    this.onerror?.();
  }
}
it("E6/E7 audio-only out-of-band request, 24→48 kHz and stereo", async () => {
  const result = new OpenAITts(c).synthesize("測試", signal);
  const ws = sockets[0];
  ws.onopen!();
  expect(ws.url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini");
  expect(ws.options).toEqual({ headers: { Authorization: "Bearer " + key } });
  expect(ws.sent).toEqual([
    { type: "session.update", session: {
      type: "realtime", model: "gpt-realtime-2.1-mini", output_modalities: ["audio"], tools: [],
      audio: { input: { turn_detection: null }, output: { format: { type: "audio/pcm", rate: 24000 }, voice: "marin" } },
    } },
    { type: "response.create", response: {
      conversation: "none", output_modalities: ["audio"], tools: [], instructions: expect.stringContaining("測試"),
    } },
  ]);
  ws.emit({ type: "response.output_audio_transcript.delta", delta: "不回傳" });
  ws.audio();
  await vi.advanceTimersByTimeAsync(21000);
  expect(ws.close).not.toHaveBeenCalled();
  ws.done();
  const buf = await result;
  expect([...buf]).toEqual([1, 2, 1, 2, 3, 4, 3, 4]);
  expect([...stereo(buf)]).toEqual([1, 2, 1, 2, 1, 2, 1, 2, 3, 4, 3, 4, 3, 4, 3, 4]);
  expect(vi.getTimerCount()).toBe(0);
});
it("E6 warms each fixed phrase on a separate socket", async () => {
  const cache = new PhraseCache();
  const result = cache.warm(new OpenAITts(c), signal);
  for (let i = 0; i < 5; i++) {
    const ws = sockets[i];
    ws.onopen!();
    ws.audio();
    ws.done();
    await vi.advanceTimersByTimeAsync(0);
  }
  await result;
  expect(cache.size).toBe(5);
  expect(new Set(sockets.map((ws) => ws.sent[1].response.instructions)).size).toBe(5);
});
it.each([400, 401, 403, 404, 429, 500, 502, 503, "network", "rate_limit_exceeded"])(
  "E6 bounded retry for %s", async (kind) => {
    const check = expect(new OpenAITts(c).synthesize("測試", signal)).rejects.toThrow();
    const fail = (ws: FakeSocket) => {
      if (typeof kind === "number") ws.fail(kind);
      else if (kind === "network") ws.onerror!();
      else ws.emit({ type: "error", error: { code: kind, message: key } });
    };
    fail(sockets[0]);
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const retry = [429, 500, 503, "network", "rate_limit_exceeded"].includes(kind);
    expect(sockets).toHaveLength(retry ? 2 : 1);
    if (retry) fail(sockets[1]);
    await check;
    if (kind === 401) expect(console.warn).toHaveBeenCalledWith("[voice] tts auth failed");
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each([
  { type: "response.function_call_arguments.delta" },
  { type: "response.output_item.added", item: { type: "function_call" } },
  { type: "response.mcp_call.completed" },
  { type: "response.custom_tool_call.delta" },
  { type: "response.done", response: { status: "completed", output: [{ type: "function_call" }] } },
  { type: "response.output_audio.delta", delta: "??" },
  { type: "response.done", response: { status: "failed" } },
])("E7 discards buffered audio on %j", async (event) => {
  const check = expect(new OpenAITts(c).synthesize("測試", signal)).rejects.toThrow();
  sockets[0].audio();
  sockets[0].emit(event);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  sockets[0].done();
  await check;
  expect(sockets).toHaveLength(1);
});
it.each(["stalled", "unfinished", "empty", "odd", "oversize", "abort"])("E7 %s", async (kind) => {
  const controller = new AbortController();
  const check = expect(new OpenAITts(c).synthesize("測試", controller.signal)).rejects.toThrow();
  const ws = sockets[0];
  if (kind === "abort") controller.abort();
  if (kind === "stalled" || kind === "unfinished") {
    if (kind === "unfinished") ws.audio();
    await vi.advanceTimersByTimeAsync(kind === "stalled" ? 20000 : 120000);
  }
  if (kind === "oversize") {
    expect(maxBytes).toBe(5760000);
    ws.audio(Buffer.alloc(maxBytes));
    expect(ws.close).not.toHaveBeenCalled();
    ws.audio();
  }
  if (kind === "odd") ws.audio(Buffer.alloc(3));
  if (kind === "odd" || kind === "empty") ws.done();
  await check;
  expect(sockets).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
it.each([
  ["# **好** _呀_", "好 呀"],
  ["```ts\nsecret\n```", "程式碼略過"],
  ["見 https://example.com", "見 連結略過"],
  ["好\n附件: /private/missing", "好"],
  ["好😀", "好"],
  ["<a>[b]", "ab"],
  ["- 清單", "清單"],
])("E5 cleans %s", (raw, want) => expect(toSpeechText(raw, 100)).toBe(want));
it("E5 truncates on a sentence", () =>
  expect(toSpeechText("好。" + "長".repeat(100), 50)).toBe("好。後面先略過。"));
it("cache retries only missed phrases", async () => {
  const cache = new PhraseCache(),
    synthesize = vi.fn(async () => Buffer.alloc(2)).mockRejectedValueOnce(new Error());
  await cache.warm({ synthesize }, signal);
  expect(cache.size).toBe(4);
  await cache.warm({ synthesize }, signal);
  expect(cache.size).toBe(5);
  expect(synthesize).toHaveBeenCalledTimes(6);
});

it("offline Raw stereo → Opus → 16 kHz mono", async () => {
  vi.useRealTimers();
  const { createAudioResource, StreamType } = await import("@discordjs/voice");
  const { Readable } = await import("node:stream");
  const { default: Opus } = await import("opusscript");
  const { frames } = await import("./tts.js");
  const source = Readable.from(frames(Buffer.alloc(19200)), { objectMode: false });
  const stream = createAudioResource(source, { inputType: StreamType.Raw }).playStream;
  const decoder = new Opus(16000, 1);
  let bytes = 0;
  try {
    for await (const packet of stream) bytes += decoder.decode(packet).length;
  } finally {
    decoder.delete();
  }
  expect(bytes).toBe(200 * 32);
});
