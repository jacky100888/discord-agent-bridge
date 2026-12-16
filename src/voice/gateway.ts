import { Readable } from "node:stream";
import { PermissionFlagsBits, type VoiceChannel, type VoiceState, type Guild } from "discord.js";
import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  getGroups,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type VoiceConnection,
} from "@discordjs/voice";
import OpusScript from "opusscript";
import { eligible, type Policy, type Speaker } from "./access.js";
import { Meeting } from "./meeting.js";
import { Capture } from "./capture.js";
import { type Enabled } from "./config.js";
import { countEligible } from "./presence.js";
import { PhraseCache } from "./phrases.js";
import type { VoiceGateway } from "./reconciler.js";
import { OpenAIStt } from "./stt.js";
import { frames, OpenAITts } from "./tts.js";
import type { AgentBackend } from "../agent/backend.js";
import { TurnController, type Player, OpenAIVoiceResponder } from "./turn.js";

const seat = { id: "" };

export function leaveSelf(guild: Guild) {
  // Gateway opcode 4 updates only our own voice state, including stale startup sessions.
  guild.shard.send({
    op: 4,
    d: { guild_id: guild.id, channel_id: null, self_mute: false, self_deaf: false },
  });
}
function speaker(room: string, state?: VoiceState): Speaker | undefined {
  const m = state?.member;
  if (!m || state?.channelId !== room) return;
  return { id: m.id, name: m.displayName, bot: m.user.bot, roles: [...m.roles.cache.keys()] };
}
class Playback implements Player {
  readonly audio = createAudioPlayer();
  private finish?: () => void;
  constructor() {
    this.audio.on("error", () => this.stop());
    this.audio.on(AudioPlayerStatus.Idle, () => this.finish?.());
  }
  stop() {
    this.audio.stop(true);
    this.finish?.();
  }
  play(data: Buffer, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const stream = Readable.from(frames(data), { objectMode: false, highWaterMark: 3840 });
      const cancel = () => this.stop();
      this.finish = () => {
        this.finish = undefined;
        signal.removeEventListener("abort", cancel);
        stream.destroy();
        resolve();
      };
      const failed = () => {
        if (this.finish === done) this.stop();
      };
      const done = this.finish;
      stream.on("error", failed);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const resource = createAudioResource(stream, { inputType: StreamType.Raw });
        resource.playStream.on("error", failed);
        this.audio.play(resource);
      } catch (e) {
        reject(e);
        this.stop();
      }
    });
  }
}
export class DiscordGateway implements VoiceGateway {
  private connection?: VoiceConnection;
  private failed = false;
  private turn?: TurnController;
  private meeting?: Meeting;
  private cleanup?: () => void;
  private captures?: Capture;
  private cache = new PhraseCache();
  private lastReady = 0;
  constructor(
    private room: VoiceChannel,
    private policy: Policy,
    private c: Enabled,
    private wake: () => void,
    private dismiss?: () => void,
    private discord?: AgentBackend,
  ) {}
  private get self() {
    return this.room.guild.members.me?.voice.channelId ?? null;
  }
  private permitted = (id: string) => {
    const s = speaker(this.c.channelId, this.room.guild.voiceStates.cache.get(id));
    if (eligible(this.policy, s)) return s;
  };
  private present() {
    return [...this.room.guild.voiceStates.cache.values()].map((state) => ({
      channelId: state.channelId,
      speaker: speaker(this.c.channelId, state),
    }));
  }
  snapshot(): ReturnType<VoiceGateway["snapshot"]> {
    const allowed = new Set(this.c.channelIds);
    for (const group of getGroups().values())
      for (const other of group.values()) {
        if (other === this.connection) continue;
        const channelId = other.joinConfig.channelId;
        if (channelId && allowed.has(channelId)) continue;
        other.destroy();
      }
    this.captures?.check();
    const me = this.room.guild.members.me;
    const perms = me && this.room.permissionsFor(me);
    const blocked = !perms?.has([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.Connect,
      PermissionFlagsBits.Speak,
    ])
      ? "permissions"
      : this.room.full && this.self !== this.c.channelId
        ? "full"
        : undefined;
    const status = this.connection?.state.status;
    return {
      humans: countEligible(this.policy, this.present(), this.c.channelId),
      self: this.self,
      blocked,
      status: !this.connection
        ? "none"
        : this.failed || status === VoiceConnectionStatus.Destroyed
          ? "failed"
          : status === VoiceConnectionStatus.Ready
            ? "ready"
            : status === VoiceConnectionStatus.Disconnected
              ? "down"
              : "joining",
    };
  }
  join() {
    if (seat.id && seat.id !== this.room.id) return false;
    seat.id = this.room.id;
    this.failed = false;
    const conn = (this.connection = joinVoiceChannel({
      channelId: this.c.channelId,
      guildId: this.room.guildId,
      adapterCreator: this.room.guild.voiceAdapterCreator,
      selfMute: false,
      selfDeaf: false,
    }));
    conn.on("error", () => {
      if (this.connection === conn) {
        this.failed = true;
        this.wake();
      }
    });
    conn.on("stateChange", this.wake);
    return true;
  }
  leave() {
    const held = seat.id === this.room.id;
    if (held) seat.id = "";
    const meeting = this.meeting;
    this.meeting = undefined;
    void meeting?.finish().then((speech) => this.postSummary(speech));
    const conn = this.connection;
    this.connection = undefined;
    conn?.off("stateChange", this.wake);
    if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
    else if (held && this.self === this.room.id) leaveSelf(this.room.guild);
  }
  private postSummary(speech?: string) {
    const text = speech?.trim();
    if (!text) return;
    void this.room.send({ content: text.slice(0, 1800) }).catch(() => console.warn("[voice] summary_post_failed"));
  }
  async writeNotes() {
    const meeting = this.meeting;
    const result = (await meeting?.writeQuiet()) ?? "empty";
    if (result === "ok") this.postSummary(meeting?.announce());
    return result;
  }
  busy() {
    return !!this.turn && this.turn.state !== "LISTENING";
  }
  stop() {
    this.turn?.close();
    this.turn = undefined;
    const cleanup = this.cleanup;
    this.cleanup = undefined;
    cleanup?.();
    this.captures = undefined;
  }
  start() {
    const conn = this.connection!;
    const player = new Playback();
    const tts = new OpenAITts(this.c);
    const gate = () =>
      !this.failed &&
      this.connection === conn &&
      conn.state.status === VoiceConnectionStatus.Ready &&
      conn.joinConfig.channelId === this.c.channelId &&
      this.self === this.c.channelId;
    this.lastReady = Math.max(Date.now(), this.lastReady + 1);
    const backend = new OpenAIVoiceResponder(this.c.apiKey);
    this.meeting ??= new Meeting(this.lastReady, this.c, backend.summarizeWithoutTools.bind(backend));
    const turn = (this.turn = new TurnController(this.c, this.c.channelId + ":" + this.lastReady, {
      gate,
      canReply: (id) => !!this.permitted(id),
      clear: () => this.captures?.clear(),
      now: Date.now,
      channelName: this.room.name,
      guildName: this.room.guild.name,
      player,
      tts,
      stt: new OpenAIStt(this.c),
      cache: this.cache,
      backend,
      discord: this.discord,
      meeting: this.meeting,
      dismiss: () => this.dismiss?.(),
    }));
    const captures = (this.captures = new Capture(
      this.c,
      () => turn.listening(),
      this.permitted,
      (s, pcm) => {
        void turn.hear(s, pcm).catch(() => console.warn("[voice] turn_failed"));
      },
    ));
    const receive = (id: string) => {
      try {
        openStream(id);
      } catch {
        console.warn("[voice] receive_failed");
      }
    };
    const openStream = (id: string) => {
      let decoder: OpusScript | undefined;
      let stream: ReturnType<typeof conn.receiver.subscribe> | undefined;
      const source = captures.open(id, () => {
        stream?.destroy();
        decoder?.delete();
      });
      if (!source) return;
      try {
        decoder = new OpusScript(16000, 1);
        stream = conn.receiver.subscribe(id);
        stream.on("error", source.cancel);
        stream.once("close", source.cancel);
        stream.on("data", (packet: Buffer) => source.packet(() => decoder!.decode(packet)));
      } catch {
        source.cancel();
      }
    };
    const sub = conn.subscribe(player.audio);
    if (!sub) throw new Error("player unavailable");
    this.cleanup = () => {
      conn.receiver.speaking.off("start", receive);
      sub?.unsubscribe();
    };
    conn.receiver.speaking.on("start", receive);
    void this.cache.warm(tts, turn.signal).catch(() => console.warn("[voice] warm_failed"));
  }
}
