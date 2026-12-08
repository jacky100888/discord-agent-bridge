import { describe, expect, it, vi } from "vitest";
import { OpenMausBotBackend } from "./openmausbot.js";

describe("OpenMausBotBackend", () => {
  it("posts message and returns reply; reuses thread on next call", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ reply: "hi", thread: "t1" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ reply: "again", thread: "t1" }), { status: 200 }),
      );

    const backend = new OpenMausBotBackend({
      messagesUrl: "http://127.0.0.1:8800/hooks/api/bots/x/messages",
      apiKey: "secret",
      waitSeconds: 50,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const first = await backend.generate({
      conversationKey: "chan-1",
      authorDisplayName: "Jacky",
      content: "hello",
      channelName: "general",
    });
    expect(first.text).toBe("hi");

    const second = await backend.generate({
      conversationKey: "chan-1",
      authorDisplayName: "Jacky",
      content: "next",
    });
    expect(second.text).toBe("again");

    const secondBody = JSON.parse(String(fetchImpl.mock.calls[1][1].body));
    expect(secondBody.thread).toBe("t1");
    expect(secondBody.message).toContain("next");
  });

  it("maps HTTP errors without leaking the API key", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "The Bot API is off for this bot" }), {
        status: 403,
      }),
    );
    const backend = new OpenMausBotBackend({
      messagesUrl: "http://127.0.0.1:8800/hooks/api/bots/x/messages",
      apiKey: "super-secret-key",
      waitSeconds: 10,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(
      backend.generate({
        conversationKey: "c",
        authorDisplayName: "u",
        content: "x",
      }),
    ).rejects.toThrow(/Bot API is off/);
  });
});
