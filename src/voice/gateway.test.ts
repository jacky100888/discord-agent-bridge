import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it, vi, expect, afterEach } from "vitest";
import { ChannelType, Events, type Client } from "discord.js";
import { loadConfig } from "../config.js";
import { ROOM } from "./config.js";
import { attachVoice } from "./index.js";

const mock = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@discordjs/voice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@discordjs/voice")>()),
  joinVoiceChannel: mock.connect,
  generateDependencyReport: () => "offline",
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("real bridge wiring, permission gate, receive teardown, latch and deletion", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const http = vi.fn();
  const sockets: WarmSocket[] = [];
  class WarmSocket {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    close = vi.fn();
    constructor(readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    send(data: string) {
      if (JSON.parse(data).type !== "response.create") return;
      const delta = Buffer.alloc(960).toString("base64");
      this.onmessage?.({ data: JSON.stringify({ type: "response.output_audio.delta", delta }) });
      this.onmessage?.({ data: JSON.stringify({ type: "response.done", response: { status: "completed" } }) });
    }
  }
  vi.stubGlobal("WebSocket", WarmSocket);
  vi.stubGlobal("fetch", http);
  const config = loadConfig({
    DISCORD_BOT_TOKEN: crypto.randomUUID(),
    AGENT_BACKEND: "openmausbot",
    OPENMAUSBOT_API_KEY: crypto.randomUUID(),
    OPENMAUSBOT_MESSAGES_URL: "http://localhost",
    DISCORD_ALLOW_ALL_USERS: "true",
    DISCORD_VOICE_ENABLED: "true",
    DISCORD_VOICE_API_KEY: crypto.randomUUID(),
    DISCORD_VOICE_CHANNEL_ID: ROOM,
  });
  const voice: { channelId: string | null } = { channelId: null };
  const human = {
    channelId: ROOM,
    member: { id: "user", displayName: "name", roles: { cache: new Map() }, user: { bot: false } },
  };
  const states = new Map([["user", human]]);
  const guild = {
    id: "guild",
    members: { me: { voice } },
    voiceStates: { cache: states },
    shard: { send: vi.fn() },
  };
  let allowed = false;
  const room = {
    type: ChannelType.GuildVoice,
    id: ROOM,
    guildId: guild.id,
    guild,
    permissionsFor: () => ({ has: () => allowed }),
  };
  const client = Object.assign(new EventEmitter(), {
    user: { id: "me" },
    guilds: { cache: new Map([[guild.id, guild]]) },
    channels: { fetch: vi.fn(async () => room) },
  });
  const stream = new PassThrough();
  const speaking = new EventEmitter();
  const conn = Object.assign(new EventEmitter(), {
    state: { status: "signalling" },
    joinConfig: { channelId: ROOM },
    receiver: { speaking, subscribe: vi.fn(() => stream) },
    subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
    destroy: vi.fn(),
  });
  mock.connect.mockReturnValue(conn);
  attachVoice(client as unknown as Client, config);
  client.emit(Events.ClientReady);
  await vi.advanceTimersByTimeAsync(0);
  expect(mock.connect).not.toHaveBeenCalled();
  allowed = true;
  await vi.advanceTimersByTimeAsync(2000);
  expect(mock.connect).toHaveBeenCalledWith(
    expect.objectContaining({ guildId: "guild", channelId: ROOM, selfDeaf: false, selfMute: false }),
  );
  voice.channelId = ROOM;
  conn.state.status = "ready";
  conn.emit("stateChange");
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(5);
  expect(http).not.toHaveBeenCalled();
  for (const socket of sockets) {
    expect(socket.url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini");
    expect(socket.close).toHaveBeenCalledOnce();
  }
  speaking.emit("start", "user");
  expect(conn.receiver.subscribe).toHaveBeenCalledOnce();
  voice.channelId = "elsewhere";
  client.emit(Events.VoiceStateUpdate, {}, { id: "me", guild, channelId: voice.channelId });
  expect(stream.destroyed).toBe(true);
  expect(conn.destroy).toHaveBeenCalledOnce();
  expect(conn.listenerCount("stateChange")).toBe(0);
  expect(speaking.listenerCount("start")).toBe(0);
  speaking.emit("start", "user");
  client.emit(Events.ShardResume);
  await vi.advanceTimersByTimeAsync(60000);
  expect(mock.connect).toHaveBeenCalledOnce();
  expect(conn.receiver.subscribe).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(5);
  expect(http).not.toHaveBeenCalled();
  client.emit(Events.ChannelDelete, room);
  expect(client.listenerCount(Events.VoiceStateUpdate)).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
