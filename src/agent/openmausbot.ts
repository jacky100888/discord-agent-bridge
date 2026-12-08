import type { AgentBackend, AgentRequest, AgentResponse } from "./backend.js";

export interface OpenMausBotBackendOptions {
  /** Full Bot API messages URL, e.g. http://127.0.0.1:8800/hooks/api/bots/<id>/messages */
  messagesUrl: string;
  /** Bot API bearer key (never log). */
  apiKey: string;
  /** How long to wait for a reply on each POST (seconds, max 300). */
  waitSeconds: number;
  /** Poll interval when status is working (ms). */
  pollIntervalMs?: number;
  /** Overall timeout for one Discord request (ms). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class OpenMausBotApiError extends Error {
  readonly status: number;

  constructor(status: number, detail?: string) {
    super(
      detail?.trim()
        ? `OpenMausBot Bot API error (HTTP ${status}): ${detail.trim()}`
        : `OpenMausBot Bot API error (HTTP ${status}). Try again shortly.`,
    );
    this.name = "OpenMausBotApiError";
    this.status = status;
  }
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function messagesBase(messagesUrl: string): string {
  return messagesUrl.replace(/\/+$/, "").replace(/\/messages$/i, "");
}

function buildMessage(request: AgentRequest): string {
  const contextLines = [
    request.guildName ? `伺服器: ${request.guildName}` : null,
    request.channelName ? `頻道: #${request.channelName}` : null,
    request.threadName ? `討論串: ${request.threadName}` : null,
    request.channelTopic?.trim() ? `頻道主題: ${request.channelTopic.trim()}` : null,
    `Discord 使用者: ${request.authorDisplayName}`,
  ].filter((line): line is string => Boolean(line));

  return [
    "（來自 Discord，經 discord-agent-bridge）",
    ...contextLines,
    "",
    "回覆用 Discord 看得到的 markdown：粗體 **、斜體 *、底線 __、刪除線 ~~、行內 `程式碼`、```區塊```、引用 >、標題用 #。",
    "不要用 markdown 表格（| 欄位 |），Discord 顯示不出來。比較資料改用 ```程式碼區塊``` 以空白對齊成表格（不加 |，中文字算兩格寬，欄寬一致）；欄位太多或內容太長排不下時，才改成每個項目一段，第一行 **項目**，後面每行 **欄名**：內容。連結放在區塊外面。",
    "要讀網頁內容（比價、商品頁、整站或 PDF）時，優先用 firecrawl 工具（firecrawl_scrape、firecrawl_map、firecrawl_crawl、firecrawl_parse），它在本機用 Chromium 跑，抓得到 momo 這類要跑 JavaScript 的頁面；一般關鍵字搜尋照舊用網路搜尋。",
    "要把圖片或檔案傳到 Discord：先存成檔案，再在回覆最後每個檔案寫一行 `附件: /絕對路徑`（不要放在程式碼區塊裡；每個檔案 10 MB 以內，一則最多 10 個）。在聊天裡附加的檔案不會傳到 Discord。",
    "只回最後結果：工具呼叫之間不要輸出任何文字（不要說正在點哪裡、等頁面、重試、先看筆記這類中間說明），整個回覆只在全部做完後寫一次。這個要求優先於其他「動作前先說一句」的習慣。",
    process.env.CHANNEL_MEMORY_DIR && request.channelName
      ? `頻道記憶：先讀 ${process.env.CHANNEL_MEMORY_DIR}/discord-${request.channelName}.md（沒有就看同資料夾的 discord-channels.md）；這則對話若出現值得長期記住的偏好、決定或進行中的事，更新那份筆記。`
      : null,
    "",
    request.content,
  ].filter((line): line is string => line !== null).join("\n");
}

/**
 * Calls OpenMausBot Bot API (sync wait + poll). Keeps Discord Lulu as the face;
 * persona/tools stay in the OpenMausBot bot — no Composio.
 */
export class OpenMausBotBackend implements AgentBackend {
  readonly name = "openmausbot";
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  /** Discord conversationKey → Bot API thread id */
  private readonly threads = new Map<string, string>();

  constructor(private readonly opts: OpenMausBotBackendOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2_000;
    this.timeoutMs = opts.timeoutMs ?? 180_000;
  }

  async generate(request: AgentRequest): Promise<AgentResponse> {
    const body: Record<string, unknown> = {
      message: buildMessage(request),
      wait: this.opts.waitSeconds,
    };
    const existing = this.threads.get(request.conversationKey);
    if (existing) body.thread = existing;

    const deadline = Date.now() + this.timeoutMs;
    let threadId = existing;
    let reply: string | undefined;

    const first = await this.postMessage(body, deadline);
    if (first.thread) {
      threadId = first.thread;
      this.threads.set(request.conversationKey, first.thread);
    }
    if (first.reply != null) {
      reply = first.reply;
    } else if (first.status === "working" || first.status === "needs_approval") {
      if (!threadId) {
        throw new Error("OpenMausBot is still working but returned no thread id.");
      }
      reply = await this.pollUntilReply(threadId, first.status, deadline);
    } else {
      throw new Error("OpenMausBot returned an empty reply.");
    }

    return { text: reply };
  }

  private async postMessage(
    body: Record<string, unknown>,
    deadline: number,
  ): Promise<{ reply?: string; thread?: string; status?: string }> {
    const remainingMs = Math.max(1_000, deadline - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      const res = await this.fetchImpl(this.opts.messagesUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      return this.parseResponse(res);
    } catch (err) {
      if (err instanceof OpenMausBotApiError) throw err;
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
        throw new Error("Could not reach OpenMausBot Bot API in time. Try again shortly.");
      }
      throw new Error("Could not reach OpenMausBot Bot API. Try again shortly.");
    } finally {
      clearTimeout(timer);
    }
  }

  private async pollUntilReply(
    threadId: string,
    initialStatus: string,
    deadline: number,
  ): Promise<string> {
    if (initialStatus === "needs_approval") {
      throw new Error(
        "OpenMausBot 需要你在 App 裡核准這次動作；核准後再在 Discord 問一次。",
      );
    }
    const getUrl = `${joinUrl(messagesBase(this.opts.messagesUrl), "messages")}?thread=${encodeURIComponent(threadId)}`;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const remainingMs = Math.max(1_000, deadline - Date.now());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remainingMs);
      try {
        const res = await this.fetchImpl(getUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${this.opts.apiKey}` },
          signal: controller.signal,
        });
        const parsed = await this.parseResponse(res);
        if (parsed.reply != null) return parsed.reply;
        if (parsed.status === "needs_approval") {
          throw new Error(
            "OpenMausBot 需要你在 App 裡核准這次動作；核准後再在 Discord 問一次。",
          );
        }
      } catch (err) {
        if (err instanceof OpenMausBotApiError || (err instanceof Error && err.message.includes("核准"))) {
          throw err;
        }
        // keep polling on transient errors until deadline
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error("OpenMausBot took too long to reply. Try again shortly.");
  }

  private async parseResponse(
    res: Response,
  ): Promise<{ reply?: string; thread?: string; status?: string }> {
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = {};
      }
    }

    if (res.status === 200) {
      const reply = typeof json.reply === "string" ? json.reply : undefined;
      const thread = typeof json.thread === "string" ? json.thread : undefined;
      if (reply == null) {
        throw new OpenMausBotApiError(200, "missing reply");
      }
      return { reply, thread };
    }

    if (res.status === 202) {
      return {
        thread: typeof json.thread === "string" ? json.thread : undefined,
        status: typeof json.status === "string" ? json.status : "working",
      };
    }

    const detail =
      typeof json.error === "string"
        ? json.error
        : typeof json.message === "string"
          ? json.message
          : text.slice(0, 200);
    throw new OpenMausBotApiError(res.status, detail);
  }
}
