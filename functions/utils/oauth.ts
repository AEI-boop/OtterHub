import type { Env } from "../types/hono";

/**
 * 解析逗号/空白分隔的白名单环境变量，统一转小写并去重。
 */
export function parseAllowlist(raw?: string): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * 校验并规范化站内重定向路径，防止开放重定向攻击。
 * 仅允许以单个 "/" 开头的相对路径。
 */
export function sanitizeRedirect(raw?: string | null): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\r\n]/.test(trimmed)
  ) {
    return "/";
  }
  return trimmed;
}

/**
 * 尽力降低比较路径差异的字符串比较：
 * 长度不同会提前返回，且 JS/Worker 运行时不保证严格恒时；用于减少而非消除时序侧信道。
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 生成密码学安全的随机十六进制 state 字符串。
 */
export function generateOAuthState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function encodeStateCookieValue(
  state: string,
  redirect: string
): string {
  return `${state}.${encodeURIComponent(sanitizeRedirect(redirect))}`;
}

export function parseStateCookie(
  cookieHeader: string | undefined,
  cookieName: string
): { state: string; redirect: string } | null {
  if (!cookieHeader) return null;
  const escaped = cookieName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`));
  if (!match?.[1]) return null;

  const raw = match[1];
  const dotIndex = raw.indexOf(".");
  if (dotIndex <= 0) {
    return { state: raw, redirect: "/" };
  }

  const state = raw.slice(0, dotIndex);
  let redirect = "/";
  try {
    redirect = sanitizeRedirect(decodeURIComponent(raw.slice(dotIndex + 1)));
  } catch {
    redirect = "/";
  }
  return { state, redirect };
}

export function buildOAuthStateCookie(
  cookieName: string,
  value: string,
  isSecure: boolean,
  maxAge = 600
): string {
  return [
    `${cookieName}=${value}`,
    "Path=/auth",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    isSecure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

export function buildAuthCookie(
  token: string,
  isSecure: boolean,
  maxAge = 86400
): string {
  return [
    `auth=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    isSecure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

export function getJwtSecret(env: Env): string | null {
  return env.JWT_SECRET || env.PASSWORD || null;
}

/**
 * GitHub OAuth 必须同时配置 Client ID、Client Secret、非空白名单以及 JWT 签名密钥（fail-closed）。
 */
export function isGitHubOAuthEnabled(env: Env): boolean {
  return Boolean(
    env.GITHUB_CLIENT_ID?.trim() &&
    env.GITHUB_CLIENT_SECRET?.trim() &&
    parseAllowlist(env.GITHUB_ALLOWED_USERS).size > 0 &&
    getJwtSecret(env)
  );
}

/**
 * Google OAuth 必须同时配置 Client ID、Client Secret、非空邮箱白名单以及 JWT 签名密钥（fail-closed）。
 */
export function isGoogleOAuthEnabled(env: Env): boolean {
  return Boolean(
    env.GOOGLE_CLIENT_ID?.trim() &&
    env.GOOGLE_CLIENT_SECRET?.trim() &&
    parseAllowlist(env.GOOGLE_ALLOWED_EMAILS).size > 0 &&
    getJwtSecret(env)
  );
}
