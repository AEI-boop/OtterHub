import { Hono } from "hono";
import { getTgFilePath, buildTgFileUrl } from "@utils/db-adapter/tg-tools";
import {
  getFromCache,
  getTextFromCache,
  putTextToCache,
  putToCache,
} from "@utils/cache";
import { getAuthorizedFileAccess, isRequestAuthorized } from "./access";
import type { Env } from "../../types/hono";
import { fail } from "@utils/response";

export const thumbRoutes = new Hono<{ Bindings: Env }>();

function extractRegisteredThumbId(thumbUrl: string | undefined): string | null {
  if (!thumbUrl) return null;
  const match = /^\/file\/([^/?#]+)\/thumb(?:[?#]|$)/.exec(thumbUrl);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

// 仅保留 Telegram 视频封面图代理路由（含 IDOR 校验与 Cache API 加速）
thumbRoutes.get("/:key/thumb", async (c) => {
  const thumbFileId = c.req.param("key");
  const botToken = c.env.TG_BOT_TOKEN;
  const fileKey = c.req.query("fileKey");
  let isPrivate = true;

  if (fileKey) {
    const access = await getAuthorizedFileAccess(c.env, c.req.raw, fileKey);
    if (access instanceof Response) {
      return access;
    }
    const expectedThumbId = extractRegisteredThumbId(
      access.item.metadata.thumbUrl
    );
    if (!expectedThumbId || expectedThumbId !== thumbFileId) {
      // 防止借任意公开 fileKey 越权读取未关联的私有 Telegram file_id
      const authorized = await isRequestAuthorized(c.env, c.req.raw);
      if (!authorized) {
        return fail(c, "Unauthorized access to thumbnail", 401);
      }
      isPrivate = true;
    } else {
      isPrivate = access.isPrivate;
    }
  } else {
    // 未携带 fileKey 时无法判定主文件是否公开，按 fail-closed 要求登录态
    const authorized = await isRequestAuthorized(c.env, c.req.raw);
    if (!authorized) {
      return fail(c, "Unauthorized access to thumbnail", 401);
    }
  }

  if (!botToken) {
    return fail(c, "TG_BOT_TOKEN not configured", 500);
  }

  try {
    if (!isPrivate) {
      const cached = await getFromCache(c.req.raw);
      if (cached) return cached;
    }

    let filePath = await getTextFromCache("tgpath", thumbFileId).catch(
      () => null
    );
    if (!filePath) {
      filePath = await getTgFilePath(thumbFileId, botToken);
      if (filePath) {
        c.executionCtx.waitUntil(
          putTextToCache("tgpath", thumbFileId, filePath, 3300).catch(
            () => undefined
          )
        );
      }
    }
    if (!filePath) {
      return fail(c, "Thumbnail not found", 404);
    }

    const thumbUrl = buildTgFileUrl(botToken, filePath);
    let response = await fetch(thumbUrl);

    // Telegram file_path 1 小时过期，遇 401/404 强制刷新一次
    if (response.status === 401 || response.status === 404) {
      filePath = await getTgFilePath(thumbFileId, botToken);
      if (!filePath) {
        return fail(c, "Thumbnail not found", 404);
      }
      c.executionCtx.waitUntil(
        putTextToCache("tgpath", thumbFileId, filePath, 3300).catch(
          () => undefined
        )
      );
      response = await fetch(buildTgFileUrl(botToken, filePath));
    }

    if (!response.ok) {
      return fail(c, "Failed to fetch thumbnail", 502);
    }

    const headers = new Headers();
    headers.set(
      "Content-Type",
      response.headers.get("Content-Type") || "image/jpeg"
    );
    headers.set("X-Content-Type-Options", "nosniff");
    if (isPrivate) {
      headers.set("Cache-Control", "private, no-cache, must-revalidate");
      headers.set("Vary", "Cookie, Authorization");
    } else {
      headers.set("Cache-Control", "public, max-age=86400");
    }

    const out = new Response(response.body, { status: 200, headers });
    if (!isPrivate) {
      c.executionCtx.waitUntil(putToCache(c.req.raw, out.clone(), "thumb"));
    }
    return out;
  } catch (error: any) {
    console.error("Fetch thumbnail error:", error);
    return fail(c, error.message);
  }
});
