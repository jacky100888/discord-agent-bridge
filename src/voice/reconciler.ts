export interface VoiceGateway {
  snapshot(): {
    humans: number;
    self: string | null;
    status: "none" | "joining" | "ready" | "down" | "failed";
    blocked?: string;
  };
  join(): void | boolean;
  leave(): void;
  start(): void;
  stop(): void;
  busy(): boolean;
}
const delays = [2000, 5000, 15000, 30000, 60000];
// Gateway commands are synchronous. A pending join remains visible in snapshot
// until a state event completes it, so reversal never waits behind a promise.
export class Reconciler {
  private running = false;
  private dirty = false;
  private closed = false;
  private kickLatch = false;
  private here = false;
  private expectedSelfLeave = false;
  private forceLeave = false;
  private emptySince?: number;
  private readySince?: number;
  private joinBy?: number;
  private resumeBy?: number;
  private step = 0;
  private retry = 0;
  private timer?: NodeJS.Timeout;
  private warnings = new Map<string, number>();
  constructor(
    private gateway: VoiceGateway,
    private emptyMs: number,
    private room: string,
    private now = () => Date.now(),
    private onReady?: () => void,
  ) {}
  selfChanged(id: string | null) {
    const wasHere = this.here;
    this.here = id === this.room;
    if (id === this.room) {
      this.expectedSelfLeave = false;
    } else if (id === null && this.expectedSelfLeave) this.expectedSelfLeave = false;
    else if (wasHere) {
      this.kickLatch = true;
      this.forceLeave = true;
      console.info("[voice] kick_latch");
    }
    this.wake();
  }
  dismiss() {
    this.kickLatch = true;
    this.forceLeave = true;
    console.info("[voice] dismiss");
    this.wake();
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.leave("closed");
  }
  wake = () => {
    if (this.closed) return;
    this.dirty = true;
    if (this.running) return;
    this.running = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        clearTimeout(this.timer);
        this.tick();
      }
    } catch {
      console.warn("[voice] reconcile_failed");
      try {
        this.leave("failure");
      } catch {}
      this.backoff();
    } finally {
      this.running = false;
    }
  };
  private schedule(at: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(this.wake, Math.max(0, at - this.now()));
  }
  private backoff() {
    this.retry = this.now() + delays[Math.min(this.step++, delays.length - 1)];
    this.schedule(this.retry);
  }
  private leave(reason: string) {
    this.expectedSelfLeave = true;
    this.readySince = this.joinBy = this.resumeBy = undefined;
    this.gateway.stop();
    this.gateway.leave();
    console.info("[voice] leave reason=" + reason);
  }
  private tick() {
    const now = this.now();
    const { humans, self, status, blocked } = this.gateway.snapshot();
    if (status === "ready" && self === this.room) this.here = true;
    if (!humans) {
      this.emptySince ??= now;
      this.kickLatch = false;
    } else this.emptySince = undefined;
    if (this.forceLeave || (this.here && self && self !== this.room && !this.expectedSelfLeave)) {
      this.forceLeave = false;
      this.leave("moved");
      this.dirty = true;
      return;
    }
    if (this.kickLatch) {
      if (self && !this.expectedSelfLeave) this.leave("latched");
      return;
    }
    if (this.readySince !== undefined && now - this.readySince >= 60000) this.step = 0;
    if (status === "none") {
      if (!humans) {
        if (self && !this.expectedSelfLeave) this.leave("empty");
        return;
      }
      if (now < this.retry) return this.schedule(this.retry);
      if (blocked) {
        if ((this.warnings.get(blocked) ?? -Infinity) <= now) {
          console.warn("[voice] join_blocked " + blocked);
          this.warnings.set(blocked, now + 600000);
        }
        return this.backoff();
      }
      if (this.gateway.join() === false) return this.schedule(now + 2000);
      this.joinBy = now + 20000;
      console.info("[voice] join");
      this.dirty = true;
      return;
    }
    const emptyBy = this.emptySince === undefined ? Infinity : this.emptySince + this.emptyMs;
    if (now >= emptyBy || (!humans && this.gateway.busy())) {
      this.leave("empty");
      this.dirty = true;
      return;
    }
    if (status === "ready" && self === this.room) {
      if (this.readySince === undefined && humans) {
        this.readySince = now;
        this.expectedSelfLeave = false;
        this.joinBy = this.resumeBy = undefined;
        this.gateway.start();
        console.info("[voice] ready");
        this.onReady?.();
      }
      if (emptyBy !== Infinity) this.schedule(emptyBy);
      return;
    }
    if (this.readySince !== undefined) {
      this.gateway.stop();
      this.readySince = undefined;
    }
    this.joinBy ??= now + 20000;
    if (status === "down") this.resumeBy ??= now + 5000;
    else this.resumeBy = undefined;
    const deadline = Math.min(this.joinBy, this.resumeBy ?? Infinity);
    if (status === "failed" || now >= deadline) {
      this.leave("connection");
      this.backoff();
      this.dirty = true;
      return;
    }
    this.schedule(Math.min(emptyBy, deadline));
  }
}
