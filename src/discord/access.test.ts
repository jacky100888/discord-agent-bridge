import { describe, expect, it } from "vitest";
import { evaluateAccess, type AccessConfig, type AccessInput } from "./access.js";

const baseConfig: AccessConfig = {
  allowAllUsers: false,
  allowedUsers: ["u1"],
  allowedRoles: ["r1"],
  allowedGuilds: [],
  allowDms: false,
  dmOnly: false,
  freeResponseChannels: ["free"],
  ignoredChannels: [],
  requireMention: true,
};

function guildInput(overrides: Partial<AccessInput> = {}): AccessInput {
  return {
    authorId: "u1",
    authorRoleIds: [],
    channelId: "c",
    guildId: "g1",
    isDm: false,
    botMentioned: true,
    isBot: false,
    isSelf: false,
    ...overrides,
  };
}

describe("evaluateAccess", () => {
  it("ignores bots and self", () => {
    expect(evaluateAccess(guildInput({ isBot: true }), baseConfig).allowed).toBe(false);
  });

  it("allows listed users when mentioned", () => {
    expect(evaluateAccess(guildInput(), baseConfig)).toEqual({ allowed: true });
  });

  it("allows users with allowed role", () => {
    expect(
      evaluateAccess(guildInput({ authorId: "other", authorRoleIds: ["r1"] }), baseConfig),
    ).toEqual({ allowed: true });
  });

  it("requires mention outside free channels", () => {
    const d = evaluateAccess(guildInput({ botMentioned: false }), baseConfig);
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toBe("mention_required");
  });

  it("skips mention in free-response channels", () => {
    expect(
      evaluateAccess(guildInput({ channelId: "free", botMentioned: false }), baseConfig),
    ).toEqual({ allowed: true });
  });

  it("fails closed when no allowlists and allow-all is false", () => {
    const d = evaluateAccess(guildInput(), {
      ...baseConfig,
      allowedUsers: [],
      allowedRoles: [],
    });
    expect(d.allowed).toBe(false);
  });

  it("allow-all bypasses user/role lists", () => {
    expect(
      evaluateAccess(guildInput({ authorId: "anyone" }), {
        ...baseConfig,
        allowAllUsers: true,
        allowedUsers: [],
        allowedRoles: [],
      }),
    ).toEqual({ allowed: true });
  });

  it("rejects guilds not on the allowlist", () => {
    const d = evaluateAccess(guildInput({ guildId: "other" }), {
      ...baseConfig,
      allowedGuilds: ["g1"],
    });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toBe("guild_not_allowed");
  });

  it("allows listed guilds", () => {
    expect(
      evaluateAccess(guildInput({ guildId: "g1" }), {
        ...baseConfig,
        allowedGuilds: ["g1"],
      }),
    ).toEqual({ allowed: true });
  });

  it("rejects DMs when disabled", () => {
    const d = evaluateAccess(
      guildInput({ isDm: true, guildId: null, botMentioned: false }),
      baseConfig,
    );
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toBe("dms_disabled");
  });

  it("allows DMs for allowlisted users without mention", () => {
    expect(
      evaluateAccess(guildInput({ isDm: true, guildId: null, botMentioned: false }), {
        ...baseConfig,
        allowDms: true,
      }),
    ).toEqual({ allowed: true });
  });

  it("dm-only rejects guild messages", () => {
    const d = evaluateAccess(guildInput(), {
      ...baseConfig,
      allowDms: true,
      dmOnly: true,
    });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toBe("dm_only");
  });

  it("rejects DMs when only roles are configured", () => {
    const d = evaluateAccess(
      guildInput({ isDm: true, guildId: null, authorId: "anyone", botMentioned: false }),
      {
        ...baseConfig,
        allowDms: true,
        allowedUsers: [],
        allowedRoles: ["r1"],
      },
    );
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.reason).toBe("no_user_allowlist_for_dm");
  });

  it("allows threads under a free-response parent without mention", () => {
    expect(
      evaluateAccess(
        guildInput({
          channelId: "thread-1",
          parentChannelId: "free",
          botMentioned: false,
        }),
        baseConfig,
      ),
    ).toEqual({ allowed: true });
  });

});

describe("ignored channels", () => {
  const config = { ...baseConfig, ignoredChannels: ["ignored"] };
  const ignored = { allowed: false, reason: "channel_ignored" };

  it("A1 rejects a matching channel before checking guild allowlists", () => {
    expect(evaluateAccess(guildInput({ channelId: "ignored" }), {
      ...config,
      allowedGuilds: ["other-guild"],
    })).toEqual(ignored);
  });

  it("A2 rejects a thread under a matching parent", () => {
    expect(evaluateAccess(guildInput({ parentChannelId: "ignored" }), config)).toEqual(ignored);
  });

  it("A3 takes precedence over allow-all and mentions", () => {
    expect(evaluateAccess(guildInput({ channelId: "ignored", botMentioned: true }), {
      ...config,
      allowAllUsers: true,
    })).toEqual(ignored);
  });

  it.each([
    { channelId: "ignored" },
    { channelId: "thread", parentChannelId: "ignored" },
  ])("A4 takes precedence over a free-response channel or parent (%j)", (overrides) => {
    expect(evaluateAccess(guildInput({ botMentioned: false, ...overrides }), {
      ...config,
      freeResponseChannels: ["ignored"],
    })).toEqual(ignored);
  });

  it("A5 rejects a match when mentions are optional", () => {
    expect(evaluateAccess(guildInput({ channelId: "ignored", botMentioned: false }), {
      ...config,
      requireMention: false,
    })).toEqual(ignored);
  });

  it("A6 rejects a match for an allowlisted user and role", () => {
    expect(evaluateAccess(guildInput({ channelId: "ignored", authorRoleIds: ["r1"] }), config))
      .toEqual(ignored);
  });

  it("A7 allows an eligible DM even when the channel ID matches", () => {
    expect(evaluateAccess(guildInput({
      channelId: "ignored", isDm: true, guildId: null, botMentioned: false,
    }), { ...config, allowDms: true })).toEqual({ allowed: true });
  });

  it.each([
    { channelId: "ignored-suffix" },
    { channelId: "thread", parentChannelId: "free" },
  ])("A8 keeps existing access decisions for a nonmatching channel or thread (%j)", (overrides) => {
    for (const botMentioned of [true, false]) {
      const input = guildInput({ ...overrides, botMentioned });
      expect(evaluateAccess(input, config)).toEqual(evaluateAccess(input, baseConfig));
    }
  });

  it("A9 ignores only the listed thread when its parent and sibling are unlisted", () => {
    const parentChannelId = "parent";
    expect(evaluateAccess(guildInput({ channelId: "ignored", parentChannelId }), config))
      .toEqual(ignored);
    expect(evaluateAccess(guildInput({ channelId: parentChannelId }), config))
      .toEqual({ allowed: true });
    expect(evaluateAccess(guildInput({ channelId: "sibling", parentChannelId }), config))
      .toEqual({ allowed: true });
  });

  it("A10 checks bots before ignored channels", () => {
    expect(evaluateAccess(guildInput({ channelId: "ignored", isBot: true }), config))
      .toEqual({ allowed: false, reason: "ignore_bot_or_self" });
  });

  it.each([null, undefined])("A11 does not match a missing parent ID (%s)", (parentChannelId) => {
    expect(evaluateAccess(guildInput({ parentChannelId }), config)).toEqual({ allowed: true });
  });
});
