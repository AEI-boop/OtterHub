import { Hono } from "hono";
import { getFromCache, putToCache } from "@utils/cache";
import { encodeContentDisposition } from "@utils/common";
import { getContentTypeByExt, getFileExt } from "@utils/file";
import type { Env } from "../../types/hono";
import {
  applyFileSecurityHeaders,
  fail,
  withFileSecurityHeaders,
} from "@utils/response";
import { getAuthorizedFileAccess } from "./access";

const PUBLIC_CACHE_CONTROL =
  "public, max-age=86400, stale-while-revalidate=604800";
// 私有文件允许浏览器私有缓存配合 If-None-Match 协商 304，共享缓存/CDN 不存，未登录仍被 401 拦截
const PRIVATE_CACHE_CONTROL = "private, no-cache, must-revalidate";

function buildFileEtag(key: string, fileSize?: number): string {
  return `"oh-${key}-${fileSize ?? 0}"`;
}

function matchesIfNoneMatch(
  headerValue: string | undefined,
  etag: string
): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = normalize(etag);
  return trimmed.split(",").some((part) => normalize(part) === target);
}

export const rawRoutes = new Hono<{ Bindings: Env }>();

// 显式处理 HEAD：仅从 KV 元数据构造响应头，不回源 Telegram / R2 拉取文件体
rawRoutes.on("HEAD", "/:key", async (c) => {
  const key = c.req.param("key");
  const access = await getAuthorizedFileAccess(c.env, c.req.raw, key);

  if (access instanceof Response) {
    return access;
  }

  const { item, isPrivate } = access;
  const { metadata } = item;
  const headers = new Headers();
  headers.set("Content-Type", getContentTypeByExt(getFileExt(key)));
  if (typeof metadata.fileSize === "number" && metadata.fileSize >= 0) {
    headers.set("Content-Length", String(metadata.fileSize));
  }
  headers.set(
    "Content-Disposition",
    encodeContentDisposition(metadata.fileName)
  );
  headers.set("Accept-Ranges", "bytes");
  headers.set("ETag", buildFileEtag(key, metadata.fileSize));
  applyFileSecurityHeaders(headers);

  if (isPrivate) {
    headers.set("Cache-Control", PRIVATE_CACHE_CONTROL);
    headers.set("Vary", "Cookie, Authorization");
  } else {
    headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
  }

  return new Response(null, { status: 200, headers });
});

rawRoutes.get("/:key", async (c) => {
  const key = c.req.param("key");
  const access = await getAuthorizedFileAccess(c.env, c.req.raw, key);

  if (access instanceof Response) {
    return access;
  }

  const { db, item, isPrivate } = access;
  const etag = buildFileEtag(key, item.metadata.fileSize);

  try {
    // Range 请求：明确不缓存
    if (c.req.header("Range")) {
      const resp = await db.get(key, c.req.raw, item);
      return withFileSecurityHeaders(
        resp,
        isPrivate
          ? (headers) => {
              headers.set("Cache-Control", PRIVATE_CACHE_CONTROL);
              headers.set("Vary", "Cookie, Authorization");
            }
          : undefined
      );
    }

    // 条件请求命中 ETag：直接返回 304，零流量零回源
    if (matchesIfNoneMatch(c.req.header("If-None-Match"), etag)) {
      const headers = new Headers();
      headers.set("ETag", etag);
      headers.set("X-Content-Type-Options", "nosniff");
      if (isPrivate) {
        headers.set("Cache-Control", PRIVATE_CACHE_CONTROL);
        headers.set("Vary", "Cookie, Authorization");
      } else {
        headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
      }
      return new Response(null, { status: 304, headers });
    }

    // Only check cache for public files
    if (!isPrivate) {
      const cached = await getFromCache(c.req.raw);
      if (cached) {
        return withFileSecurityHeaders(cached, (headers) => {
          headers.set("ETag", etag);
          headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
        });
      }
    }

    const rawResp = await db.get(key, c.req.raw, item);
    const resp = withFileSecurityHeaders(rawResp, (headers) => {
      if (rawResp.status === 200) {
        headers.set("ETag", etag);
      }
      if (isPrivate) {
        headers.set("Cache-Control", PRIVATE_CACHE_CONTROL);
        headers.set("Vary", "Cookie, Authorization");
      } else if (rawResp.status === 200) {
        headers.set("Cache-Control", PUBLIC_CACHE_CONTROL);
      }
    });

    // Only cache public files
    if (!isPrivate && resp.status === 200) {
      c.executionCtx.waitUntil(putToCache(c.req.raw, resp.clone(), "file"));
    }

    return resp;
  } catch (error: any) {
    console.error("Fetch raw file error:", error);
    return fail(c, error.message);
  }
});
