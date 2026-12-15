import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bounded } from "./stt.js";
import type { Enabled } from "./config.js";
import { mostlyChinese, toSpeechText } from "./speech.js";

type Entry = { time: string; speaker: string; text: string };
export type Summary = { speakers: string[]; speech: string };
type Summarize = (transcript: string, signal: AbortSignal) => Promise<string>;

function command(text: string) {
  return text.normalize("NFKC").replace(/[\s\p{P}]/gu, "");
}
export function isSummaryCommand(text: string) {
  return /^(?:總結|會議紀錄|會議總結)$/u.test(command(text));
}
export function isLeaveCommand(text: string) {
  return /^(?:離開|出去|先離開|你可以離開)$/u.test(command(text));
}

// The connection owns the transcript, even when its audio controller is replaced on resume.
export class Meeting {
  private entries: Entry[] = [];
  private latest?: Promise<Summary>;
  private writes = Promise.resolve();
  private saved?: Summary;
  private announced = false;
  private closing?: Promise<string | undefined>;
  private readonly start: string;

  constructor(
    started: number,
    private readonly config: Pick<Enabled, "apiKey" | "replyTimeoutMs" | "maxReplyChars">,
    private readonly summarize: Summarize,
    private readonly directory = join("data", "meetings"),
  ) {
    this.start = new Date(started).toISOString();
  }

  private clean(value: string) {
    return value
      .replaceAll(this.config.apiKey, "已遮蔽")
      .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")
      .replace(/(?:\.env\b|(?:api[ _-]?key|token|bearer|密鑰|金鑰|權杖)\s*(?:是|為|[:：=])?\s*)[^，。！？\n]*/gi, "已遮蔽")
      .replace(/(?:sk-[\w-]{8,}|[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,})/g, "已遮蔽")
      .trim();
  }

  record(at: number, name: string, text: string) {
    if (this.closing || !text.trim()) return;
    const speaker = Array.from(this.clean(name)).slice(0, 64).join("") || "未具名";
    this.entries.push({ time: new Date(at).toISOString(), speaker, text: this.clean(text) });
    this.entries.sort((a, b) => a.time.localeCompare(b.time));
    if (this.entries.length > 200) this.entries.shift();
    this.latest = undefined;
    this.announced = false;
  }

  announce() {
    if (this.announced || !this.saved) return;
    this.announced = true;
    return this.saved.speech;
  }

  summary(): Promise<Summary> {
    if (!this.latest) {
      // The last listener can leave during inference. Only the audio turn is cancelled then.
      const speakers = [...new Set(this.entries.map((entry) => entry.speaker))];
      const pending = bounded(new AbortController().signal, this.config.replyTimeoutMs, (signal) =>
        this.summarize(JSON.stringify(this.entries), signal),
      ).then((answer) => {
        const speech = toSpeechText(this.clean(answer), this.config.maxReplyChars);
        if (!mostlyChinese(speech)) throw new Error("Invalid meeting summary");
        return { speakers, speech };
      });
      this.latest = pending;
      void pending.catch(() => {
        if (this.latest === pending) this.latest = undefined;
      });
    }
    return this.latest;
  }

  async writeQuiet(): Promise<"empty" | "ok" | "failed"> {
    if (!this.entries.length) return "empty";
    try {
      await this.save(await this.summary());
      return "ok";
    } catch {
      return "failed";
    }
  }

  save(summary: Summary) {
    // Serialize manual and leave writes. Never expose a partially written file.
    this.writes = this.writes.then(async () => {
      if (this.saved === summary) return;
      const path = join(this.directory, this.start + ".md");
      const temp = path + "." + randomUUID() + ".tmp";
      const names = summary.speakers.map((name) => name.replace(/[<>[\]\\*_`#|]/g, "\\$&"));
      const body = `時間：${this.start}\n\n說話者：${names.join("、")}\n\n## 摘要\n\n${summary.speech}\n`;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(temp, body, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
        this.saved = summary;
      } finally {
        await rm(temp, { force: true });
      }
    }).catch(() => console.warn("[voice] meeting_write_failed"));
    return this.writes;
  }

  finish() {
    if (!this.entries.length) return this.closing ??= Promise.resolve(undefined);
    this.closing ??= this.summary()
      .then((summary) => this.save(summary))
      .catch(async () => {
        console.warn("[voice] meeting_summary_failed");
        await this.writes;
        if (!this.saved) {
          await this.save({
            speakers: [...new Set(this.entries.map((entry) => entry.speaker))],
            speech: "本次會議摘要產生失敗。",
          });
        }
      })
      .finally(() => {
        this.entries = [];
        this.latest = undefined;
      })
      .then(() => this.announce());
    return this.closing;
  }
}
