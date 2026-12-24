// utils/response.ts
import type { Context } from "hono";
import type { ApiResponse } from "@shared/types";
import { extractMimeType } from "@shared/utils/file";
import { ContentfulStatusCode } from "hono/utils/http-status";

const ACTIVE_CONTENT_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
]);

/**
 * 为文件响应头补齐同源安全响应头。
 * 仅对 HTML/SVG/XML 等可执行脚本的活跃内容加 CSP sandbox，
 * 不影响 PDF、位图、视频、音频的浏览器内联预览。
 */
export function applyFileSecurityHeaders(headers: Headers): void {
  headers.set("X-Content-Type-Options", "nosniff");
  const mime = extractMimeType(headers.get("Content-Type"));
  if (ACTIVE_CONTENT_MIMES.has(mime)) {
    headers.set("Content-Security-Policy", "sandbox");
  }
}

export function withFileSecurityHeaders(
  resp: Response,
  mutateHeaders?: (headers: Headers) => void
): Response {
  const headers = new Headers(resp.headers);
  applyFileSecurityHeaders(headers);
  mutateHeaders?.(headers);
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

export function ok<T>(
  c: Context,
  data?: T,
  message?: string,
  status: ContentfulStatusCode = 200
) {
  const res: ApiResponse<T> = {
    success: true,
    data,
    message,
  };

  return c.json(res, status);
}

export function okResponse<T>(
  data?: T,
  message?: string,
  status: ContentfulStatusCode = 200
) {
  const res: ApiResponse<T> = {
    success: true,
    data,
    message,
  };

  return new Response(JSON.stringify(res), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

export function fail(
  c: Context,
  message: string,
  status: ContentfulStatusCode = 500
) {
  const res: ApiResponse<null> = {
    success: false,
    data: null,
    message,
  };

  return c.json(res, status);
}

export function failResponse(
  message: string,
  status: ContentfulStatusCode = 500
) {
  const res: ApiResponse<null> = {
    success: false,
    data: null,
    message,
  };

  return new Response(JSON.stringify(res), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}
