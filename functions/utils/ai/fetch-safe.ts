export type UrlAllowed = (url: string) => boolean;
export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch through a bounded redirect chain. Cross-origin redirects are rejected
 * so Authorization headers and request bodies never leave the configured API origin.
 */
export async function fetchWithValidatedRedirects(
  endpoint: string,
  init: RequestInit,
  signal: AbortSignal,
  isAllowedUrl: UrlAllowed,
  fetcher: FetchLike = fetch
): Promise<Response> {
  if (!isAllowedUrl(endpoint)) {
    throw new Error("AI API 地址不合法或指向内网地址");
  }

  let currentUrl = endpoint;
  const originalOrigin = new URL(endpoint).origin;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetcher(currentUrl, {
      ...init,
      redirect: "manual",
      signal,
    });

    if (!REDIRECT_STATUSES.has(res.status)) return res;

    const location = res.headers.get("Location");
    if (!location) return res;

    const nextUrl = new URL(location, currentUrl).toString();
    void res.body?.cancel().catch(() => undefined);
    if (!isAllowedUrl(nextUrl)) {
      throw new Error("AI API 重定向到不合法或内网地址");
    }
    if (new URL(nextUrl).origin !== originalOrigin) {
      throw new Error("AI API 跨域重定向已拒绝");
    }
    currentUrl = nextUrl;
  }

  throw new Error("AI API 重定向次数过多");
}

/** Read a response body while enforcing a strict byte ceiling. */
export async function readTextLimited(
  response: Response,
  maxBytes = 1024 * 1024
): Promise<string> {
  const contentLength = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("AI API 响应超过大小限制");
  }

  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("AI API 响应超过大小限制");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
