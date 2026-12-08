import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelType, type Client, type Message } from "discord.js";
import type { AgentRequest } from "../agent/backend.js";
import { loadConfig, type Config } from "../config.js";
import { attachMessageHandler, type MessageHandlerOptions } from "./bot.js";

function setup(overrides: Partial<Config> = {}, options: MessageHandlerOptions = {}) {
  const config = {
    ...loadConfig({
      DISCORD_BOT_TOKEN: "test-token",
      AGENT_BACKEND: "openmausbot",
      OPENMAUSBOT_MESSAGES_URL: "http://127.0.0.1/hooks/api/bots/test/messages",
      OPENMAUSBOT_API_KEY: "test-key",
    }),
    allowAllUsers: true,
    requireMention: false,
    ignoredChannels: ["ignored"],
    ...overrides,
  };
  const fetchChannel = vi.fn();
  const client = Object.assign(new EventEmitter(), {
    user: { id: "bot-1" },
    channels: { fetch: fetchChannel },
  });
  const generate = vi.fn(async (request: AgentRequest) => ({ text: request.content }));
  attachMessageHandler(client as unknown as Client, config, { name: "test", generate }, options);
  return { client, fetchChannel, generate };
}

function makeChannel(thread = false, parentId: string | null = null) {
  return {
    type: thread ? ChannelType.PublicThread : ChannelType.GuildText,
    isThread: () => thread,
    isTextBased: () => true,
    parentId,
    sendTyping: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(),
    messages: { fetch: vi.fn() },
  };
}

function makeMessage(options: {
  id?: string;
  content?: string;
  channelId?: string;
  channel?: ReturnType<typeof makeChannel> | null;
  partial?: boolean;
  mentioned?: boolean;
  referenced?: boolean;
  guild?: { name: string } | null;
} = {}) {
  const {
    id = "m1",
    content = "測試訊息",
    channelId = "allowed",
    channel = makeChannel(),
    partial = false,
    mentioned = false,
    referenced = false,
    guild = { name: "Test Guild" },
  } = options;
  const originalReply = { edit: vi.fn(), delete: vi.fn() };
  originalReply.edit.mockResolvedValue(originalReply);
  const reply = vi.fn().mockResolvedValue(originalReply);
  const fetch = vi.fn();
  const raw = {
    id,
    content,
    channel,
    channelId,
    guildId: "g1",
    guild,
    partial,
    fetch,
    createdTimestamp: Date.now(),
    author: { id: "u1", username: "Test User", bot: false },
    mentions: { users: { has: (id: string) => mentioned && id === "bot-1" } },
    reference: referenced ? { messageId: "original" } : null,
    attachments: new Map(),
    reply,
  };
  const message = raw as unknown as Message;
  return { message, reply, originalReply, fetch, raw };
}

function expectNoEffects(
  bot: ReturnType<typeof setup>,
  input: ReturnType<typeof makeMessage>,
) {
  expect(bot.generate).not.toHaveBeenCalled();
  expect(input.raw.channel?.sendTyping).not.toHaveBeenCalled();
  expect(input.raw.channel?.send).not.toHaveBeenCalled();
  expect(input.raw.channel?.messages.fetch).not.toHaveBeenCalled();
  expect(input.reply).not.toHaveBeenCalled();
}

describe("attachMessageHandler ignored channels", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("B1 drops a direct match that mentions the bot and references a message", async () => {
    const bot = setup();
    const input = makeMessage({
      channelId: "ignored", content: "<@bot-1> 測試", mentioned: true, referenced: true,
    });
    bot.client.emit("messageCreate", input.message);
    await vi.advanceTimersByTimeAsync(0);

    expectNoEffects(bot, input);
    expect(bot.fetchChannel).not.toHaveBeenCalled();
  });

  it("B2 drops a thread of an ignored parent with no lookup for a cached parent ID", async () => {
    const bot = setup();
    const input = makeMessage({ channel: makeChannel(true, "ignored") });
    bot.client.emit("messageCreate", input.message);
    await vi.advanceTimersByTimeAsync(0);

    expectNoEffects(bot, input);
    expect(bot.fetchChannel).not.toHaveBeenCalled();
  });

  it("B3 drops an ignored partial edit before fetching or debouncing", async () => {
    const bot = setup();
    const old = makeMessage({ channelId: "ignored" });
    const input = makeMessage({ channelId: "ignored", partial: true, content: "修改" });
    bot.client.emit("messageUpdate", old.message, input.message);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);

    expectNoEffects(bot, input);
    expect(vi.getTimerCount()).toBe(0);
    expect(input.fetch).not.toHaveBeenCalled();
    expect(bot.fetchChannel).not.toHaveBeenCalled();
  });

  it("B4 preserves the user's allowance for the next allowed message", async () => {
    const bot = setup({ rateLimitPerUser: 1 });
    const ignored = makeMessage({ channelId: "ignored" });
    const allowed = makeMessage({ id: "allowed-message", content: "允許訊息" });
    bot.client.emit("messageCreate", ignored.message);
    await vi.advanceTimersByTimeAsync(0);
    expectNoEffects(bot, ignored);

    bot.client.emit("messageCreate", allowed.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(allowed.reply).toHaveBeenCalledTimes(1);
    expect(allowed.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("允許訊息"),
    }));
  });

  it("B5 preserves tracked replies and synchronously schedules an allowed edit", async () => {
    const bot = setup({}, { maxTrackedMessages: 1, editDebounceMs: 500 });
    const first = makeMessage();
    const ignored = makeMessage({ id: "ignored-message", channelId: "ignored" });
    const edited = makeMessage({ content: "編輯後" });
    bot.client.emit("messageCreate", first.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.reply).toHaveBeenCalledTimes(1);

    bot.client.emit("messageCreate", ignored.message);
    bot.client.emit("messageUpdate", first.message, edited.message);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);

    expect(first.originalReply.edit).toHaveBeenCalledTimes(1);
    expect(first.originalReply.edit).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining("編輯後"),
    }));
    expect(edited.reply).not.toHaveBeenCalled();
    expect(ignored.reply).not.toHaveBeenCalled();
    expect(bot.generate).toHaveBeenCalledTimes(2);
  });

  it("B6 drops a create after refreshing an uncached thread with an ignored parent", async () => {
    const bot = setup();
    const input = makeMessage({ channelId: "thread", channel: makeChannel(true) });
    bot.fetchChannel.mockResolvedValue(makeChannel(true, "ignored"));

    bot.client.emit("messageCreate", input.message);
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.fetchChannel.mock.calls).toEqual([["thread", { force: true }]]);
    expectNoEffects(bot, input);
  });

  it("B6 drops a partial edit after refreshing a missing channel with an ignored parent", async () => {
    const bot = setup();
    const old = makeMessage({ channelId: "thread", channel: null });
    const input = makeMessage({
      channelId: "thread", channel: null, partial: true, content: "修改",
    });
    bot.fetchChannel.mockResolvedValue(makeChannel(true, "ignored"));

    bot.client.emit("messageUpdate", old.message, input.message);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(bot.fetchChannel.mock.calls).toEqual([["thread", { force: true }]]);
    expect(input.fetch).not.toHaveBeenCalled();
    expect(bot.generate).not.toHaveBeenCalled();
    expect(input.reply).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("B7 replies normally after refreshing an uncached thread with an allowed parent", async () => {
    const bot = setup();
    const input = makeMessage({ channelId: "thread", channel: makeChannel(true) });
    const refreshed = makeChannel(true, "allowed-parent");
    // ChannelManager.fetch also updates the channel cache used by Message.channel.
    bot.fetchChannel.mockImplementation(async () => {
      input.raw.channel = refreshed;
      return refreshed;
    });
    bot.client.emit("messageCreate", input.message);
    await vi.advanceTimersByTimeAsync(0);

    expect(bot.fetchChannel.mock.calls).toEqual([["thread", { force: true }]]);
    expect(bot.generate).toHaveBeenCalledTimes(1);
    expect(input.reply).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["rejected fetch", () => Promise.reject(new Error("fetch failed")), "fetch failed"],
    ["empty result", async () => null, "channel not found"],
    ["missing parent ID", async () => makeChannel(true), "thread parent ID missing"],
  ] as const)("B8 fails closed and logs the lookup failure for %s", async (_, result, error) => {
    const bot = setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const input = makeMessage({ channelId: "thread", channel: makeChannel(true) });
    bot.fetchChannel.mockImplementation(result);
    bot.client.emit("messageCreate", input.message);
    await vi.advanceTimersByTimeAsync(0);

    expectNoEffects(bot, input);
    expect(log.mock.calls).toEqual([["[bridge] could not resolve channel thread:", error]]);
  });

  it("B9 performs no extra lookups on create or edit when the list is empty", async () => {
    const bot = setup({ ignoredChannels: [] });
    const channel = makeChannel(true);
    const first = makeMessage({ channelId: "thread", channel });
    const edited = makeMessage({ channelId: "thread", channel, content: "修改" });
    bot.client.emit("messageCreate", first.message);
    await vi.advanceTimersByTimeAsync(0);
    bot.client.emit("messageUpdate", first.message, edited.message);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(bot.fetchChannel).not.toHaveBeenCalled();
    expect(bot.generate).toHaveBeenCalledTimes(2);
    expect(first.reply).toHaveBeenCalledTimes(1);
    expect(first.originalReply.edit).toHaveBeenCalledTimes(1);
  });

  it("B10 uses guildId to reject an ignored channel when the guild is unresolved", async () => {
    const bot = setup();
    const input = makeMessage({ channelId: "ignored", guild: null });
    bot.client.emit("messageCreate", input.message);
    await vi.advanceTimersByTimeAsync(0);

    expectNoEffects(bot, input);
    expect(bot.fetchChannel).not.toHaveBeenCalled();
  });
});
