import { ChannelType, Events, type Client, type VoiceState, type VoiceChannel } from "discord.js";
import { generateDependencyReport } from "@discordjs/voice";
import type { Config } from "../config.js";
import type { Policy } from "./access.js";
import { DiscordGateway, leaveSelf } from "./gateway.js";
import { Reconciler } from "./reconciler.js";

export function validRoom(room: unknown, guilds: string[], channelId: string): room is VoiceChannel {
  const r = room as VoiceChannel | null;
  return (
    r?.type === ChannelType.GuildVoice && r.id === channelId && (!guilds.length || guilds.includes(r.guildId))
  );
}
export function attachVoice(client: Client, config: Policy & Pick<Config, "voice" | "allowedGuilds">) {
  const c = config.voice;
  if (!c.enabled) return;
  console.info("[voice] " + generateDependencyReport().replace(/\s+/g, " "));
  const init = async () => {
    for (const guild of client.guilds.cache.values()) {
      const id = guild.members.me?.voice.channelId;
      if (id && id !== c.channelId) leaveSelf(guild);
    }
    const room = await client.channels.fetch(c.channelId, { force: true });
    if (!validRoom(room, config.allowedGuilds, c.channelId)) {
      console.warn("[voice] disabled: channel or guild");
      return;
    }
    const gateway = new DiscordGateway(room, config, c, () => loop.wake(), () => loop.dismiss());
    const loop = new Reconciler(gateway, c.emptyLeaveMs, c.channelId);
    const state = (_: VoiceState, next: VoiceState) => {
      if (next.guild.id !== room.guildId) return;
      if (next.id === client.user?.id) loop.selfChanged(next.channelId);
      else loop.wake();
    };
    const timer = setInterval(loop.wake, 30000);
    timer.unref();
    const deleted = (channel: { id: string }) => {
      if (channel.id !== c.channelId) return;
      clearInterval(timer);
      client
        .off(Events.ShardResume, loop.wake)
        .off(Events.ShardReady, loop.wake)
        .off(Events.ClientReady, loop.wake);
      client.off(Events.VoiceStateUpdate, state).off(Events.ChannelDelete, deleted);
      loop.close();
    };
    client
      .on(Events.ShardResume, loop.wake)
      .on(Events.ShardReady, loop.wake)
      .on(Events.ClientReady, loop.wake);
    client.on(Events.VoiceStateUpdate, state).on(Events.ChannelDelete, deleted);
    console.info("[voice] enabled");
    loop.wake();
  };
  client.once(Events.ClientReady, () => {
    void init().catch(() => console.warn("[voice] disabled: initialization failed"));
  });
}
