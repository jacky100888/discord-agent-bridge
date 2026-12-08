import type { Message, TextChannel } from "discord.js";
import { toDiscordDisplay } from "./discordMarkdown.js";
import { splitMessage } from "../util/splitMessage.js";
import { extractAttachments, type ReplyFile } from "./attachments.js";

function prepare(text: string, maxChunks?: number): { chunks: string[]; files: ReplyFile[] } {
  const { text: body, files } = extractAttachments(text);
  let chunks = splitMessage(toDiscordDisplay(body), undefined, maxChunks);
  if (chunks.length === 0 && files.length > 0) chunks = ["📎"];
  return { chunks, files };
}

export async function sendSplitReply(
  message: Message,
  text: string,
  maxChunks?: number,
): Promise<Message[]> {
  const { chunks, files } = prepare(text, maxChunks);
  if (chunks.length === 0) return [];

  const channel = message.channel as TextChannel;
  const sent: Message[] = [];
  let first = true;
  for (const [i, chunk] of chunks.entries()) {
    const extra = i === chunks.length - 1 && files.length > 0 ? { files } : {};
    if (first) {
      const reply = await message.reply({
        content: chunk,
        ...extra,
        allowedMentions: { parse: [], repliedUser: false },
      });
      sent.push(reply);
      first = false;
    } else {
      const followUp = await channel.send({
        content: chunk,
        ...extra,
        allowedMentions: { parse: [] },
      });
      sent.push(followUp);
    }
  }
  return sent;
}

export async function upsertSplitReply(
  message: Message,
  text: string,
  existingReplies: Message[],
  maxChunks?: number,
): Promise<Message[]> {
  const { chunks, files } = prepare(text, maxChunks);
  if (chunks.length === 0) return existingReplies;
  if (existingReplies.length === 0) {
    return sendSplitReply(message, text, maxChunks);
  }

  const channel = message.channel as TextChannel;
  const updated: Message[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const isLast = i === chunks.length - 1;
    if (i < existingReplies.length) {
      try {
        // Replace attachments on every edit so a re-run never leaves stale or doubled files.
        const edited = await existingReplies[i].edit({
          content: chunk,
          attachments: [],
          ...(isLast && files.length > 0 ? { files } : {}),
          allowedMentions: { parse: [], repliedUser: false },
        });
        updated.push(edited);
        continue;
      } catch {
        // Existing bot reply was deleted or can no longer be edited; send a fresh reply.
        if (i === 0) {
          return sendSplitReply(message, text, maxChunks);
        }
      }
    }
    const extra = await channel.send({
      content: chunk,
      ...(isLast && files.length > 0 ? { files } : {}),
      allowedMentions: { parse: [] },
    });
    updated.push(extra);
  }

  for (let i = chunks.length; i < existingReplies.length; i++) {
    await existingReplies[i].delete().catch(() => undefined);
  }

  return updated;
}

export async function withTyping<T>(
  message: Message,
  work: () => Promise<T>,
): Promise<T> {
  const channel = message.channel as TextChannel;
  await channel.sendTyping().catch(() => undefined);
  const interval = setInterval(() => {
    void channel.sendTyping().catch(() => undefined);
  }, 8_000);
  try {
    return await work();
  } finally {
    clearInterval(interval);
  }
}
