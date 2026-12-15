import type { TtsProvider } from "./tts.js";
const phrases = {
  ack: "我在，請說。",
  thinking: "我想一下。",
  error: "抱歉，我這邊出了點狀況，請再說一次。",
  timeout: "抱歉，這題我來不及回答。",
  sttDown: "我現在聽不太清楚，語音辨識暫時有問題。",
};
export type Phrase = keyof typeof phrases;
export class PhraseCache extends Map<Phrase, Buffer> {
  async warm(tts: TtsProvider, signal: AbortSignal) {
    for (const key of Object.keys(phrases) as Phrase[]) {
      if (signal.aborted) return;
      if (this.has(key)) continue;
      try {
        const audio = await tts.synthesize(phrases[key], signal);
        if (!signal.aborted) this.set(key, audio);
      } catch {
        /* Retry missing phrases on the next session. */
      }
    }
  }
}
