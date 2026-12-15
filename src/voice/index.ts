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
    content: "我進來了。會議記錄只寫檔、不在語音裡唸。要我離開就按另一顆，或說「Lulu，離開」。",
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
    for (const guild of client.guilds.cache.values()) {
      const id = guild.members.me?.voice.channelId;
      if (id && id !== c.channelId) leaveSelf(guild);
    }
    const room = await client.channels.fetch(c.channelId, { force: true });
    if (!validRoom(room, config.allowedGuilds, c.channelId)) {
      console.warn("[voice] disabled: channel or guild");
      return;
    }
    const gateway = new DiscordGateway(room, config, c, () => loop.wake(), () => loop.dismiss(), discord);
    const loop = new Reconciler(gateway, c.emptyLeaveMs, c.channelId, undefined, () => {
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
      if (!interaction.isButton() || interaction.channelId !== c.channelId) return;
      if (interaction.customId === NOTES_BUTTON) {
        void interaction
          .deferReply({ ephemeral: true })
          .then(() => gateway.writeNotes())
          .then((result) =>
            interaction.editReply(
              result === "ok"
                ? "會議記錄已寫下，沒有在語音裡唸。"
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
      if (channel.id !== c.channelId) return;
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
    console.info("[voice] enabled");
    loop.wake();
  };
  client.once(Events.ClientReady, () => {
    void init().catch(() => console.warn("[voice] disabled: initialization failed"));
  });
}
