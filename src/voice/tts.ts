import { channel } from "node:diagnostics_channel";
import { ProviderError } from "./stt.js";
import type { Enabled } from "./config.js";

const model = "gpt-realtime-2.1-mini";
const endpoint = "wss://api.openai.com/v1/realtime?model=" + model;
export const maxBytes = 120 * 24000 * 2;
export interface TtsProvider {
  synthesize(text: string, signal: AbortSignal): Promise<Buffer>;
}

// Node emits a generic WebSocket error on non-101 responses. Match only this
// constructor's synchronous Undici request, then observe its handshake status.
function connect(apiKey: string, status: (code: number) => void) {
  const create = channel("undici:request:create");
  const headers = channel("undici:request:headers");
  let request: unknown;
  const capture = (data: unknown) => {
    request = (data as { request: unknown }).request;
  };
  const observe = (data: unknown) => {
    const event = data as { request: unknown; response: { statusCode: number } };
    if (request && request === event.request) status(event.response.statusCode);
  };
  create.subscribe(capture);
  try {
    const ws = new WebSocket(endpoint, { headers: { Authorization: "Bearer " + apiKey } });
    headers.subscribe(observe);
    return { ws, unsubscribe: () => headers.unsubscribe(observe) };
  } finally {
    create.unsubscribe(capture);
  }
}

function hasTool(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, field]) => {
    if (key === "type" && typeof field === "string")
      return /function|mcp|tool|_call|web_search|computer_use|code_interpreter/i.test(field);
    if (/^(function_call|tool_calls?|mcp)$/i.test(key)) return true;
    return hasTool(field);
  });
}

function upsample(pcm: Buffer) {
  const out = Buffer.allocUnsafe(pcm.length * 2);
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    out.writeInt16LE(sample, 2 * i);
    out.writeInt16LE(sample, 2 * i + 2);
  }
  return out;
}

export class OpenAITts implements TtsProvider {
  constructor(private readonly c: Enabled) {}

  private read(text: string, signal: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      let status = 0;
      const { ws, unsubscribe } = connect(this.c.apiKey, (code) => { status = code; });
      let pcm: Buffer | undefined;
      let length = 0;
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        unsubscribe();
        ws.onopen = ws.onerror = ws.onclose = ws.onmessage = null;
        ws.close();
        if (error || !pcm) reject(error ?? new ProviderError(400));
        else resolve(upsample(pcm.subarray(0, length)));
      };
      const abort = () => finish(signal.reason);
      const invalid = () => finish(new ProviderError(400));
      const timeout = () => finish(new ProviderError(408));
      let timer = setTimeout(timeout, 20000);
      signal.addEventListener("abort", abort, { once: true });
      ws.onerror = ws.onclose = () => finish(new ProviderError(status === 101 ? 0 : status));
      ws.onopen = () => {
        try {
          ws.send(JSON.stringify({
            type: "session.update",
            session: {
              type: "realtime", model, output_modalities: ["audio"], tools: [],
              audio: {
                input: { turn_detection: null },
                output: { format: { type: "audio/pcm", rate: 24000 }, voice: this.c.ttsVoice },
              },
            },
          }));
          ws.send(JSON.stringify({
            type: "response.create",
            response: {
              conversation: "none", output_modalities: ["audio"], tools: [],
              instructions:
                "Read the text below verbatim in its original language. Do not translate. If it is Chinese, speak Mandarin. Do not answer or add words.\n" +
                text,
            },
          }));
        } catch {
          finish(new ProviderError(0));
        }
      };
      ws.onmessage = ({ data }) => {
        try {
          const event = JSON.parse(data);
          if (typeof event.type !== "string" || hasTool(event)) return invalid();
          if (event.type === "error") {
            const code = event.error?.status ?? event.error?.status_code ?? event.status ?? event.error?.code;
            const mapped = code === "rate_limit_exceeded" ? 429 : code === "invalid_api_key" ? 401 : Number(code);
            return finish(new ProviderError([401, 404, 429, 500, 503].includes(mapped) ? mapped : 400));
          }
          if (event.type === "response.output_audio.delta") {
            const delta = event.delta;
            if (typeof delta !== "string" || !delta || delta.length > 4 * Math.ceil((maxBytes - length) / 3))
              return invalid();
            const bytes = Buffer.from(delta, "base64");
            if (bytes.toString("base64") !== delta || length + bytes.length > maxBytes) return invalid();
            if (!pcm) {
              // Bound memory even if each event contains only a single byte.
              pcm = Buffer.allocUnsafe(maxBytes);
              clearTimeout(timer);
              timer = setTimeout(timeout, 120000);
            }
            length += bytes.copy(pcm, length);
          } else if (event.type === "response.done") {
            if (event.response?.status !== "completed" || !length || length % 2) return invalid();
            finish();
          }
        } catch {
          invalid();
        }
      };
    });
  }

  async synthesize(text: string, parent: AbortSignal): Promise<Buffer> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.read(text, parent);
      } catch (e) {
        parent.throwIfAborted();
        const status = e instanceof ProviderError ? e.status : 0;
        if (status === 401) console.warn("[voice] tts auth failed");
        if (attempt || (status && ![429, 500, 503].includes(status))) {
          console.warn("[voice] tts_failed status=" + status);
          throw new ProviderError(status);
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            parent.removeEventListener("abort", cancel);
            resolve();
          }, 1000);
          const cancel = () => {
            clearTimeout(timer);
            reject(parent.reason);
          };
          parent.addEventListener("abort", cancel, { once: true });
        });
      }
    }
  }
}
export function stereo(mono: Buffer) {
  const out = Buffer.alloc(mono.length * 2);
  for (let i = 0; i < mono.length; i += 2) {
    const sample = mono.readInt16LE(i);
    out.writeInt16LE(sample, 2 * i);
    out.writeInt16LE(sample, 2 * i + 2);
  }
  return out;
}

// Feed prism-media one 20 ms frame at a time; encoding a whole reply in a
// single transform would block the Discord gateway and the text bridge.
export function* frames(data: Buffer) {
  for (let i = 0; i < data.length; i += 1920) {
    const frame = stereo(data.subarray(i, i + 1920));
    if (frame.length === 3840) yield frame;
    else yield Buffer.concat([frame], 3840);
  }
}
