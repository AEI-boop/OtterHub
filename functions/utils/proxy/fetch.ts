import { isValidUrl } from "./url-guard";
import { filterRequestHeaders } from "./headers";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 安全的 fetch 实现，包含超时控制、SSRF 检查和逐跳重定向校验。
 * 不使用 redirect: "follow"，避免公网地址 302 到内网/回环地址绕过首跳校验。
 */
export async function safeFetch(
  url: string,
  headers: Record<string, string>,
  timeout = 60000
): Promise<Response> {
  if (!isValidUrl(url)) {
    throw new Error(
      "Invalid or blocked URL. Private and local addresses are not allowed."
    );
  }

  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);

  try {
    let currentUrl = url;
    let currentHeaders = filterRequestHeaders(new Headers(headers));

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await fetch(currentUrl, {
        method: "GET",
        headers: currentHeaders,
        redirect: "manual",
        signal: controller.signal,
      });

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      const location = response.headers.get("Location");
      if (!location) {
        return response;
      }

      const nextUrl = new URL(location, currentUrl).toString();
      if (!isValidUrl(nextUrl)) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error(
          "Blocked redirect target. Private and local addresses are not allowed."
        );
      }

      // 跨源重定向时丢弃可能敏感的请求头（当前过滤器已移除 cookie/authorization，保留兜底）
      if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        const safe: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          if (!/^(authorization|cookie|proxy-authorization)$/i.test(k)) {
            safe[k] = v;
          }
        }
        currentHeaders = safe;
      }

      void response.body?.cancel().catch(() => undefined);
      currentUrl = nextUrl;
    }

    throw new Error("Too many redirects");
  } finally {
    clearTimeout(id);
  }
}
