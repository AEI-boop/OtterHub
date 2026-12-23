import { FileMetadata, MAX_DESC_LENGTH } from "@shared/types";
import { buildTgFileUrl, getTgFilePath } from "@utils/db-adapter/tg-tools";
import { fitMetadataToKvLimit } from "@utils/metadata-guard";
import { getStoredAiConfig } from "./config";
import { analyzeImageWithCustomApi } from "./custom-api";
import { toImageDataUri } from "./image-data";

export { toImageDataUri } from "./image-data";

type WorkersAI = {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
};

type AIEnv = {
  AI?: WorkersAI;
  TG_BOT_TOKEN?: string;
  TG_CHAT_ID?: string;
};

type KVWithMetadata = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown, opts?: unknown): Promise<void>;
  getWithMetadata<T = unknown>(
    key: string
  ): Promise<{ value: unknown; metadata: T | null }>;
};

type AIImageSource = {
  previewFileId?: string | null;
  tgFileId?: string | null; // 用于兜底的原图 ID
};

const SUPPORTED_IMAGE_PREFIXES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
];
const AI_INPUT_MAX_BYTES = 2 * 1024 * 1024; // 仅用于内存文件的兜底限制

// Mistral Small 3.1 vision 在当前 Workers AI 绑定下约 1-2 秒返回描述；
// 之前的 Moondream 3.1 在此部署返回空对象，导致 502 空结果。
export const AI_MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";
export const AI_MAX_TOKENS = 256;

export const AI_OUTPUT_PROMPT =
  "Return precise, comma-separated image tags. " +
  "Priority: subject > action > style > scene. " +
  "No generic words, no duplicates, no sentences. Only pure keywords.";

/**
 * 构造 Workers AI 视觉模型 chat/completions 请求参数。
 */
export function buildImageAnalysisInputs(
  buffer: ArrayBuffer,
  mimeType = "image/jpeg"
): Record<string, unknown> {
  return {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: AI_OUTPUT_PROMPT },
          {
            type: "image_url",
            image_url: { url: toImageDataUri(buffer, mimeType) },
          },
        ],
      },
    ],
    max_tokens: AI_MAX_TOKENS,
  };
}

export function isSupportedImage(
  mimeType?: string | null,
  fileName?: string
): boolean {
  if (mimeType)
    return SUPPORTED_IMAGE_PREFIXES.some((p) => mimeType.startsWith(p));
  if (fileName) {
    const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
    return ["jpg", "jpeg", "png", "webp", "gif"].includes(ext);
  }
  return false;
}

export function extractImageDesc(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    const choices = record.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const content = (choices[0] as any)?.message?.content;
      if (typeof content === "string" && content.trim()) return content;
      if (Array.isArray(content)) {
        const joined = content
          .map((part: any) =>
            typeof part === "string"
              ? part
              : typeof part?.text === "string"
                ? part.text
                : ""
          )
          .join(" ");
        if (joined.trim()) return joined;
      }
    }
    for (const field of [
      "answer",
      "caption",
      "response",
      "description",
      "text",
    ]) {
      const text = record[field];
      if (typeof text === "string" && text.trim()) return text;
    }
    if (record.result && record.result !== result)
      return extractImageDesc(record.result);
  }
  return "";
}

export function normalizeDesc(desc: string): string {
  const parsedTags = desc
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5,\s-]/g, "") // 仅保留字母数字、中文、逗号、空格、连字符
    .split(",")
    .map((tag) => tag.trim().slice(0, 24)) // 限制单个 tag 长度，防止长句污染
    .filter(Boolean); // 过滤空值

  // 使用 Set 去重，再重新拼接并限制总长度
  return Array.from(new Set(parsedTags)).join(", ").slice(0, MAX_DESC_LENGTH);
}

/** Shared provider selection for manual and upload-time image analysis. */
export async function generateImageDescription(
  env: AIEnv,
  kv: { get(key: string): Promise<unknown> },
  buffer: ArrayBuffer,
  mimeType = "image/jpeg"
): Promise<string> {
  const config = await getStoredAiConfig(kv);
  let result: unknown;
  if (config.provider === "openai-compatible") {
    // Do not silently send a private image to another provider on failure.
    result = await analyzeImageWithCustomApi(
      config,
      buffer,
      mimeType,
      AI_OUTPUT_PROMPT,
      AI_MAX_TOKENS
    );
  } else {
    if (!env.AI) throw new Error("当前部署未绑定 Workers AI，请先配置 AI 接口");
    result = await env.AI.run(
      AI_MODEL,
      buildImageAnalysisInputs(buffer, mimeType)
    );
  }
  const desc = normalizeDesc(extractImageDesc(result));
  if (!desc) {
    const record =
      result && typeof result === "object"
        ? (result as Record<string, unknown>)
        : undefined;
    const choice = Array.isArray(record?.choices)
      ? (record?.choices as any[])[0]
      : undefined;
    const reason = record?.finish_reason ?? choice?.finish_reason;
    if (reason === "length" || reason === "max_tokens") {
      throw new Error(
        "AI 输出被 token 上限截断，未生成描述；请重试或更换视觉模型"
      );
    }
    throw new Error("AI 接口未返回有效描述，请确认所选模型支持图片输入");
  }
  return desc;
}

/**
 * 核心优化：利用 CF 边缘节点拉取并实时压缩图片，返回轻量级 ArrayBuffer
 */
export async function fetchResizedImageBuffer(
  botToken: string,
  fileId: string
): Promise<ArrayBuffer | null> {
  const filePath = await getTgFilePath(fileId, botToken);
  if (!filePath) return null;

  const url = buildTgFileUrl(botToken, filePath);

  // 利用 Cloudflare Image Resizing，将压缩计算卸载到边缘节点
  const res = await fetch(url, {
    cf: {
      image: {
        width: 1024,
        height: 1024,
        fit: "scale-down",
        format: "jpeg",
        quality: 75,
      },
    },
  } as RequestInit); // 断言以规避 TS 对 cf 字段的报错

  return res.ok ? res.arrayBuffer() : null;
}

/**
 * 获取用于 AI 分析的图像内存流。优先 CF 压缩网络图，回退小体积本地图。
 */
async function resolveAnalysisBuffer(
  env: AIEnv,
  file: File | Blob,
  source: AIImageSource
): Promise<ArrayBuffer | null> {
  const targetId = source.previewFileId || source.tgFileId;

  // 1. 优先走 Cloudflare Resizing 链路 (无论原图多大，出来的都是小图)
  if (env.TG_BOT_TOKEN && targetId) {
    try {
      const buffer = await fetchResizedImageBuffer(env.TG_BOT_TOKEN, targetId);
      if (buffer) return buffer;
    } catch (err) {
      console.warn(
        "[AI] CF Resize fetch failed, falling back to memory file:",
        err
      );
    }
  }

  // 2. 网络链路失败时，兜底使用当前内存中的 file 对象 (仅限小于 2MB)
  if (file.size <= AI_INPUT_MAX_BYTES) {
    return file.arrayBuffer();
  }

  return null;
}

export async function analyzeImageAndEnrich(
  env: AIEnv,
  kv: KVWithMetadata,
  key: string,
  file: File | Blob,
  source: AIImageSource = {}
): Promise<void> {
  try {
    const buffer = await resolveAnalysisBuffer(env, file, source);
    if (!buffer) {
      console.warn(
        `[AI] Skip enrich: No suitable image buffer resolved for key: ${key}`
      );
      return;
    }

    const desc = await generateImageDescription(
      env,
      kv,
      buffer,
      file.type || "image/jpeg"
    );

    const latest = await kv.getWithMetadata<FileMetadata>(key);
    if (!latest?.metadata) {
      console.warn(`[AI] Skip enrich for missing key: ${key}`);
      return;
    }

    // 仅追加或更新 desc，保留原有的 metadata 和 tags，并确保不超 KV 1024 字节限制
    const updatedMeta = fitMetadataToKvLimit({
      ...latest.metadata,
      desc: desc,
    });

    await kv.put(key, latest.value ?? "", { metadata: updatedMeta });

    // 可选：通知 TG
    // if (env.TG_BOT_TOKEN && env.TG_CHAT_ID) {
    //   const tgUrl = buildTgApiUrl(env.TG_BOT_TOKEN, "sendMessage");
    //   fetch(tgUrl, {
    //     method: "POST",
    //     headers: { "Content-Type": "application/json" },
    //     body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text: `🤖 ${desc}` }),
    //   }).catch(console.warn);
    // }

    console.log(`[AI] Enriched key: ${key}, desc: ${desc.slice(0, 60)}...`);
  } catch (err) {
    console.warn(`[AI] Analysis failed for key: ${key}`, err);
  }
}
