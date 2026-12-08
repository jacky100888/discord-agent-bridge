import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ChannelType, type Client, type Message } from "discord.js";
import type { AgentBackend, AgentRequest, AgentResponse } from "../agent/backend.js";
import type { Config } from "../config.js";
import { attachMessageHandler } from "./bot.js";

function makeConfig(): Config {
  return {
    discordToken: "tok",
    allowedRoles: [],
    allowAllUsers: true,
    allowedUsers: [],
    allowedGuilds: [],
    allowDms: true,
    dmOnly: false,
    freeResponseChannels: ["c1"],
    ignoredChannels: [],
    mentionRoleIds: [],
    requireMention: true,
    homeChannel: null,
    agentBackend: "openmausbot",
    apiBaseUrl: null,
    apiKey: null,
    model: null,
    systemPrompt: "",
    systemPromptFile: "SOUL.md",
    temperature: 0.7,
    maxTokens: 1024,
    memoryMaxMessages: 20,
    memoryMaxKeys: 1000,
    rateLimitPerUser: 10,
    rateLimitWindowMs: 60_000,
    rateLimitMaxKeys: 1000,
    discordReplyMaxChunks: 8,
    callbackMaxTextChars: 15_000,
    webSearchMaxCallsPerRound: 2,
    webSearchMaxCallsPerRequest: 4,
    braveApiKey: null,
    tavilyApiKey: null,
    grokBotGatewayUrl: null,
    grokBotToken: null,
    grokBotAgentId: null,
    grokBotTimeoutMs: 120_000,
    bridgeHttpHost: "0.0.0.0",
    bridgeHttpPort: 8788,
    bridgePublicUrl: null,
    bridgeReplyToken: null,
    openMausBotMessagesUrl: "http://127.0.0.1:8799/hooks/api/bots/x/messages",
    openMausBotApiKey: "k",
    openMausBotWaitSeconds: 60,
    openMausBotTimeoutMs: 120_000,
  };
}

function makeClient(): EventEmitter & { user: { id: string } } {
  const emitter = new EventEmitter() as EventEmitter & { user: { id: string } };
  emitter.user = { id: "bot-1" };
  return emitter;
}

interface FakeReplyRecord {
  content: string;
  edit: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
}

function makeMessage(opts: {
  id: string;
  content: string;
  createdTimestamp?: number;
  mentioned?: boolean;
  replies: FakeReplyRecord[];
}): Message {
  const sendTyping = vi.fn().mockResolvedValue(undefined);
  const channelSend = vi.fn().mockImplementation(async ({ content }: { content: string }) => {
    const rec: FakeReplyRecord = {
      content,
      edit: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    rec.edit.mockImplementation(async ({ content: next }: { content: string }) => {
      rec.content = next;
      return rec;
    });
    opts.replies.push(rec);
    return rec;
  });

  const reply = vi.fn().mockImplementation(async ({ content }: { content: string }) => {
    const rec: FakeReplyRecord = {
      content,
      edit: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    rec.edit.mockImplementation(async ({ content: next }: { content: string }) => {
      rec.content = next;
      return rec;
    });
    opts.replies.push(rec);
    return rec;
  });

  return {
    id: opts.id,
    content: opts.content,
    partial: false,
    createdTimestamp: opts.createdTimestamp ?? Date.now(),
    channelId: "c1",
    guildId: "g1",
    guild: { name: "Test Guild" },
    author: { id: "u1", username: "Xiang", bot: false },
    member: { displayName: "Xiang", roles: { cache: { map: () => [] } } },
    mentions: {
      users: {
        has: (id: string) => Boolean(opts.mentioned && id === "bot-1"),
      },
    },
    attachments: new Map(),
    channel: {
      type: ChannelType.GuildText,
      name: "每週家務安排",
      isTextBased: () => true,
      isThread: () => false,
      sendTyping,
      send: channelSend,
    },
    reply,
  } as unknown as Message;
}

describe("attachMessageHandler edit deduplication", () => {
  it("coalesces rapid edits and discards stale in-flight messageCreate reply", async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      const replies: FakeReplyRecord[] = [];
      let resolveFirst!: (res: AgentResponse) => void;
      const calls: string[] = [];

      const backend: AgentBackend = {
        name: "mock",
        generate: vi.fn(async (req: AgentRequest) => {
          calls.push(req.content);
          if (calls.length === 1) {
            return await new Promise<AgentResponse>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return { text: `final reply for: ${req.content}` };
        }),
      };

      attachMessageHandler(client as unknown as Client, makeConfig(), backend, {
        editDebounceMs: 1_000,
      });

      const m1 = makeMessage({ id: "m1", content: "更新行事曆", replies });
      const m2 = makeMessage({ id: "m1", content: "更新本週行程表", replies });
      const m3 = makeMessage({ id: "m1", content: "更新本週行程表安排報告", replies });

      // Initial messageCreate starts running immediately.
      client.emit("messageCreate", m1);
      await vi.advanceTimersByTimeAsync(10);
      expect(calls).toHaveLength(1);

      // Two rapid edits arrive while first run is still in-flight.
      client.emit("messageUpdate", m1, m2);
      vi.advanceTimersByTime(500);
      client.emit("messageUpdate", m2, m3);

      // First run completes after being superseded — must NOT reply!
      resolveFirst({ text: "stale reply 1" });
      await vi.advanceTimersByTimeAsync(100);
      expect(replies).toHaveLength(0);

      // Advance past debounce window — only m3 runs and produces ONE reply.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain("更新本週行程表安排報告");
      expect(replies).toHaveLength(1);
      expect(replies[0].content).toContain("更新本週行程表安排報告");
    } finally {
      vi.useRealTimers();
    }
  });

  it("edits the existing bot reply in place when a message is edited after reply", async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      const replies: FakeReplyRecord[] = [];

      const backend: AgentBackend = {
        name: "mock",
        generate: vi.fn(async (req: AgentRequest) => ({
          text: `ans:${req.content.split("\n").pop()}`,
        })),
      };

      attachMessageHandler(client as unknown as Client, makeConfig(), backend, {
        editDebounceMs: 500,
      });

      const m1 = makeMessage({ id: "m2", content: "第一次內容", replies });
      const m2 = makeMessage({ id: "m2", content: "修改後的內容", replies });

      client.emit("messageCreate", m1);
      await vi.advanceTimersByTimeAsync(10);
      expect(replies).toHaveLength(1);
      expect(replies[0].content).toBe("ans:第一次內容");

      client.emit("messageUpdate", m1, m2);
      await vi.advanceTimersByTimeAsync(600);

      // Still only 1 reply message in Discord, updated in place!
      expect(replies).toHaveLength(1);
      expect(replies[0].edit).toHaveBeenCalledTimes(1);
      expect(replies[0].content).toBe("ans:修改後的內容");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores edits to messages older than editMaxAgeMs unless newly mentioning the bot", async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      const replies: FakeReplyRecord[] = [];
      const backend: AgentBackend = {
        name: "mock",
        generate: vi.fn(async () => ({ text: "reply" })),
      };

      attachMessageHandler(client as unknown as Client, makeConfig(), backend, {
        editDebounceMs: 500,
        editMaxAgeMs: 60_000,
      });

      const oldTs = Date.now() - 120_000;
      const oldMsg = makeMessage({ id: "m3", content: "舊訊息", createdTimestamp: oldTs, replies });
      const editedOldMsg = makeMessage({
        id: "m3",
        content: "舊訊息改字",
        createdTimestamp: oldTs,
        replies,
      });

      client.emit("messageUpdate", oldMsg, editedOldMsg);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(backend.generate).not.toHaveBeenCalled();
      expect(replies).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
