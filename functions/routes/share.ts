import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { fail, ok } from "@utils/response";
import { DBAdapterFactory } from "@utils/db-adapter";
import type { Env, KVNamespace } from "../types/hono";
import { getFileTypeByName } from "@utils/file";
import {
  BundleFileInfo,
  MAX_FILES_IN_BUNDLE,
  ShareData,
  SingleShareData,
  BundleShareData,
  ShareListItem,
} from "@shared/types";
import { authMiddleware } from "middleware/auth";
import {
  createZipDownloadResponse,
  sanitizeArchiveName,
} from "@utils/zip-download";
import { getShareExpirationTtl, isShareExpired } from "@utils/share-expiry";

const app = new Hono<{ Bindings: Env }>();

const shareKeyPrefix = "share:";

// --- Helpers ---

/**
 * F1：分享密码哈希（SHA-256 hex）。
 * 明文密码仅在创建请求中短暂存在，KV 只存哈希。
 */
async function hashSharePassword(password: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(password)
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * F1：验证分享访问密码。
 * 有 passwordHash 的分享必须携带匹配密码（query 或 header）。
 * 常数时间比较防时序侧信道。
 */
async function verifySharePassword(
  shareData: ShareData,
  c: {
    req: {
      query: (name: string) => string | undefined;
      header: (name: string) => string | undefined;
    };
  }
): Promise<boolean> {
  if (!shareData.passwordHash) return true; // 无密码分享

  const supplied = c.req.query("pw") || c.req.header("X-Share-Password") || "";
  if (!supplied) return false;

  const suppliedHash = await hashSharePassword(supplied);
  if (suppliedHash.length !== shareData.passwordHash.length) return false;

  // 常数时间比较
  let diff = 0;
  for (let i = 0; i < suppliedHash.length; i++) {
    diff |= suppliedHash.charCodeAt(i) ^ shareData.passwordHash.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 计算打包分享的总文件大小
 */
function calcBundleTotalSize(files: BundleFileInfo[]): number {
  return files.reduce((sum, f) => sum + f.size, 0);
}

/**
 * 安全地从 KV 获取并解析 JSON 数据
 */
async function getKVData<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * 分享访问统计：累加访问次数并记录最近访问时间。
 * - 覆盖写入时必须复用原分享的剩余有效期，否则会把临时分享写成永久有效。
 * - 统计写入失败不影响分享访问本身。
 */
async function recordShareVisit(
  kv: KVNamespace,
  shareKey: string,
  shareData: ShareData
): Promise<void> {
  try {
    const now = Date.now();
    if (isShareExpired(shareData.expiresAt, now)) return;
    // Workers KV requires expirationTtl >= 60s. Skip statistics close to expiry
    // instead of resetting the link to a later minimum TTL.
    const ttl = getShareExpirationTtl(shareData.expiresAt, now);
    if (ttl === null) return;

    const next: ShareData = {
      ...shareData,
      visits: (shareData.visits ?? 0) + 1,
      lastAccessedAt: now,
    };
    await kv.put(shareKey, JSON.stringify(next), {
      expirationTtl: ttl,
    });
  } catch (error) {
    console.warn("[Share] Failed to record visit:", error);
  }
}

// --- Routes ---

// Schema for creating a share link
const createShareSchema = z.object({
  type: z.enum(["single", "bundle"]).default("single"),
  fileKey: z.string().optional(), // single 模式
  fileKeys: z.array(z.string()).optional(), // bundle 模式
  bundleName: z.string().optional(), // bundle 模式下用户自定义名称
  expireIn: z.number().int().min(60).optional(), // KV expirationTtl 最小 60 秒；undefined 表示永久
  password: z.string().min(1).max(64).optional(), // F1：访问密码（可选）
});

// 1. Create Share Link (Protected)
app.post(
  "/create",
  authMiddleware,
  zValidator("json", createShareSchema),
  async (c) => {
    const { type, fileKey, fileKeys, bundleName, expireIn, password } =
      c.req.valid("json");
    const kv = c.env.oh_file_url;
    const db = DBAdapterFactory.getAdapter(c.env);

    const shareId = crypto.randomUUID();
    const shareKey = `${shareKeyPrefix}${shareId}`;
    const now = Date.now();
    const expiresAt =
      expireIn && expireIn > 0 ? now + expireIn * 1000 : undefined;

    // F1：密码只存 SHA-256 哈希，明文不落 KV
    const passwordHash = password
      ? await hashSharePassword(password)
      : undefined;

    // 单文件分享
    if (type === "single") {
      if (!fileKey) {
        return fail(c, "fileKey is required for single share", 400);
      }

      const file = await db.getFileMetadataWithValue?.(fileKey);
      if (!file?.metadata) return fail(c, "File not found", 404);

      const shareData: SingleShareData = {
        type: "single",
        fileKey,
        createdAt: now,
        fileName: file.metadata.fileName,
        fileSize: file.metadata.fileSize,
        expiresAt,
        passwordHash,
      };

      await kv.put(shareKey, JSON.stringify(shareData), {
        expirationTtl: expireIn && expireIn > 0 ? expireIn : undefined,
      });

      return ok(c, { token: shareId });
    }

    // 打包分享
    if (!fileKeys || fileKeys.length === 0) {
      return fail(c, "fileKeys is required for bundle share", 400);
    }

    const files: BundleFileInfo[] = [];
    for (const key of fileKeys) {
      const file = await db.getFileMetadataWithValue?.(key);
      if (file?.metadata) {
        files.push({
          key,
          name: file.metadata.fileName,
          size: file.metadata.fileSize,
          mimeType: getFileTypeByName(file.metadata.fileName),
        });
      }
    }

    if (files.length === 0) {
      return fail(c, "No valid files found", 404);
    }

    // 计算总大小（bundleName 由用户输入，未输入时为 undefined）
    const totalSize = calcBundleTotalSize(files);

    const shareData: BundleShareData = {
      type: "bundle",
      fileKeys: files.map((f) => f.key),
      files,
      bundleName,
      totalSize,
      createdAt: now,
      expiresAt,
      passwordHash,
    };

    await kv.put(shareKey, JSON.stringify(shareData), {
      expirationTtl: expireIn && expireIn > 0 ? expireIn : undefined,
    });

    return ok(c, { token: shareId, fileCount: files.length });
  }
);

// 2. List Shares (Protected)
app.get("/list", authMiddleware, async (c) => {
  const kv = c.env.oh_file_url;
  const list = await kv.list({ prefix: shareKeyPrefix });

  const shares: ShareListItem[] = [];
  if (list && list.keys) {
    // 并行读取分享数据，避免分享数量增长后串行 KV 往返造成线性延迟
    const entries = await Promise.all(
      list.keys.map(async (key: { name: string }) => ({
        key,
        data: await getKVData<ShareData>(kv, key.name),
      }))
    );
    for (const { key, data } of entries) {
      if (data) {
        if (isShareExpired(data.expiresAt, Date.now())) continue;
        const token = key.name.replace(shareKeyPrefix, "");
        if (data.type === "bundle") {
          shares.push({
            token,
            type: "bundle",
            files: data.files,
            bundleName: data.bundleName,
            totalSize: data.totalSize,
            createdAt: data.createdAt,
            expiresAt: data.expiresAt,
            visits: data.visits ?? 0,
            lastAccessedAt: data.lastAccessedAt,
          });
        } else {
          shares.push({
            token,
            type: "single",
            fileKey: data.fileKey,
            fileName: data.fileName,
            fileSize: data.fileSize,
            createdAt: data.createdAt,
            expiresAt: data.expiresAt,
            visits: data.visits ?? 0,
            lastAccessedAt: data.lastAccessedAt,
          });
        }
      }
    }
  }

  // Sort by createdAt desc
  shares.sort((a, b) => b.createdAt - a.createdAt);

  return ok(c, shares);
});

// 3. Revoke Share (Protected)
app.delete("/revoke/:token", authMiddleware, async (c) => {
  const shareToken = c.req.param("token");
  const kv = c.env.oh_file_url;
  await kv.delete(`${shareKeyPrefix}${shareToken}`);

  return ok(c, { success: true });
});

// 4. Get Share Metadata (Public)
app.get("/:token/meta", async (c) => {
  const token = c.req.param("token");
  const kv = c.env.oh_file_url;
  const shareKey = `${shareKeyPrefix}${token}`;

  const shareData = await getKVData<ShareData>(kv, shareKey);
  if (!shareData || isShareExpired(shareData.expiresAt, Date.now())) {
    return fail(c, "Link expired or invalid", 404);
  }

  // F1：密码验证。未带密码时仅返回 hasPassword 标记（前端据此渲染密码输入框）
  if (!(await verifySharePassword(shareData, c))) {
    const isMissingPassword = !(
      c.req.query("pw") || c.req.header("X-Share-Password")
    );
    if (isMissingPassword) {
      return ok(c, { hasPassword: true });
    }
    return fail(c, "Invalid share password", 401);
  }

  // 打包分享
  if (shareData.type === "bundle") {
    await recordShareVisit(kv, shareKey, shareData);
    return ok(c, {
      type: "bundle",
      files: shareData.files,
      bundleName: shareData.bundleName,
      totalSize: shareData.totalSize,
      createdAt: shareData.createdAt,
      expiresAt: shareData.expiresAt,
    });
  }

  // 单文件分享
  const db = DBAdapterFactory.getAdapter(c.env);
  const file = await db.getFileMetadataWithValue?.(shareData.fileKey);
  const fileType = getFileTypeByName(file?.metadata.fileName || "");

  if (!file) return fail(c, "File not found", 404);

  await recordShareVisit(kv, shareKey, shareData);

  return ok(c, {
    type: "single",
    fileName: file.metadata.fileName,
    fileSize: file.metadata.fileSize,
    mimeType: fileType,
    createdAt: shareData.createdAt,
    expiresAt: shareData.expiresAt,
  });
});

// 5. Get Raw File (Public)
// 支持 ?file={fileKey} 参数用于打包分享下载单个文件
app.get("/:token/raw", async (c) => {
  const token = c.req.param("token");
  const fileKey = c.req.query("file"); // 打包分享时指定文件
  const kv = c.env.oh_file_url;
  const shareKey = `${shareKeyPrefix}${token}`;

  const shareData = await getKVData<ShareData>(kv, shareKey);
  if (!shareData || isShareExpired(shareData.expiresAt, Date.now())) {
    return fail(c, "Link expired or invalid", 404);
  }

  // F1：密码门
  if (!(await verifySharePassword(shareData, c))) {
    return fail(c, "Invalid or missing share password", 401);
  }

  const db = DBAdapterFactory.getAdapter(c.env);

  // 打包分享
  if (shareData.type === "bundle") {
    if (!fileKey) {
      return fail(c, "file parameter is required for bundle share", 400);
    }

    // 验证文件是否在分享列表中
    const fileInfo = shareData.files.find((f) => f.key === fileKey);
    if (!fileInfo) {
      return fail(c, "File not in this share", 404);
    }

    const resp = await db.get(fileKey, c.req.raw);

    return resp;
  }

  // 单文件分享
  const resp = await db.get(shareData.fileKey, c.req.raw);

  return resp;
});

// 6. Download All Files as ZIP (Public)
app.get("/:token/download-all", async (c) => {
  const token = c.req.param("token");
  const kv = c.env.oh_file_url;
  const shareKey = `${shareKeyPrefix}${token}`;

  const shareData = await getKVData<ShareData>(kv, shareKey);
  if (!shareData || isShareExpired(shareData.expiresAt, Date.now())) {
    return fail(c, "Link expired or invalid", 404);
  }

  // F1：密码门
  if (!(await verifySharePassword(shareData, c))) {
    return fail(c, "Invalid or missing share password", 401);
  }

  // 只支持打包分享
  if (shareData.type !== "bundle") {
    return fail(c, "This endpoint only supports bundle share", 400);
  }

  // 文件数量限制检查
  if (shareData.files.length > MAX_FILES_IN_BUNDLE) {
    return fail(
      c,
      `Too many files (${shareData.files.length}). Maximum allowed: ${MAX_FILES_IN_BUNDLE}. Please download files individually.`,
      413
    );
  }

  const db = DBAdapterFactory.getAdapter(c.env);

  // 使用用户自定义名称或默认名称
  const zipName = shareData.bundleName || `share-${token.slice(0, 8)}`;
  return createZipDownloadResponse(
    shareData.files,
    db,
    c.req.url,
    sanitizeArchiveName(zipName)
  );
});

export const shareRoutes = app;
