import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { signJWT } from "@utils/auth";
import {
  buildAuthCookie,
  buildOAuthStateCookie,
  constantTimeEqual,
  encodeStateCookieValue,
  generateOAuthState,
  getJwtSecret,
  isGitHubOAuthEnabled,
  isGoogleOAuthEnabled,
  parseAllowlist,
  parseStateCookie,
  sanitizeRedirect,
} from "@utils/oauth";

import type { Env } from "../types/hono";
import { fail, ok } from "@utils/response";

const GITHUB_STATE_COOKIE = "gh_oauth_state";
const GOOGLE_STATE_COOKIE = "gg_oauth_state";

export const authRoutes = new Hono<{ Bindings: Env }>();

/**
 * 查询当前部署已启用的登录方式（仅返回布尔值，不暴露任何密钥或白名单内容）。
 */
authRoutes.get("/providers", (c) => {
  return ok(c, {
    password: Boolean(c.env.PASSWORD),
    github: isGitHubOAuthEnabled(c.env),
    google: isGoogleOAuthEnabled(c.env),
  });
});

authRoutes.post(
  "/login",
  zValidator(
    "json",
    z.object({
      password: z.string().min(1, "Password required"),
    })
  ),
  async (c) => {
    const { password } = c.req.valid("json");
    const env = c.env;

    if (!env.PASSWORD || !constantTimeEqual(password, env.PASSWORD)) {
      return fail(c, "Unauthorized", 401);
    }

    // 安全修复（fail closed）：拒绝在未配置 secret 的情况下签发 JWT
    // （此处 PASSWORD 已通过上方比对必然非空，此分支为显式防御）
    const secret = getJwtSecret(env);
    if (!secret) {
      return fail(c, "Auth secret not configured", 500);
    }
    const token = await signJWT(secret);

    const isSecure = c.req.url.startsWith("https");
    c.header("Set-Cookie", buildAuthCookie(token, isSecure));
    return ok(c, { token }, "Login successful", 200);
  }
);

authRoutes.post("/logout", (c) => {
  const isSecure = c.req.url.startsWith("https");
  c.header("Set-Cookie", buildAuthCookie("", isSecure, 0));
  // 登出时通知浏览器清空私有缓存，防止共享设备残留已认证文件
  c.header("Clear-Site-Data", '"cache"');
  return ok(c, null, "Logout successful", 200);
});

/**
 * 发起 GitHub OAuth 登录（fail-closed：未配置完整参数或白名单时返回 503）。
 */
authRoutes.get("/github", (c) => {
  if (!isGitHubOAuthEnabled(c.env)) {
    return fail(c, "GitHub OAuth is not configured", 503);
  }

  const url = new URL(c.req.url);
  const isSecure = url.protocol === "https:";
  const state = generateOAuthState();
  const redirect = sanitizeRedirect(c.req.query("redirect"));
  const callbackUrl = `${url.origin}/auth/github/callback`;

  const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
  authorizeUrl.searchParams.set("client_id", c.env.GITHUB_CLIENT_ID!.trim());
  authorizeUrl.searchParams.set("redirect_uri", callbackUrl);
  authorizeUrl.searchParams.set("scope", "read:user");
  authorizeUrl.searchParams.set("state", state);

  c.header(
    "Set-Cookie",
    buildOAuthStateCookie(
      GITHUB_STATE_COOKIE,
      encodeStateCookieValue(state, redirect),
      isSecure
    )
  );
  c.header("Cache-Control", "no-store");
  return c.redirect(authorizeUrl.toString(), 302);
});

/**
 * GitHub OAuth 回调：校验 state，拉取用户信息并严格比对 GITHUB_ALLOWED_USERS 白名单。
 */
authRoutes.get("/github/callback", async (c) => {
  if (!isGitHubOAuthEnabled(c.env)) {
    return fail(c, "GitHub OAuth is not configured", 503);
  }

  const url = new URL(c.req.url);
  const isSecure = url.protocol === "https:";
  const clearStateCookie = buildOAuthStateCookie(
    GITHUB_STATE_COOKIE,
    "",
    isSecure,
    0
  );
  c.header("Set-Cookie", clearStateCookie);
  c.header("Cache-Control", "no-store");

  if (c.req.query("error")) {
    return c.redirect("/login?error=oauth_cancelled", 302);
  }

  const code = c.req.query("code") || "";
  const state = c.req.query("state") || "";
  const saved = parseStateCookie(c.req.header("Cookie"), GITHUB_STATE_COOKIE);

  if (!code || !state || !saved || !constantTimeEqual(state, saved.state)) {
    return fail(c, "Invalid OAuth state", 400);
  }

  try {
    const tokenRes = await fetch(
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: c.env.GITHUB_CLIENT_ID!.trim(),
          client_secret: c.env.GITHUB_CLIENT_SECRET!.trim(),
          code,
          redirect_uri: `${url.origin}/auth/github/callback`,
        }),
      }
    );

    const tokenData: any = await tokenRes.json().catch(() => null);
    const accessToken = tokenData?.access_token;
    if (!tokenRes.ok || !accessToken) {
      return c.redirect("/login?error=oauth_failed", 302);
    }

    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "OtterHub",
      },
    });
    const userData: any = await userRes.json().catch(() => null);
    const login = String(userData?.login || "")
      .trim()
      .toLowerCase();

    const allowed = parseAllowlist(c.env.GITHUB_ALLOWED_USERS);
    if (!userRes.ok || !login || !allowed.has(login)) {
      return c.redirect("/login?error=forbidden", 302);
    }

    const secret = getJwtSecret(c.env)!;
    const token = await signJWT(secret);
    c.header("Set-Cookie", buildAuthCookie(token, isSecure), { append: true });
    return c.redirect(saved.redirect, 302);
  } catch (err) {
    console.error("[Auth:GitHub] OAuth callback error:", err);
    return c.redirect("/login?error=oauth_failed", 302);
  }
});

/**
 * 发起 Google OAuth 登录（fail-closed：未配置完整参数或邮箱白名单时返回 503）。
 */
authRoutes.get("/google", (c) => {
  if (!isGoogleOAuthEnabled(c.env)) {
    return fail(c, "Google OAuth is not configured", 503);
  }

  const url = new URL(c.req.url);
  const isSecure = url.protocol === "https:";
  const state = generateOAuthState();
  const redirect = sanitizeRedirect(c.req.query("redirect"));
  const callbackUrl = `${url.origin}/auth/google/callback`;

  const authorizeUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authorizeUrl.searchParams.set("client_id", c.env.GOOGLE_CLIENT_ID!.trim());
  authorizeUrl.searchParams.set("redirect_uri", callbackUrl);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", "openid email profile");
  authorizeUrl.searchParams.set("prompt", "select_account");
  authorizeUrl.searchParams.set("state", state);

  c.header(
    "Set-Cookie",
    buildOAuthStateCookie(
      GOOGLE_STATE_COOKIE,
      encodeStateCookieValue(state, redirect),
      isSecure
    )
  );
  c.header("Cache-Control", "no-store");
  return c.redirect(authorizeUrl.toString(), 302);
});

/**
 * Google OAuth 回调：校验 state，验证已确认邮箱并严格比对 GOOGLE_ALLOWED_EMAILS 白名单。
 */
authRoutes.get("/google/callback", async (c) => {
  if (!isGoogleOAuthEnabled(c.env)) {
    return fail(c, "Google OAuth is not configured", 503);
  }

  const url = new URL(c.req.url);
  const isSecure = url.protocol === "https:";
  const clearStateCookie = buildOAuthStateCookie(
    GOOGLE_STATE_COOKIE,
    "",
    isSecure,
    0
  );
  c.header("Set-Cookie", clearStateCookie);
  c.header("Cache-Control", "no-store");

  if (c.req.query("error")) {
    return c.redirect("/login?error=oauth_cancelled", 302);
  }

  const code = c.req.query("code") || "";
  const state = c.req.query("state") || "";
  const saved = parseStateCookie(c.req.header("Cookie"), GOOGLE_STATE_COOKIE);

  if (!code || !state || !saved || !constantTimeEqual(state, saved.state)) {
    return fail(c, "Invalid OAuth state", 400);
  }

  try {
    const tokenBody = new URLSearchParams({
      code,
      client_id: c.env.GOOGLE_CLIENT_ID!.trim(),
      client_secret: c.env.GOOGLE_CLIENT_SECRET!.trim(),
      redirect_uri: `${url.origin}/auth/google/callback`,
      grant_type: "authorization_code",
    });

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: tokenBody.toString(),
    });

    const tokenData: any = await tokenRes.json().catch(() => null);
    const accessToken = tokenData?.access_token;
    if (!tokenRes.ok || !accessToken) {
      return c.redirect("/login?error=oauth_failed", 302);
    }

    const userRes = await fetch(
      "https://openidconnect.googleapis.com/v1/userinfo",
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );
    const userData: any = await userRes.json().catch(() => null);
    const email = String(userData?.email || "")
      .trim()
      .toLowerCase();
    const emailVerified = userData?.email_verified === true;

    const allowed = parseAllowlist(c.env.GOOGLE_ALLOWED_EMAILS);
    if (!userRes.ok || !emailVerified || !email || !allowed.has(email)) {
      return c.redirect("/login?error=forbidden", 302);
    }

    const secret = getJwtSecret(c.env)!;
    const token = await signJWT(secret);
    c.header("Set-Cookie", buildAuthCookie(token, isSecure), { append: true });
    return c.redirect(saved.redirect, 302);
  } catch (err) {
    console.error("[Auth:Google] OAuth callback error:", err);
    return c.redirect("/login?error=oauth_failed", 302);
  }
});
