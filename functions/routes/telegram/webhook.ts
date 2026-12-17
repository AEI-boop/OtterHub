import { Hono } from "hono";
import {
  FileMetadata,
  FileTag,
  GeneralSettings,
  MAX_CHUNK_SIZE,
} from "@shared/types";
import type { Env } from "../../types/hono";
import { CF } from "../../types";
import { authMiddleware } from "../../middleware/auth";
import { buildKeyId } from "@utils/file";
import { kvGetJSON } from "@utils/kv";
import { fitMetadataToKvLimit } from "@utils/metadata-guard";
import { normalizeUploadTags } from "@utils/upload-tags";
import { fail, ok } from "@utils/response";
import {
  buildTgApiUrl,
  buildTelegramDirectLink,
  getTelegramFileFromMessage,
  sendTelegramUploadNotice,
} from "@utils/db-adapter/tg-tools";

const TG_RECENT_EVENTS_KEY = "oh_tg_webhook_recent";
const MAX_RECENT_EVENTS = 10;

type TelegramSyncEvent = {
  at: number;
  status: "imported" | "duplicate" | "too-large" | "unauthorized";
  fileName?: string;
  fileSize?: number;
  chatId?: string;
  reason?: string;
};

function parseAllowedChatIds(env: Env): Set<string> {
  const explicit = env.TG_ALLOWED_CHAT_IDS?.trim();
  if (!explicit) {
    return new Set();
  }
  const ids = explicit
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const defaultChatId = env.TG_CHAT_ID?.trim();
  if (defaultChatId) {
    ids.push(defaultChatId);
  }
  return new Set(ids);
}

async function recordSyncEvent(
  kv: Env["oh_file_url"],
  event: TelegramSyncEvent
): Promise<void> {
  try {
    const list = await kvGetJSON<TelegramSyncEvent[]>(
      kv,
      TG_RECENT_EVENTS_KEY,
      []
    );
    const next = [event, ...(Array.isArray(list) ? list : [])].slice(
      0,
      MAX_RECENT_EVENTS
    );
    await kv.put(TG_RECENT_EVENTS_KEY, JSON.stringify(next));
  } catch (error) {
    console.warn("[TelegramWebhook] Failed to save recent sync event:", error);
  }
}

export const telegramWebhookRoutes = new Hono<{ Bindings: Env }>();

telegramWebhookRoutes.use("/webhook/setup", authMiddleware);
telegramWebhookRoutes.use("/webhook/info", authMiddleware);

/**
 * Telegram webhook 健康检查入口。
 */
telegramWebhookRoutes.get("/webhook", async (c) => {
  return ok(c, {
    ready: true,
    endpoint: new URL(c.req.url).pathname,
  });
});

/**
 * 接收 Telegram message/channel_post 并将媒体 file_id 注册到 OtterHub KV。
 */
telegramWebhookRoutes.post("/webhook", async (c) => {
  if (!c.env.TG_BOT_TOKEN) {
    return fail(c, "TG_BOT_TOKEN is not configured", 500);
  }

  const expectedSecret = c.env.TG_WEBHOOK_SECRET;
  if (expectedSecret) {
    const headerSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token") || "";
    if (headerSecret !== expectedSecret) {
      return fail(c, "Invalid webhook secret", 401);
    }
  }

  const update = await c.req.json().catch(() => null);
  if (!update) {
    return fail(c, "Invalid JSON body", 400);
  }

  const message = update?.message || update?.channel_post;
  if (!message) {
    return ok(c, { ignored: "no-message" });
  }

  const chatId = message?.chat?.id;
  const chatIdStr =
    chatId !== undefined && chatId !== null ? String(chatId) : "";
  const allowedChatIds = parseAllowedChatIds(c.env);
  if (
    allowedChatIds.size > 0 &&
    (!chatIdStr || !allowedChatIds.has(chatIdStr))
  ) {
    await recordSyncEvent(c.env.oh_file_url, {
      at: Date.now(),
      status: "unauthorized",
      chatId: chatIdStr || undefined,
      reason: "Chat ID not in allowed list",
    });
    return ok(c, { ignored: "unauthorized-chat" });
  }

  const media = getTelegramFileFromMessage(message);
  if (!media) {
    return ok(c, { ignored: "message-without-file" });
  }

  const key = buildKeyId(media.fileType, media.fileId, media.ext);
  const origin = new URL(c.req.url).origin;
  const directLink = buildTelegramDirectLink(origin, key);
  const shouldNotify = Boolean(chatId);

  if (media.fileSize > MAX_CHUNK_SIZE) {
    // 文件超过 20MB，无法通过 Telegram 频道导入
    // 记录同步事件供设置页排查，避免在群里刷屏
    await recordSyncEvent(c.env.oh_file_url, {
      at: Date.now(),
      status: "too-large",
      fileName: media.fileName,
      fileSize: media.fileSize,
      chatId: chatIdStr || undefined,
      reason: `超过 Telegram Bot API 20MB 下载上限，请改用网页分片上传`,
    });
    return ok(c, {
      ignored: "file-too-large",
      key,
      maxSize: MAX_CHUNK_SIZE,
    });
  }

  const existing = await c.env.oh_file_url.getWithMetadata<FileMetadata>(key);
  if (existing.metadata) {
    await recordSyncEvent(c.env.oh_file_url, {
      at: Date.now(),
      status: "duplicate",
      fileName: media.fileName,
      fileSize: media.fileSize,
      chatId: chatIdStr || undefined,
    });
    if (shouldNotify) {
      const noticeResult = await sendTelegramUploadNotice(c.env.TG_BOT_TOKEN, {
        chatId,
        replyToMessageId: message.message_id,
        directLink,
        fileId: media.fileId,
        messageId: media.messageId || message.message_id,
        fileName: media.fileName,
        fileSize: media.fileSize,
        text: `[OtterHub]\n文件已存在：${directLink}`,
      });

      if (!noticeResult.ok && !noticeResult.skipped) {
        console.warn(
          "[TelegramWebhook] Duplicate notice failed:",
          noticeResult.data?.description ||
            noticeResult.error ||
            "unknown error"
        );
      }
    }

    return ok(c, {
      key,
      url: directLink,
      existed: true,
    });
  }

  // 读取全局设置，沿用默认上传标签与「TG 导入默认私有」策略
  let defaultUploadTags: FileTag[] = [];
  let tgImportPrivate = true;
  try {
    const settings = await kvGetJSON<Partial<GeneralSettings>>(
      c.env.oh_file_url,
      CF.SETTINGS_KEY,
      {}
    );
    if (Array.isArray(settings.defaultUploadTags)) {
      defaultUploadTags = settings.defaultUploadTags;
    }
    tgImportPrivate = settings.tgImportPrivate !== false;
  } catch (error) {
    console.warn("[TelegramWebhook] Failed to read general settings:", error);
  }

  const mergedTags = normalizeUploadTags([
    ...defaultUploadTags,
    ...(tgImportPrivate ? [FileTag.Private] : []),
  ]);

  const metadata = fitMetadataToKvLimit({
    fileName: media.fileName,
    fileSize: media.fileSize,
    uploadedAt: Date.now(),
    liked: false,
    ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
    thumbUrl: media.previewFileId
      ? `/file/${media.previewFileId}/thumb?fileKey=${encodeURIComponent(key)}`
      : undefined,
  });

  await c.env.oh_file_url.put(key, "", { metadata });
  await recordSyncEvent(c.env.oh_file_url, {
    at: Date.now(),
    status: "imported",
    fileName: metadata.fileName,
    fileSize: metadata.fileSize,
    chatId: chatIdStr || undefined,
  });

  if (shouldNotify) {
    const isPrivate = mergedTags.includes(FileTag.Private);
    const noticeResult = await sendTelegramUploadNotice(c.env.TG_BOT_TOKEN, {
      chatId,
      replyToMessageId: message.message_id,
      directLink,
      fileId: media.fileId,
      messageId: media.messageId || message.message_id,
      fileName: media.fileName,
      fileSize: media.fileSize,
      ...(isPrivate
        ? {
            text: `[OtterHub] 已私有收录（需登录访问）\n文件：${metadata.fileName}\n链接：${directLink}`,
          }
        : {}),
    });

    if (!noticeResult.ok && !noticeResult.skipped) {
      console.warn(
        "[TelegramWebhook] Upload notice failed:",
        noticeResult.data?.description || noticeResult.error || "unknown error"
      );
    }
  }

  return ok(c, {
    key,
    url: directLink,
  });
});

/**
 * 查询当前 Telegram webhook 绑定状态。
 */
telegramWebhookRoutes.get("/webhook/info", async (c) => {
  const recentEvents = await kvGetJSON<TelegramSyncEvent[]>(
    c.env.oh_file_url,
    TG_RECENT_EVENTS_KEY,
    []
  ).catch(() => []);
  const allowedChatCount = parseAllowedChatIds(c.env).size;

  if (!c.env.TG_BOT_TOKEN) {
    return ok(c, {
      configured: false,
      reason: "missing-token",
      allowedChatCount,
      recentEvents,
    });
  }

  const result = await callTelegramApi(c.env.TG_BOT_TOKEN, "getWebhookInfo");
  if (!result.ok) {
    return fail(
      c,
      result.description || "Failed to get Telegram webhook info",
      502
    );
  }

  return ok(c, {
    configured: Boolean(result.result?.url),
    url: result.result?.url || "",
    pendingUpdateCount: result.result?.pending_update_count ?? 0,
    lastErrorMessage: result.result?.last_error_message,
    allowedChatCount,
    recentEvents,
  });
});

/**
 * 使用后端环境变量配置 Telegram webhook。
 */
telegramWebhookRoutes.post("/webhook/setup", async (c) => {
  if (!c.env.TG_BOT_TOKEN) {
    return fail(c, "TG_BOT_TOKEN is not configured", 500);
  }
  if (!c.env.TG_WEBHOOK_SECRET) {
    return fail(c, "TG_WEBHOOK_SECRET is not configured", 400);
  }

  const webhookUrl = buildTelegramWebhookUrl(new URL(c.req.url).origin);
  const result = await callTelegramApi(c.env.TG_BOT_TOKEN, "setWebhook", {
    url: webhookUrl,
    secret_token: c.env.TG_WEBHOOK_SECRET,
    allowed_updates: ["message", "channel_post"],
  });

  if (!result.ok) {
    return fail(c, result.description || "Failed to set Telegram webhook", 502);
  }

  return ok(c, {
    webhookUrl,
    telegramResult: result,
  });
});

/**
 * 调用 Telegram Bot API 并返回解析后的 JSON。
 */
async function callTelegramApi(
  botToken: string,
  method: string,
  payload?: Record<string, unknown>
): Promise<any> {
  const response = await fetch(buildTgApiUrl(botToken, method), {
    method: payload ? "POST" : "GET",
    headers: payload ? { "Content-Type": "application/json" } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return {
    ...data,
    ok: response.ok && data?.ok === true,
  };
}

/**
 * 生成当前部署可访问的 Telegram webhook URL。
 */
function buildTelegramWebhookUrl(origin: string): string {
  const base = origin.replace(/\/+$/, "");
  return `${base}/telegram/webhook`;
}
