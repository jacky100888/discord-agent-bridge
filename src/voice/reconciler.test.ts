import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { Reconciler, type VoiceGateway } from "./reconciler.js";
import { ROOM } from "./config.js";
import { countEligible } from "./presence.js";
import { Capture } from "./capture.js";
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const advance = (n: number) => vi.advanceTimersByTime(n);
class Fake implements VoiceGateway {
  humans = 0;
  self: string | null = null;
  status: ReturnType<VoiceGateway["snapshot"]>["status"] = "none";
  blocked?: string;
  events = new EventEmitter();
  gate = false;
  joins = 0;
  leaves = 0;
  active = 0;
  peak = 0;
  stuck = false;
  occupied = false;
  pending?: NodeJS.Timeout;
  loop = new Reconciler(this, 3000, ROOM);
  snapshot() {
    return this;
  }
  set(n: number) {
    this.humans = n;
    this.loop.wake();
  }
  join() {
    this.peak = Math.max(this.peak, ++this.active);
    this.joins++;
    this.status = "joining";
    if (!this.stuck)
      this.pending = setTimeout(() => {
        this.self = ROOM;
        this.status = "ready";
        this.loop.selfChanged(ROOM);
      }, 50);
  }
  leave() {
    clearTimeout(this.pending);
    this.active = 0;
    this.leaves++;
    this.status = "none";
    this.self = null;
    this.loop.selfChanged(null);
  }
  receive = () => {};
  start() {
    this.gate = true;
    this.events.on("packet", this.receive);
  }
  stop() {
    this.gate = false;
    this.events.off("packet", this.receive);
  }
  busy() {
    return this.occupied;
  }
}
const inside = (channelId = ROOM, bot = false, name = "會議室") =>
  countEligible({ allowAllUsers: true, allowedUsers: [], allowedRoles: [] }, [
    { channelId, speaker: { name, bot, id: "a", roles: [] } },
  ], ROOM);
function ready() {
  const f = new Fake();
  f.set(1);
  advance(50);
  return f;
}
it("B01 empty", () => {
  const f = new Fake();
  f.set(0);
  expect(f.joins).toBe(0);
});
it("B02 first", () => expect(ready().gate).toBe(true));
it("B03 last", () => {
  const f = ready();
  f.set(0);
  advance(2999);
  expect(f.gate).toBe(true);
  advance(1);
  expect(f.leaves).toBe(1);
});
it("dismiss stays out until the room is empty", () => {
  const f = ready();
  f.loop.dismiss();
  expect(f.leaves).toBe(1);
  f.set(1);
  advance(5000);
  expect(f.joins).toBe(1);
  f.set(0);
  advance(3000);
  f.set(1);
  advance(50);
  expect(f.joins).toBe(2);
});
it("B04 return", () => {
  const f = ready();
  f.set(0);
  advance(2900);
  f.set(1);
  advance(4000);
  expect(f.leaves).toBe(0);
});
it("B05 bots", () => {
  const f = ready();
  f.set(inside(ROOM, true));
  advance(3000);
  expect(f.gate).toBe(false);
});
it("B06 other", () => expect(inside("other", false, "other")).toBe(0));
it("B07 same name", () => expect(inside("other")).toBe(0));
it("B08 renamed", () => expect(inside(ROOM, false, "changed")).toBe(1));
it("B13 already full of people on startup", () => {
  const f = new Fake();
  f.humans = 3;
  f.loop.wake();
  advance(50);
  expect(f.gate).toBe(true);
});
it("C2 seeded 1000 sequences", () => {
  let seed = 507;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 1000; i++) {
    const f = new Fake();
    f.set(1);
    f.set(0);
    for (let j = 0; j < 16; j++) {
      f.set((next() >>> 24) % 3);
      advance([0, 0, 20, 90, 3100][next() % 5]);
    }
    advance(5000);
    expect(f.peak).toBeLessThanOrEqual(1);
    expect(f.gate).toBe(f.humans > 0);
    expect(f.active).toBe(Number(f.humans > 0));
    f.loop.close();
  }
});
it.each([null, "other"])("C3/C4 forced %s", (id) => {
  const f = ready();
  const cap = new Capture(
    {} as any,
    () => f.gate,
    () => ({ id: "a", bot: false, name: "a", roles: [] }),
    vi.fn(),
  );
  f.self = id;
  f.loop.selfChanged(id);
  expect(f.gate).toBe(false);
  expect(cap.open("a", vi.fn())).toBeUndefined();
  expect(f.leaves).toBe(1);
  f.set(2);
  advance(60000);
  expect(f.joins).toBe(1);
  f.set(0);
  f.set(1);
  advance(50);
  expect(f.joins).toBe(2);
});
it("C5 join deadline and capped backoff", () => {
  const f = new Fake();
  f.stuck = true;
  f.set(1);
  for (const delay of [2, 5, 15, 30, 60, 60]) {
    const n = f.joins;
    advance(20000);
    expect(f.active).toBe(0);
    advance(delay * 1000 - 1);
    f.loop.wake();
    expect(f.joins).toBe(n);
    advance(1);
    expect(f.joins).toBe(n + 1);
  }
});
it("C5 recovery, then lost connection", () => {
  const f = ready();
  f.status = "down";
  f.loop.wake();
  expect(f.gate).toBe(false);
  advance(4900);
  f.status = "joining";
  f.loop.wake();
  advance(5000);
  f.status = "ready";
  f.loop.wake();
  expect(f.gate).toBe(true);
  f.status = "down";
  f.loop.wake();
  advance(5000);
  expect(f.leaves).toBe(1);
  advance(2000);
  expect(f.joins).toBe(2);
});
it("C6 own leaves, timers and listeners", () => {
  const f = new Fake(),
    base = vi.getTimerCount();
  for (let i = 1; i <= 20; i++) {
    f.set(1);
    advance(50);
    expect(f.joins).toBe(i);
    expect(f.events.listenerCount("packet")).toBe(1);
    f.set(0);
    advance(3000);
    expect(f.events.listenerCount("packet")).toBe(0);
    expect(vi.getTimerCount()).toBe(base);
  }
});
it("C7 startup elsewhere", () => {
  const f = new Fake();
  f.self = "other";
  f.loop.wake();
  expect(f.leaves).toBe(1);
});
it("B28 busy aborts immediately", () => {
  const f = ready();
  f.occupied = true;
  f.set(0);
  expect(f.gate).toBe(false);
});
it("B32 blocked", () => {
  const f = new Fake();
  f.blocked = "full";
  f.set(1);
  advance(60000);
  expect(f.joins).toBe(0);
  expect(console.warn).toHaveBeenCalledOnce();
});
it("join reverses before Ready, then leaves after empty grace", () => {
  const f = new Fake();
  f.set(1);
  advance(5);
  f.set(0);
  advance(100);
  expect(f.gate).toBe(false);
  advance(2900);
  expect(f.active).toBe(0);
});
it("re-entrant arrival during leave", () => {
  const f = ready(),
    leave = f.leave.bind(f);
  f.leave = () => {
    leave();
    f.set(1);
  };
  f.set(0);
  advance(3100);
  expect(f.gate).toBe(true);
  expect(f.peak).toBe(1);
});
it("deletion is terminal", () => {
  const f = ready();
  f.loop.close();
  f.set(2);
  advance(30000);
  expect(f.gate).toBe(false);
  expect(f.joins).toBe(1);
});
