export const ROOM = "1000000000000000001";
export const words = "lulu,露露,璐璐,路路,嚕嚕,噜噜,鹿鹿,魯魯,鲁鲁,盧盧,卢卢";
function parse(env: NodeJS.ProcessEnv) {
  const get = (key: string) => env["DISCORD_VOICE_" + key]?.trim();
  function value(key: string, fallback = "") {
    const v = get(key) ?? fallback;
    if (!v) throw key;
    return v;
  }
  function flag(key: string) {
    const v = value(key, "false").toLowerCase();
    if (v !== "true" && v !== "false") throw key;
    return v === "true";
  }
  function num(key: string, def: number, min: number, max: number) {
    const s = value(key, String(def));
    if (!/^\d+$/.test(s) || +s < min || +s > max) throw key;
    return +s;
  }
  if (!flag("ENABLED")) return { enabled: false as const, disabledReason: "DISCORD_VOICE_ENABLED=false" };
  if (env.AGENT_BACKEND?.trim().toLowerCase() !== "openmausbot") throw "AGENT_BACKEND";
  const channelIds = value("CHANNEL_ID")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (
    !channelIds.length ||
    channelIds.length > 8 ||
    new Set(channelIds).size !== channelIds.length ||
    channelIds.some((id) => !/^\d{17,20}$/.test(id))
  )
    throw "CHANNEL_ID";
  const channelId = channelIds[0];
  const wakeWords = value("WAKE_WORDS", words)
    .split(",")
    .map((s) => s.trim());
  if (
    wakeWords.length > 30 ||
    wakeWords.some(
      (s) =>
        Array.from(s).length > 20 || Array.from(s.normalize("NFKC").replace(/[\s\p{P}]/gu, "")).length < 2,
    )
  )
    throw "WAKE_WORDS";
  const sttModel = value("STT_MODEL", "gpt-transcribe");
  if (sttModel !== "gpt-transcribe") throw "STT_MODEL";
  const ttsVoice = value("TTS_VOICE", "marin");
  const voices = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"];
  if (!voices.includes(ttsVoice)) throw "TTS_VOICE";
  return {
    enabled: true as const,
    channelId,
    channelIds,
    apiKey: value("API_KEY"),
    wakeWords,
    sttModel,
    sttLanguage: value("STT_LANGUAGE", "zh"),
    ttsVoice,
    silenceMs: num("SILENCE_MS", 800, 300, 3000),
    minUtteranceMs: num("MIN_UTTERANCE_MS", 400, 100, 2000),
    maxUtteranceMs: num("MAX_UTTERANCE_MS", 20000, 2000, 60000),
    followupWindowMs: num("FOLLOWUP_WINDOW_MS", 8000, 0, 30000),
    emptyLeaveMs: num("EMPTY_LEAVE_MS", 3000, 0, 60000),
    replyTimeoutMs: num("REPLY_TIMEOUT_MS", 60000, 5000, 300000),
    maxReplyChars: num("MAX_REPLY_CHARS", 300, 50, 1000),
    maxTurnsPerMinute: num("MAX_TURNS_PER_MINUTE", 4, 1, 8),
    maxSttPerMinute: num("MAX_STT_PER_MINUTE", 30, 1, 120),
    debugTranscripts: flag("DEBUG_TRANSCRIPTS"),
  };
}
export type VoiceConfig = ReturnType<typeof parse>;
export type Enabled = Extract<VoiceConfig, { enabled: true }>;
export function loadVoiceConfig(env: NodeJS.ProcessEnv): VoiceConfig {
  try {
    const config = parse(env);
    if (!config.enabled) console.info("[voice] disabled: " + config.disabledReason);
    return config;
  } catch (key) {
    const disabledReason =
      key === "AGENT_BACKEND" ? key : "DISCORD_VOICE_" + (typeof key === "string" ? key : "CONFIG");
    console.warn("[voice] disabled: " + disabledReason);
    return { enabled: false, disabledReason };
  }
}
