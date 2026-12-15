import type { Enabled } from "./config.js";
import type { Speaker } from "./access.js";

type Source = {
  close: () => void;
  chunks: Buffer[];
  size: number;
  limit: NodeJS.Timeout;
  silence?: NodeJS.Timeout;
};
export class Capture {
  private sources = new Map<string, Source>();
  constructor(
    private c: Enabled,
    private gate: () => boolean,
    private allowed: (id: string) => Speaker | undefined,
    private emit: (speaker: Speaker, pcm: Buffer) => void,
  ) {}
  clear() {
    for (const id of this.sources.keys()) this.drop(id);
  }
  check() {
    if (!this.gate()) {
      this.clear();
      return false;
    }
    for (const id of this.sources.keys()) if (!this.allowed(id)) this.drop(id);
    return true;
  }
  private drop(id: string) {
    const s = this.sources.get(id);
    if (!s) return;
    this.sources.delete(id);
    clearTimeout(s.limit);
    clearTimeout(s.silence);
    try {
      s.close();
    } catch {
      console.warn("[voice] capture_close_failed");
    }
  }
  open(id: string, close: () => void) {
    if (!this.check() || !this.allowed(id) || this.sources.has(id) || this.sources.size >= 4) return;
    const finish = () => {
      if (!this.check() || this.sources.get(id) !== source) return;
      const speaker = this.allowed(id);
      this.drop(id);
      if (speaker && source.size >= this.c.minUtteranceMs * 32)
        this.emit(speaker, Buffer.concat(source.chunks));
    };
    const source: Source = { close, chunks: [], size: 0, limit: setTimeout(finish, this.c.maxUtteranceMs) };
    this.sources.set(id, source);
    return {
      cancel: () => {
        if (this.sources.get(id) === source) this.drop(id);
      },
      packet: (decode: () => Buffer) => {
        if (!this.check() || this.sources.get(id) !== source) return;
        try {
          const max = this.c.maxUtteranceMs * 32;
          const pcm = decode().subarray(0, max - source.size);
          source.chunks.push(pcm);
          source.size += pcm.length;
          clearTimeout(source.silence);
          if (source.size >= max) finish();
          else source.silence = setTimeout(finish, this.c.silenceMs);
        } catch {
          this.drop(id);
        }
      },
    };
  }
}
