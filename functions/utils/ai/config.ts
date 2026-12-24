import type { AiProvider, AiSettingsView, AiThinkingMode } from "@shared/types";
import { CF } from "types";
import { isValidUrl } from "@utils/proxy/url-guard";

export interface StoredAiConfig {
  provider: AiProvider;
  apiUrl?: string;
  model?: string;
  apiKey?: string;
  thinkingMode?: AiThinkingMode;
}

export const AI_THINKING_MODES: readonly AiThinkingMode[] = [
  "default",
  "low",
  "off",
];

export function parseThinkingMode(value: unknown): AiThinkingMode | undefined {
  return typeof value === "string" &&
    (AI_THINKING_MODES as readonly string[]).includes(value)
    ? (value as AiThinkingMode)
    : undefined;
}

export type ThinkingPayload = Record<string, unknown>;

/**
 * Build provider-specific reasoning control fields. There is no single
 * OpenAI-compatible standard: DeepSeek/Qwen use enable_thinking, OpenAI uses
 * reasoning_effort, Anthropic-style relays use thinking.type.
 * Returns [] when no extra parameter should be sent.
 */
export function buildThinkingPayload(
  mode: AiThinkingMode | undefined
): ThinkingPayload[] {
  if (mode === "low") {
    // enable_thinking=false means disabled on DeepSeek/Qwen APIs, not low.
    return [{ reasoning_effort: "low" }];
  }
  if (mode === "off") {
    return [
      {
        enable_thinking: false,
        reasoning_effort: "none",
        thinking: { type: "disabled" },
      },
    ];
  }
  return [];
}

type KVReader = {
  get(key: string): Promise<unknown>;
};

/**
 * 从 KV 读取 AI 接口配置。缺失或损坏时回退到 Workers AI（默认内置提供方）。
 */
export async function getStoredAiConfig(kv: KVReader): Promise<StoredAiConfig> {
  try {
    const raw = await kv.get(CF.AI_CONFIG_KEY);
    if (typeof raw !== "string" || !raw) {
      return { provider: "workers-ai" };
    }
    const parsed = JSON.parse(raw) as Partial<StoredAiConfig>;
    return {
      provider:
        parsed.provider === "openai-compatible"
          ? "openai-compatible"
          : "workers-ai",
      apiUrl:
        typeof parsed.apiUrl === "string" && parsed.apiUrl
          ? parsed.apiUrl
          : undefined,
      model:
        typeof parsed.model === "string" && parsed.model
          ? parsed.model
          : undefined,
      apiKey:
        typeof parsed.apiKey === "string" && parsed.apiKey
          ? parsed.apiKey
          : undefined,
      thinkingMode: parseThinkingMode(parsed.thinkingMode),
    };
  } catch {
    return { provider: "workers-ai" };
  }
}

/**
 * 对外视图：绝不包含 API Key 明文，只暴露 hasApiKey。
 */
export function toAiSettingsView(config: StoredAiConfig): AiSettingsView {
  return {
    provider: config.provider,
    apiUrl: config.apiUrl,
    model: config.model,
    thinkingMode: config.thinkingMode,
    hasApiKey: Boolean(config.apiKey),
  };
}

/** AI requests may carry API keys and private images; require public HTTPS URLs. */
export function isValidAiApiUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      isValidUrl(rawUrl)
    );
  } catch {
    return false;
  }
}

/**
 * 将用户填写的 OpenAI 兼容地址规范化为 chat/completions 端点。
 * 支持传入基础地址（如 https://api.openai.com/v1）或完整端点。
 */
export function normalizeChatCompletionsUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  const path = url.pathname.replace(/\/+$/, "");
  if (!/\/chat\/completions$/.test(path)) {
    url.pathname = `${path}/chat/completions`;
  }
  return url.toString();
}
