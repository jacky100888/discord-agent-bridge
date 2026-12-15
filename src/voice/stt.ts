import type { Enabled } from "./config.js";
import { wav } from "./wav.js";
export class ProviderError extends Error {
  constructor(readonly status: number) {
    super("HTTP " + status);
  }
}
// Bound both fetch and response consumption, even for adapters that ignore abort.
export async function bounded<T>(
  parent: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const timer = setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), ms);
  let cancel: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([run(signal), aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel!);
    controller.abort();
  }
}
export interface SttProvider {
  transcribe(pcm: Buffer, signal: AbortSignal): Promise<string>;
}
export class OpenAIStt implements SttProvider {
  constructor(
    private c: Enabled,
    private http = fetch,
  ) {}
  transcribe(pcm: Buffer, parent: AbortSignal) {
    return bounded(parent, 10000, async (signal) => {
      const body = new FormData();
      body.append("model", this.c.sttModel);
      body.append("language", this.c.sttLanguage);
      body.append("response_format", "json");
      body.append("stream", "false");
      body.append("keywords", "Lulu");
      body.append("keywords", "露露");
      body.append("file", new Blob([new Uint8Array(wav(pcm))], { type: "audio/wav" }), "voice.wav");
      const res = await this.http("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        redirect: "error",
        headers: { Authorization: "Bearer " + this.c.apiKey },
        body,
        signal,
      });
      if (res.status !== 200) {
        void res.body?.cancel().catch(() => {});
        throw new ProviderError(res.status);
      }
      const data = (await res.json()) as { text?: unknown };
      if (typeof data?.text !== "string") throw new ProviderError(200);
      return data.text.trim();
    });
  }
}
