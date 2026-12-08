import "dotenv/config";
import type { AgentBackend } from "./agent/backend.js";
import { OpenAICompatibleBackend } from "./agent/openaiCompatible.js";
import { OpenMausBotBackend } from "./agent/openmausbot.js";
import { loadConfig } from "./config.js";
import { startBot } from "./discord/bot.js";

function createOpenAiBackend(config: ReturnType<typeof loadConfig>): AgentBackend {
  return new OpenAICompatibleBackend({
    apiBaseUrl: config.apiBaseUrl!,
    apiKey: config.apiKey!,
    model: config.model!,
    systemPrompt: config.systemPrompt,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    memoryMaxMessages: config.memoryMaxMessages,
    memoryMaxKeys: config.memoryMaxKeys,
    maxWebSearchCallsPerRound: config.webSearchMaxCallsPerRound,
    maxWebSearchCallsPerRequest: config.webSearchMaxCallsPerRequest,
    braveApiKey: config.braveApiKey,
    tavilyApiKey: config.tavilyApiKey,
  });
}

function createOpenMausBotBackend(config: ReturnType<typeof loadConfig>): AgentBackend {
  return new OpenMausBotBackend({
    messagesUrl: config.openMausBotMessagesUrl!,
    apiKey: config.openMausBotApiKey!,
    waitSeconds: config.openMausBotWaitSeconds,
    timeoutMs: config.openMausBotTimeoutMs,
  });
}

async function createBackend(config: ReturnType<typeof loadConfig>): Promise<AgentBackend> {
  if (config.agentBackend === "openmausbot") {
    return createOpenMausBotBackend(config);
  }
  return createOpenAiBackend(config);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const ombBits =
    config.agentBackend === "openmausbot" ? ` messagesUrl=${config.openMausBotMessagesUrl}` : "";
  console.log(
    `[bridge] backend=${config.agentBackend}` +
      (config.model ? ` model=${config.model}` : "") +
      (config.apiBaseUrl ? ` base=${config.apiBaseUrl}` : "") +
      ombBits +
      ` soul=${config.systemPromptFile}`,
  );
  const backend = await createBackend(config);
  await startBot(config, backend);
}

main().catch((err) => {
  console.error("[bridge] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
