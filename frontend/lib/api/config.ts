import { ApiResponse } from "@shared/types";

export const API_URL =
  typeof window !== "undefined"
    ? window.location.hostname === "localhost" &&
      process.env.NEXT_PUBLIC_BACKEND_URL
      ? process.env.NEXT_PUBLIC_BACKEND_URL
      : window.location.origin
    : "";

/**
 * 统一处理后端 ok / fail 响应
 * 支持传入 Response 对象或 Promise<Response>
 */
export async function unwrap<T>(
  resOrPromise: Response | Promise<Response>
): Promise<T> {
  const res = await resOrPromise;

  if (!res.ok) {
    const raw = await res.text();
    let message = raw;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.message === "string")
        message = parsed.message;
    } catch {
      // non-JSON: fall through to sanitize HTML
    }
    if (/^\s*<!doctype\s+html|^\s*<html[\s>]/i.test(message)) {
      const title = message.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim();
      message = `服务器错误${title ? `（${title}）` : ""}，请稍后重试`;
    }
    throw new Error(message);
  }

  const body = (await res.json()) as ApiResponse<T>;
  if (!body.success) {
    throw new Error(body.message || "请求失败");
  }

  return body.data as T;
}
