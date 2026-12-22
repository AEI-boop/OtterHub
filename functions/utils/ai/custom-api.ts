import type { StoredAiConfig } from "./config";
import { normalizeChatCompletionsUrl } from "./config";
import { toImageDataUri } from "./image-data";

/**
 * 从 OpenAI 兼容 chat/completions 响应中提取文本。
 * 兼容 content 为字符串或内容块数组（[{type:"text", text:"..."}]）。
 */
export function extractChatCompletionText(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const choices = (data as any).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const content = choices[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .join(" ");
  }
  return "";
}

async function postChatCompletions(
  config: StoredAiConfig,
  body: Record<string, unknown>,
  timeoutMs: number
): Promise<unknown> {
  if (!config.apiUrl) {
    throw new Error("AI API 地址未配置");
  }
  if (!config.model) {
    throw new Error("AI 模型名称未配置");
  }

  const endpoint = normalizeChatCompletionsUrl(config.apiUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (config.apiKey) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: config.model, ...body }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`AI API 返回 ${res.status}: ${text.slice(0, 200)}`);
    }

    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用用户配置的 OpenAI 兼容视觉接口生成图片描述。
 */
export async function analyzeImageWithCustomApi(
  config: StoredAiConfig,
  imageBuffer: ArrayBuffer,
  mimeType: string,
  prompt: string,
  maxTokens: number
): Promise<string> {
  const data = await postChatCompletions(
    config,
    {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            {
              type: "image_url",
              image_url: { url: toImageDataUri(imageBuffer, mimeType) },
            },
          ],
        },
      ],
      max_tokens: maxTokens,
      temperature: 0.2,
      stream: false,
    },
    45000
  );

  return extractChatCompletionText(data);
}

/**
 * 测试自定义接口连通性：发送一个最小的文本请求。
 */
export async function testCustomAiConnection(
  config: StoredAiConfig
): Promise<void> {
  const data = await postChatCompletions(
    config,
    {
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      stream: false,
    },
    15000
  );

  if (!data || typeof data !== "object") {
    throw new Error("AI API 返回为空");
  }
}
