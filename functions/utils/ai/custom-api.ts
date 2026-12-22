import { isValidUrl } from "@utils/proxy/url-guard";
import type { StoredAiConfig } from "./config";
import { normalizeChatCompletionsUrl } from "./config";
import { toImageDataUri } from "./image-data";

const MAX_AI_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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

/**
 * 在错误文本中抹掉 API Key，避免上游异常回显导致密钥泄露到前端或日志。
 */
function redactSecret(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("***");
}

/**
 * 发送请求并手动处理重定向：每一跳都重新做 URL 校验，防止公网地址 302 到内网。
 */
async function fetchWithValidatedRedirects(
  endpoint: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = endpoint;
    for (let hop = 0; hop <= MAX_AI_REDIRECTS; hop++) {
      const res = await fetch(currentUrl, {
        ...init,
        redirect: "manual",
        signal: controller.signal,
      });

      if (!REDIRECT_STATUSES.has(res.status)) {
        return res;
      }

      const location = res.headers.get("Location");
      if (!location) {
        return res;
      }

      const nextUrl = new URL(location, currentUrl).toString();
      void res.body?.cancel().catch(() => undefined);
      if (!isValidUrl(nextUrl)) {
        throw new Error("AI API 重定向到不合法或内网地址");
      }
      currentUrl = nextUrl;
    }

    throw new Error("AI API 重定向次数过多");
  } catch (err: any) {
    if (err?.name === "AbortError") {
      throw new Error("AI API 请求超时");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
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
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const send = (payload: Record<string, unknown>) =>
    fetchWithValidatedRedirects(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: config.model, ...payload }),
      },
      timeoutMs
    );

  let res = await send(body);
  let text = await res.text();

  // 新版 OpenAI 模型不接受 max_tokens，改为 max_completion_tokens 重试一次
  if (
    !res.ok &&
    res.status >= 400 &&
    res.status < 500 &&
    /max_tokens/i.test(text) &&
    "max_tokens" in body
  ) {
    const { max_tokens, ...rest } = body;
    res = await send({ ...rest, max_completion_tokens: max_tokens });
    text = await res.text();
  }

  if (!res.ok) {
    const safeText = redactSecret(text, config.apiKey).slice(0, 200);
    throw new Error(`AI API 返回 ${res.status}: ${safeText}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error("AI API 返回了非 JSON 响应");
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
