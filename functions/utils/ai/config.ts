import type { AiProvider, AiSettingsView } from "@shared/types";
import { CF } from "types";
import { isValidUrl } from "@utils/proxy/url-guard";

export interface StoredAiConfig {
  provider: AiProvider;
  apiUrl?: string;
  model?: string;
  apiKey?: string;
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
