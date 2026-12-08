import { describe, expect, it } from "vitest";
import { messageMentionsBot } from "./bot.js";

const has = (ids: string[]) => ({ has: (id: string) => ids.includes(id) });

describe("messageMentionsBot reply handling", () => {
  it("treats a reply to the bot (ping off) as a mention", () => {
    expect(messageMentionsBot({ users: has([]), repliedUser: { id: "bot" } }, "bot", [])).toBe(true);
  });
  it("does not trigger on a reply to someone else", () => {
    expect(messageMentionsBot({ users: has([]), repliedUser: { id: "human" } }, "bot", [])).toBe(false);
  });
  it("does not trigger without reply or mention", () => {
    expect(messageMentionsBot({ users: has([]), repliedUser: null }, "bot", [])).toBe(false);
  });
  it("still honours a direct @mention", () => {
    expect(messageMentionsBot({ users: has(["bot"]) }, "bot", [])).toBe(true);
  });
});

describe("messageMentionsBot explicitOnly", () => {
  const opts = (content: string) => ({ explicitOnly: true, content });
  it("accepts a reply to the bot without a written @", () => {
    expect(messageMentionsBot({ users: has(["bot"]), repliedUser: { id: "bot" } }, "bot", [], opts("再看一下"))).toBe(true);
  });
  it("ignores a reply to someone else without a written @", () => {
    expect(messageMentionsBot({ users: has([]), repliedUser: { id: "other" } }, "bot", [], opts("再看一下"))).toBe(false);
  });
  it("accepts a written user mention", () => {
    expect(messageMentionsBot({ users: has(["bot"]) }, "bot", [], opts("<@bot> 排查"))).toBe(true);
    expect(messageMentionsBot({ users: has(["bot"]) }, "bot", [], opts("<@!bot> 排查"))).toBe(true);
  });
  it("accepts a written role mention from the configured roles only", () => {
    expect(messageMentionsBot({ roles: has(["r1"]) }, "bot", ["r1"], opts("<@&r1> 排查"))).toBe(true);
    expect(messageMentionsBot({ roles: has(["r2"]) }, "bot", ["r1"], opts("<@&r2> 排查"))).toBe(false);
  });
  it("ignores plain text", () => {
    expect(messageMentionsBot({ users: has([]) }, "bot", ["r1"], opts("class-bot 幫我看"))).toBe(false);
  });
});
