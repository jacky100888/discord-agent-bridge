import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  ChannelType,
  type AnyThreadChannel,
  type Channel,
  type Message,
  type OmitPartialGroupDMChannel,
} from "discord.js";
import type { AgentBackend } from "../agent/backend.js";
import type { Config } from "../config.js";
import { evaluateAccess, isIgnoredChannel } from "./access.js";
import { RateLimiter } from "./rateLimit.js";
import { upsertSplitReply, withTyping } from "./reply.js";

export function createDiscordClient(config: Config): Client {
  const intents: GatewayIntentBits[] = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ];
  if (config.voice?.enabled === true) intents.push(GatewayIntentBits.GuildVoiceStates);
  if (config.allowDms) {
    intents.push(GatewayIntentBits.DirectMessages);
  }

  return new Client({
    intents,
    // Message partials so edits of uncached messages still reach us.
    partials: [Partials.Channel, Partials.Message],
  });
}

function stripBotMention(content: string, botId: string): string {
  return content
    .replace(new RegExp(`<@!?${botId}>`, "g"), "")
    .replace(/\s+/g, " ")
    .trim();
}

function attachmentLines(message: Message, label: string): string[] {
  const urls = [...message.attachments.values()]
    .map((a) => a.url)
    .filter(Boolean);
  if (urls.length === 0) return [];
  return [`${label}:`, ...urls.map((u) => `- ${u}`)];
}

/**
 * Expand Discord reply context + attachment URLs into the text sent to OpenMausBot.
 * Fixes "回答 @Lulu" replies that otherwise only carry the short reply body.
 */
export async function buildPromptContent(
  message: Message,
  botId: string,
  userText: string,
): Promise<string> {
  const parts: string[] = [];

  if (message.reference?.messageId) {
    try {
      const ref =
        message.reference.messageId && message.channel.isTextBased()
          ? await message.channel.messages.fetch(message.reference.messageId)
          : null;
      if (ref) {
        const refAuthor = ref.member?.displayName ?? ref.author.username;
        const refBody = stripBotMention(ref.content ?? "", botId);
        parts.push("## 回覆的原訊息");
        parts.push(`作者: ${refAuthor}`);
        if (refBody) parts.push(refBody);
        parts.push(...attachmentLines(ref, "原訊息附件"));
        parts.push("");
      }
    } catch (err) {
      console.error(
        "[bridge] could not fetch referenced message:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  if (userText) {
    parts.push("## 目前這則訊息");
    parts.push(userText);
  }
  parts.push(...attachmentLines(message, "目前訊息附件"));

  return parts.join("\n").trim();
}

/** Memory key: threads use their own id so history does not bleed into the parent. */
export function conversationKey(message: Message): string {
  const channel = message.channel;
  if ("isThread" in channel && typeof channel.isThread === "function" && channel.isThread()) {
    return `thread:${message.channelId}`;
  }
  return `channel:${message.channelId}`;
}


function isThreadChannel(channel: Channel | null): channel is AnyThreadChannel {
  return channel?.isThread?.() ?? false;
}

export function channelContext(message: Message): {
  channelName?: string;
  threadName?: string;
  channelTopic?: string | null;
  guildName?: string;
  parentChannelId?: string | null;
} {
  const guildName = message.guild?.name ?? undefined;
  const channel = message.channel;

  if (isThreadChannel(channel)) {
    const parent = channel.parent;
    const parentName =
      parent && "name" in parent && typeof parent.name === "string" ? parent.name : undefined;
    const topic =
      parent && "topic" in parent && typeof parent.topic === "string" ? parent.topic : null;
    return {
      channelName: parentName ?? ("name" in channel ? channel.name : undefined),
      threadName: "name" in channel ? channel.name : undefined,
      channelTopic: topic,
      guildName,
      parentChannelId: channel.parentId ?? null,
    };
  }

  if ("name" in channel && typeof channel.name === "string") {
    const topic =
      "topic" in channel && typeof channel.topic === "string" ? channel.topic : null;
    return { channelName: channel.name, channelTopic: topic, guildName };
  }
  return { guildName };
}

type ChannelMessage = Pick<Message, "channelId" | "guildId">;

function needsParentLookup(message: ChannelMessage, config: Config, channel: Channel | null): boolean {
  return config.ignoredChannels.length > 0 && message.guildId !== null &&
    !config.ignoredChannels.includes(message.channelId) &&
    (!channel || (isThreadChannel(channel) && !channel.parentId));
}

async function lookupChannel(client: Client, channelId: string): Promise<Channel | null> {
  try {
    const channel = await client.channels.fetch(channelId, { force: true });
    if (!channel) throw new Error("channel not found");
    if (isThreadChannel(channel) && !channel.parentId) throw new Error("thread parent ID missing");
    return channel;
  } catch (err) {
    console.error(
      `[bridge] could not resolve channel ${channelId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export function messageMentionsBot(
  mentions: {
    users?: { has: (id: string) => boolean };
    roles?: { has: (id: string) => boolean };
    repliedUser?: { id: string } | null;
  } | null | undefined,
  botId: string | undefined,
  mentionRoleIds: readonly string[],
  options: { explicitOnly?: boolean; content?: string | null } = {},
): boolean {
  if (options.explicitOnly) {
    // An @mention actually written in the message text counts, and so does a
    // direct reply to one of the bot's own messages (no @ needed). Replying to
    // other users' messages without an @ does not wake it.
    const content = options.content ?? "";
    if (botId && (content.includes(`<@${botId}>`) || content.includes(`<@!${botId}>`))) return true;
    if (botId && mentions?.repliedUser?.id === botId) return true;
    return mentionRoleIds.some((id) => content.includes(`<@&${id}>`));
  }
  if (botId && mentions?.users?.has(botId)) return true;
  // A direct reply to one of the bot's messages counts as addressing the bot,
  // even when the reply has "mention" (ping) turned off.
  if (botId && mentions?.repliedUser?.id === botId) return true;
  if (!mentions?.roles || mentionRoleIds.length === 0) return false;
  return mentionRoleIds.some((id) => mentions.roles?.has(id));
}

function isIgnored(message: ChannelMessage, config: Config, channel: Channel | null): boolean {
  if (config.ignoredChannels.length === 0) return false;
  return isIgnoredChannel({
    isDm: message.guildId === null,
    channelId: message.channelId,
    parentChannelId: isThreadChannel(channel) ? channel.parentId : undefined,
  }, config);
}

export interface MessageHandlerOptions {
  /** Debounce window for rapid message edits (ms). Default: 2500. */
  editDebounceMs?: number;
  /** Ignore edits to messages older than this unless newly mentioning the bot (ms). Default: 5 minutes. */
  editMaxAgeMs?: number;
  /** Maximum tracked message states kept in memory. Default: 500. */
  maxTrackedMessages?: number;
}

interface MessageRunState {
  version: number;
  lastContent?: string;
  debounceTimer?: ReturnType<typeof setTimeout>;
  replyMessages: Message[];
}

export function attachMessageHandler(
  client: Client,
  config: Config,
  backend: AgentBackend,
  options: MessageHandlerOptions = {},
): void {
  const limiter = new RateLimiter(
    config.rateLimitPerUser,
    config.rateLimitWindowMs,
    config.rateLimitMaxKeys,
  );
  const editDebounceMs = options.editDebounceMs ?? 2_500;
  const editMaxAgeMs = options.editMaxAgeMs ?? 5 * 60_000;
  const maxTrackedMessages = options.maxTrackedMessages ?? 500;
  const messageStates = new Map<string, MessageRunState>();

  function getOrCreateState(messageId: string): MessageRunState {
    const existing = messageStates.get(messageId);
    if (existing) {
      // Refresh insertion order for FIFO/LRU eviction.
      messageStates.delete(messageId);
      messageStates.set(messageId, existing);
      return existing;
    }
    if (messageStates.size >= maxTrackedMessages) {
      for (const [oldestId, oldestState] of messageStates) {
        if (!oldestState.debounceTimer) {
          messageStates.delete(oldestId);
          break;
        }
      }
      if (messageStates.size >= maxTrackedMessages) {
        const oldestKey = messageStates.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = messageStates.get(oldestKey);
          if (oldest?.debounceTimer) clearTimeout(oldest.debounceTimer);
          messageStates.delete(oldestKey);
        }
      }
    }
    const created: MessageRunState = { version: 0, replyMessages: [] };
    messageStates.set(messageId, created);
    return created;
  }

  client.on("messageCreate", async (message: OmitPartialGroupDMChannel<Message>) => {
    try {
      let channel: Channel | null = message.channel;
      if (needsParentLookup(message, config, channel)) {
        channel = await lookupChannel(client, message.channelId);
        if (!channel) return;
      }
      if (isIgnored(message, config, channel)) return;

      const state = getOrCreateState(message.id);
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = undefined;
      }
      state.version += 1;
      state.lastContent = message.content;
      const runVersion = state.version;
      await handleMessage(client, config, backend, limiter, message, state, runVersion);
    } catch (err) {
      console.error("[bridge] unhandled message error", err);
    }
  });

  // Discord edits do not fire messageCreate — debounce rapid edits, discard stale
  // in-flight runs, and update the bot's existing reply in place to avoid duplicates.
  client.on("messageUpdate", async (oldMessage, newMessage) => {
    try {
      let channel: Channel | null = newMessage.channel;
      if (needsParentLookup(newMessage, config, channel)) {
        channel = await lookupChannel(client, newMessage.channelId);
        if (!channel) return;
      }
      if (isIgnored(newMessage, config, channel)) return;

      if (newMessage.partial) {
        newMessage = await newMessage.fetch();
      }
      if (oldMessage.content === newMessage.content) return;

      const existingState = messageStates.get(newMessage.id);
      if (existingState && existingState.lastContent === newMessage.content) return;

      const botId = client.user?.id;
      const oldMentioned = messageMentionsBot(oldMessage.mentions, botId, config.mentionRoleIds, { explicitOnly: config.explicitMentionOnly, content: oldMessage.content });
      const newMentioned = messageMentionsBot(newMessage.mentions, botId, config.mentionRoleIds, { explicitOnly: config.explicitMentionOnly, content: newMessage.content });
      const newlyMentioned = !oldMentioned && newMentioned;

      if (
        typeof newMessage.createdTimestamp === "number" &&
        Date.now() - newMessage.createdTimestamp > editMaxAgeMs &&
        !newlyMentioned
      ) {
        return;
      }

      const state = getOrCreateState(newMessage.id);
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = undefined;
      }
      state.version += 1;
      state.lastContent = newMessage.content;
      const runVersion = state.version;
      const resolvedMessage = newMessage as OmitPartialGroupDMChannel<Message>;

      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = undefined;
        if (state.version !== runVersion) return;
        void handleMessage(
          client,
          config,
          backend,
          limiter,
          resolvedMessage,
          state,
          runVersion,
        ).catch((err) => {
          console.error("[bridge] unhandled messageUpdate error", err);
        });
      }, editDebounceMs);
    } catch (err) {
      console.error("[bridge] unhandled messageUpdate error", err);
    }
  });
}

async function handleMessage(
  client: Client,
  config: Config,
  backend: AgentBackend,
  limiter: RateLimiter,
  message: Message,
  state: MessageRunState,
  runVersion: number,
): Promise<void> {
  if (!client.user) return;
  if (state.version !== runVersion) return;

  const isDm =
    message.channel.type === ChannelType.DM ||
    message.guild === null;

  const botMentioned = messageMentionsBot(message.mentions, client.user.id, config.mentionRoleIds, { explicitOnly: config.explicitMentionOnly, content: message.content });
  const authorRoleIds = message.member?.roles.cache.map((r) => r.id) ?? [];

  const ctx = channelContext(message);

  const access = evaluateAccess(
    {
      authorId: message.author.id,
      authorRoleIds,
      channelId: message.channelId,
      parentChannelId: ctx.parentChannelId,
      guildId: message.guildId,
      isDm,
      botMentioned,
      isBot: message.author.bot,
      isSelf: message.author.id === client.user.id,
    },
    {
      allowAllUsers: config.allowAllUsers,
      allowedUsers: config.allowedUsers,
      allowedRoles: config.allowedRoles,
      allowedGuilds: config.allowedGuilds,
      allowDms: config.allowDms,
      dmOnly: config.dmOnly,
      freeResponseChannels: config.freeResponseChannels,
      ignoredChannels: config.ignoredChannels,
      requireMention: config.requireMention,
    },
  );

  if (!access.allowed) return;

  if (!limiter.tryConsume(message.author.id)) {
    state.replyMessages = await upsertSplitReply(
      message,
      "You're sending messages too quickly — try again in a minute.",
      state.replyMessages,
      config.discordReplyMaxChunks,
    );
    return;
  }

  const userText = stripBotMention(message.content, client.user.id);
  const content = await buildPromptContent(message, client.user.id, userText);
  if (state.version !== runVersion) return;
  if (!content) {
    state.replyMessages = await upsertSplitReply(
      message,
      isDm
        ? "Send me a message with what you need help with."
        : "Mention me with a question (or reply to a message and @ me).",
      state.replyMessages,
      config.discordReplyMaxChunks,
    );
    return;
  }

  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  if (config.progressAckSeconds > 0) {
    ackTimer = setTimeout(() => {
      if (state.version !== runVersion || state.replyMessages.length > 0) return;
      void upsertSplitReply(message, config.progressAckText, state.replyMessages, config.discordReplyMaxChunks)
        .then((r) => { if (state.version === runVersion) state.replyMessages = r; })
        .catch(() => undefined);
    }, config.progressAckSeconds * 1000);
  }
  try {
    const result = await withTyping(message, () =>
      backend.generate({
        conversationKey: conversationKey(message),
        authorDisplayName: message.member?.displayName ?? message.author.username,
        content,
        channelName: ctx.channelName,
        threadName: ctx.threadName,
        channelTopic: ctx.channelTopic,
        guildName: ctx.guildName,
        deliverReply: async (text) => {
          if (ackTimer) clearTimeout(ackTimer);
          if (state.version !== runVersion) return;
          state.replyMessages = await upsertSplitReply(
            message,
            text,
            state.replyMessages,
            config.discordReplyMaxChunks,
          );
        },
      }),
    );
    if (ackTimer) clearTimeout(ackTimer);
    if (state.version !== runVersion) return;
    if (!result.delivered) {
      state.replyMessages = await upsertSplitReply(
        message,
        result.text,
        state.replyMessages,
        config.discordReplyMaxChunks,
      );
    }
  } catch (err) {
    if (ackTimer) clearTimeout(ackTimer);
    if (state.version !== runVersion) return;
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[bridge] agent error:", detail);
    state.replyMessages = await upsertSplitReply(
      message,
      config.errorText,
      state.replyMessages,
      config.discordReplyMaxChunks,
    );
  }
}

export async function startBot(config: Config, backend: AgentBackend): Promise<Client> {
  const client = createDiscordClient(config);
  attachMessageHandler(client, config, backend);
  if (config.voice?.enabled === true) {
    try {
      const { attachVoice } = await import("../voice/index.js");
      const { voice, allowedGuilds, allowAllUsers, allowedUsers, allowedRoles } = config;
      attachVoice(client, { voice, allowedGuilds, allowAllUsers, allowedUsers, allowedRoles }, backend);
    } catch {
      console.warn("[voice] disabled: module or backend unavailable");
    }
  }

  client.once(Events.ClientReady, () => {
    console.log(`[bridge] logged in as ${client.user?.tag} (backend=${backend.name})`);
    if (config.homeChannel) {
      console.log(`[bridge] home channel configured: ${config.homeChannel}`);
    }
    if (config.ignoredChannels.length > 0) {
      console.log(`[bridge] ignored channels: ${config.ignoredChannels.join(",")}`);
    }
    if (config.allowDms) {
      console.log(`[bridge] DMs enabled${config.dmOnly ? " (DM-only mode)" : ""}`);
    }
  });

  await client.login(config.discordToken);
  return client;
}
