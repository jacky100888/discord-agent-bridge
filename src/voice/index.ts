import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Events,
  type Client,
  type Interaction,
  type VoiceState,
  type VoiceChannel,
} from "discord.js";
import { generateDependencyReport } from "@discordjs/voice";
import type { AgentBackend } from "../agent/backend.js";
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
const LEAVE_BUTTON = "voice-dismiss";
const NOTES_BUTTON = "voice-notes";
function controlRow() {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(NOTES_BUTTON).setLabel("會議記錄").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(LEAVE_BUTTON).setLabel("請 Lulu 離開").setStyle(ButtonStyle.Secondary),
  );
}
async function stripButtons(room: VoiceChannel) {
  const recent = await room.messages.fetch({ limit: 20 });
  const mine = recent.filter((message) => message.author.id === room.client.user?.id && message.components.length > 0);
  await Promise.all([...mine.values()].map((message) => message.edit({ components: [] }).catch(() => {})));
}
async function postLeaveButton(room: VoiceChannel) {
  await stripButtons(room);
  await room.send({
    content: "我進來了。會議記錄會寫在這個頻道，不在語音裡唸。要我離開就按另一顆，或說「Lulu，離開」。",
    components: [controlRow()],
  });
}
export function attachVoice(
  client: Client,
  config: Policy & Pick<Config, "voice" | "allowedGuilds">,
  discord?: AgentBackend,
) {
  const c = config.voice;
  if (!c.enabled) return;
  console.info("[voice] " + generateDependencyReport().replace(/\s+/g, " "));
  const init = async () => {
    const ids = new Set(c.channelIds);
    for (const guild of client.guilds.cache.values()) {
      const id = guild.members.me?.voice.channelId;
      if (id && !ids.has(id)) leaveSelf(guild);
    }
    let started = 0;
    for (const channelId of c.channelIds) {
      const room = await client.channels.fetch(channelId, { force: true });
      if (!validRoom(room, config.allowedGuilds, channelId)) {
        console.warn("[voice] skip channel");
        continue;
      }
      const voice = { ...c, channelId };
      const gateway = new DiscordGateway(room, config, voice, () => loop.wake(), () => loop.dismiss(), discord);
      const loop = new Reconciler(gateway, c.emptyLeaveMs, channelId, undefined, () => {
        void postLeaveButton(room).catch(() => console.warn("[voice] button_failed"));
      });
    const state = (_: VoiceState, next: VoiceState) => {
      if (next.guild.id !== room.guildId) return;
      if (next.id === client.user?.id) loop.selfChanged(next.channelId);
      else loop.wake();
    };
    const timer = setInterval(loop.wake, 30000);
    timer.unref();
    const click = (interaction: Interaction) => {
      if (!interaction.isButton() || interaction.channelId !== channelId) return;
      if (interaction.customId === NOTES_BUTTON) {
        void interaction
          .deferReply({ ephemeral: true })
          .then(() => gateway.writeNotes())
          .then((result) =>
            interaction.editReply(
              result === "ok"
                ? "會議記錄已寫在這個頻道。"
                : result === "empty"
                  ? "目前還沒有可記的內容。"
                  : "會議記錄沒寫成。",
            ),
          )
          .catch(() => {});
        return;
      }
      if (interaction.customId !== LEAVE_BUTTON) return;
      loop.dismiss();
      void interaction
        .update({ content: "好，我先離開。人還在的時候我不會再進來。", components: [] })
        .catch(() => {});
    };
    const deleted = (channel: { id: string }) => {
      if (channel.id !== channelId) return;
      clearInterval(timer);
      client
        .off(Events.ShardResume, loop.wake)
        .off(Events.ShardReady, loop.wake)
        .off(Events.ClientReady, loop.wake);
      client.off(Events.VoiceStateUpdate, state).off(Events.ChannelDelete, deleted).off(Events.InteractionCreate, click);
      loop.close();
    };
    client
      .on(Events.ShardResume, loop.wake)
      .on(Events.ShardReady, loop.wake)
      .on(Events.ClientReady, loop.wake);
    client.on(Events.VoiceStateUpdate, state).on(Events.ChannelDelete, deleted).on(Events.InteractionCreate, click);
    void stripButtons(room).catch(() => {});
      started++;
      console.info("[voice] enabled");
      loop.wake();
    }
    if (!started) console.warn("[voice] disabled: channel or guild");
  };
  client.once(Events.ClientReady, () => {
    void init().catch(() => console.warn("[voice] disabled: initialization failed"));
  });
}
