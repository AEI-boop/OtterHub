import type { StoredAiConfig } from "./config";
import {
  isValidAiApiUrl,
  normalizeChatCompletionsUrl,
  buildThinkingPayload,
} from "./config";
import { toImageDataUri } from "./image-data";
import { fetchWithValidatedRedirects, readTextLimited } from "./fetch-safe";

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

/** finish_reason for both OpenAI chat/completions and Workers AI chat shapes. */
export function getFinishReason(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const record = data as Record<string, any>;
  const choice = Array.isArray(record.choices) ? record.choices[0] : undefined;
  return choice?.finish_reason ?? record.finish_reason;
}

/**
 * Provider-specific reasoning controls. There is no single OpenAI-compatible
 * standard: DeepSeek/Qwen use enable_thinking, Gemini/OpenAI use reasoning_effort,
 * Anthropic-style relays use thinking.type. "default" sends none of them.
 */
export function applyThinkingMode(
  body: Record<string, unknown>,
  mode: string | undefined
): Record<string, unknown> {
  const extras = buildThinkingPayload(mode as any);
  return extras.length ? { ...body, ...extras[0] } : body;
}

/**
 * 在错误文本中抹掉 API Key，避免上游异常回显导致密钥泄露到前端或日志。
 */
function redactSecret(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("***");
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let thinkingFallbackUsed = false;
  const send = (payload: Record<string, unknown>, includeThinkingMode = true) =>
    fetchWithValidatedRedirects(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify(
          includeThinkingMode
            ? applyThinkingMode(
                { model: config.model, ...payload },
                config.thinkingMode
              )
            : { model: config.model, ...payload }
        ),
      },
      controller.signal,
      isValidAiApiUrl
    );

  try {
    let res = await send(body);
    let text = await readTextLimited(res);

    // 只在标准“参数不支持”400 错误时换字段重试，避免任意 4xx 造成重复付费调用。
    // Some providers reject enable_thinking/thinking fields entirely (400 unsupported).
    if (
      !thinkingFallbackUsed &&
      res.status === 400 &&
      /(enable_thinking|reasoning_effort|thinking|max_tokens)/i.test(text) &&
      /(unsupported|not supported|unknown|unrecognized|invalid)/i.test(text) &&
      config.thinkingMode &&
      config.thinkingMode !== "default"
    ) {
      if (/(enable_thinking|reasoning_effort|thinking)/i.test(text)) {
        throw new Error("AI 服务不支持所选思考档位，请改用默认模式或更换模型");
      }
      thinkingFallbackUsed = true;
      const fallbackBody: Record<string, unknown> = { ...body };
      delete fallbackBody.enable_thinking;
      delete fallbackBody.reasoning_effort;
      delete fallbackBody.thinking;
      res = await send(fallbackBody, false);
      text = await readTextLimited(res);
    }

    const maxTokenParamUnsupported =
      res.status === 400 &&
      /max_tokens/i.test(text) &&
      /(not supported|unsupported|unknown|unrecognized|use .*max_completion_tokens)/i.test(
        text
      );
    if (maxTokenParamUnsupported && "max_tokens" in body) {
      const { max_tokens, ...rest } = body;
      res = await send({ ...rest, max_completion_tokens: max_tokens });
      text = await readTextLimited(res);
    }

    if (!res.ok) {
      const safeText = redactSecret(text, config.apiKey).slice(0, 200);
      const summary = /<!doctype\s+html|<html[\s>]/i.test(safeText)
        ? `AI 服务返回 ${res.status}（网关错误页）`
        : `AI API 返回 ${res.status}: ${safeText}`;
      throw new Error(summary);
    }

    try {
      return JSON.parse(text);
    } catch {
      throw new Error("AI API 返回了非 JSON 响应");
    }
  } catch (err: any) {
    if (err?.name === "AbortError") {
      throw new Error("AI API 请求超时");
    }
    throw err;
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
    applyThinkingMode(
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
      config.thinkingMode
    ),
    60000
  );

  const text = extractChatCompletionText(data);
  if (!text.trim()) {
    const reason = getFinishReason(data);
    if (reason === "length" || reason === "max_tokens") {
      throw new Error(
        "AI 模型的 token 额度在输出描述前用完了（推理模型会先消耗思考 token）；请增大 max_tokens、降低推理强度，或更换视觉模型"
      );
    }
  }
  return text;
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
