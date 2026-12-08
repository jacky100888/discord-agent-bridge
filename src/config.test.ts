import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const tmpDir = join(process.cwd(), ".tmp-test-config");

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeSoul(content = "You are a test soul."): string {
  mkdirSync(tmpDir, { recursive: true });
  const path = join(tmpDir, "SOUL.md");
  writeFileSync(path, content, "utf8");
  return path;
}

describe("loadConfig", () => {
  it("loads required openai settings and defaults", () => {
    const soul = writeSoul();
    const cfg = loadConfig({
      DISCORD_BOT_TOKEN: "tok",
      AGENT_BACKEND: "openai",
      API_BASE_URL: "https://api.example.com/v1",
      API_KEY: "key",
      MODEL: "m",
      SYSTEM_PROMPT_FILE: soul,
      DISCORD_ALLOWED_USERS: "111, 222",
      DISCORD_ALLOWED_ROLES: "r1",
      DISCORD_FREE_RESPONSE_CHANNELS: "c1,c2",
    });

    expect(cfg.discordToken).toBe("tok");
    expect(cfg.allowedUsers).toEqual(["111", "222"]);
    expect(cfg.allowedRoles).toEqual(["r1"]);
    expect(cfg.freeResponseChannels).toEqual(["c1", "c2"]);
    expect(cfg.requireMention).toBe(true);
    expect(cfg.allowAllUsers).toBe(false);
    expect(cfg.systemPrompt).toContain("You are a test soul.");
    expect(cfg.systemPrompt).toContain("Runtime identity");
    expect(cfg.systemPrompt).toMatch(/model `m`/);
    expect(cfg.temperature).toBe(0.7);
    expect(cfg.maxTokens).toBe(1024);
    expect(cfg.memoryMaxKeys).toBe(1_000);
    expect(cfg.rateLimitMaxKeys).toBe(10_000);
    expect(cfg.discordReplyMaxChunks).toBe(8);
    expect(cfg.webSearchMaxCallsPerRound).toBe(2);
    expect(cfg.webSearchMaxCallsPerRequest).toBe(4);
  });

  it("fails closed without DISCORD_BOT_TOKEN", () => {
    const soul = writeSoul();
    expect(() =>
      loadConfig({
        SYSTEM_PROMPT_FILE: soul,
        API_BASE_URL: "https://x",
        API_KEY: "k",
        MODEL: "m",
      }),
    ).toThrow(/DISCORD_BOT_TOKEN/);
  });

  it("requires API settings for openai backend", () => {
    const soul = writeSoul();
    expect(() =>
      loadConfig({
        DISCORD_BOT_TOKEN: "tok",
        SYSTEM_PROMPT_FILE: soul,
        AGENT_BACKEND: "openai",
      }),
    ).toThrow(/API_BASE_URL/);
  });

  it("loads openmausbot backend without OpenAI API settings", () => {
    const soul = writeSoul();
    const cfg = loadConfig({
      DISCORD_BOT_TOKEN: "tok",
      SYSTEM_PROMPT_FILE: soul,
      AGENT_BACKEND: "openmausbot",
      OPENMAUSBOT_MESSAGES_URL:
        "http://127.0.0.1:8800/hooks/api/bots/b29dee77-d3b4-4c5d-8357-e770dea8e63c/messages",
      OPENMAUSBOT_API_KEY: "omb-key",
      DISCORD_ALLOW_ALL_USERS: "true",
    });
    expect(cfg.agentBackend).toBe("openmausbot");
    expect(cfg.openMausBotMessagesUrl).toContain("/hooks/api/bots/");
    expect(cfg.openMausBotApiKey).toBe("omb-key");
    expect(cfg.openMausBotWaitSeconds).toBe(120);
    expect(cfg.openMausBotTimeoutMs).toBe(180_000);
    expect(cfg.systemPrompt).not.toContain("Runtime identity");
  });

  it("fails closed when openmausbot required vars are missing", () => {
    const soul = writeSoul();
    expect(() =>
      loadConfig({
        DISCORD_BOT_TOKEN: "tok",
        SYSTEM_PROMPT_FILE: soul,
        AGENT_BACKEND: "openmausbot",
      }),
    ).toThrow(/OPENMAUSBOT_MESSAGES_URL/);
    expect(() =>
      loadConfig({
        DISCORD_BOT_TOKEN: "tok",
        SYSTEM_PROMPT_FILE: soul,
        AGENT_BACKEND: "openmausbot",
        OPENMAUSBOT_MESSAGES_URL: "http://127.0.0.1:8800/hooks/api/bots/x/messages",
      }),
    ).toThrow(/OPENMAUSBOT_API_KEY/);
  });

  function baseEnv(soul: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      DISCORD_BOT_TOKEN: "tok",
      SYSTEM_PROMPT_FILE: soul,
      AGENT_BACKEND: "openmausbot",
      OPENMAUSBOT_MESSAGES_URL: "http://127.0.0.1:8800/hooks/api/bots/x/messages",
      OPENMAUSBOT_API_KEY: "k",
      ...overrides,
    };
  }

  it("requires ALLOW_DMS when DM_ONLY is set", () => {
    const soul = writeSoul();
    expect(() =>
      loadConfig({
        DISCORD_BOT_TOKEN: "tok",
        SYSTEM_PROMPT_FILE: soul,
        ...baseEnv(soul),
        DISCORD_DM_ONLY: "true",
        DISCORD_ALLOW_DMS: "false",
      }),
    ).toThrow(/DISCORD_DM_ONLY/);
  });

  it("parses guild allowlist and DM flags", () => {
    const soul = writeSoul();
    const cfg = loadConfig({
      DISCORD_BOT_TOKEN: "tok",
      SYSTEM_PROMPT_FILE: soul,
      ...baseEnv(soul),
      DISCORD_ALLOW_ALL_USERS: "true",
      DISCORD_ALLOWED_GUILDS: "g1, g2",
      DISCORD_ALLOW_DMS: "true",
      DISCORD_DM_ONLY: "true",
    });
    expect(cfg.allowedGuilds).toEqual(["g1", "g2"]);
    expect(cfg.allowDms).toBe(true);
    expect(cfg.dmOnly).toBe(true);
  });

  it("parses hardening bounds and rejects invalid values", () => {
    const soul = writeSoul();
    const cfg = loadConfig({
      ...baseEnv(soul),
      MEMORY_MAX_KEYS: "25",
      RATE_LIMIT_MAX_KEYS: "50",
      DISCORD_REPLY_MAX_CHUNKS: "6",
      WEB_SEARCH_MAX_CALLS_PER_ROUND: "1",
      WEB_SEARCH_MAX_CALLS_PER_REQUEST: "3",
    });
    expect(cfg.memoryMaxKeys).toBe(25);
    expect(cfg.rateLimitMaxKeys).toBe(50);
    expect(cfg.discordReplyMaxChunks).toBe(6);
    expect(cfg.webSearchMaxCallsPerRound).toBe(1);
    expect(cfg.webSearchMaxCallsPerRequest).toBe(3);

    expect(() => loadConfig(baseEnv(soul, { DISCORD_REPLY_MAX_CHUNKS: "0" }))).toThrow(
      /DISCORD_REPLY_MAX_CHUNKS/,
    );
  });
});

describe("DISCORD_IGNORED_CHANNELS", () => {
  const configFor = (overrides: NodeJS.ProcessEnv = {}) => loadConfig({
    DISCORD_BOT_TOKEN: "tok",
    AGENT_BACKEND: "openai",
    API_BASE_URL: "https://api.example.com/v1",
    API_KEY: "key",
    MODEL: "m",
    SYSTEM_PROMPT_FILE: writeSoul(),
    ...overrides,
  });

  it("C1 defaults to an empty list when unset", () => {
    expect(configFor().ignoredChannels).toEqual([]);
  });

  it("C2 trims IDs and drops empty entries", () => {
    expect(configFor({ DISCORD_IGNORED_CHANNELS: " a, ,b ," }).ignoredChannels)
      .toEqual(["a", "b"]);
  });

  it.each(["", "   ", ",,"])("C3 treats %j as an empty list", (value) => {
    expect(configFor({ DISCORD_IGNORED_CHANNELS: value }).ignoredChannels).toEqual([]);
  });
});
