import { app } from "./app";
import { handle } from "hono/cloudflare-pages";
import { isRequestAuthorized } from "./routes/file/access";

const handler = handle(app);

/**
 * 判断静态页面路径是否需要登录门禁（消除未登录先闪现空白图库外壳的问题）。
 * - 放行 /login、/s（分享页）、/offline.html、/404.html、/_not-found 以及静态资源
 * - 拦截 /、/index、/index.html 等受保护主页入口
 */
function isProtectedPagePath(pathname: string): boolean {
  const normalized = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
  return (
    normalized === "/" ||
    normalized === "/index" ||
    normalized === "/index.html"
  );
}

export const onRequest = async (ctx: any) => {
  const res = await handler(ctx);

  // 只有 Hono 默认的“路由未命中 404”才回退给 Pages（避免Hono接管所有路径导致网站 404）
  // 该解决方式 Hono 不应该返回 html
  if (
    res.status === 404 &&
    !res.headers.get("content-type")?.includes("application/json")
  ) {
    const request: Request = ctx.request;
    const method = request.method.toUpperCase();
    const url = new URL(request.url);

    if (
      (method === "GET" || method === "HEAD") &&
      isProtectedPagePath(url.pathname)
    ) {
      const authorized = await isRequestAuthorized(ctx.env, request);
      if (!authorized) {
        const redirectTarget =
          url.pathname === "/" && !url.search
            ? "/login"
            : `/login?redirect=${encodeURIComponent(`${url.pathname}${url.search}`)}`;
        return new Response(null, {
          status: 302,
          headers: {
            Location: redirectTarget,
            "Cache-Control": "no-store",
          },
        });
      }

      // 已登录主页 HTML 禁止共享缓存，避免登出后或跨请求残留旧页面外壳
      const pageRes: Response = await ctx.next();
      const headers = new Headers(pageRes.headers);
      headers.set("Cache-Control", "private, no-store, max-age=0");
      headers.set("Vary", "Cookie");
      return new Response(pageRes.body, {
        status: pageRes.status,
        statusText: pageRes.statusText,
        headers,
      });
    }

    return ctx.next();
  }

  return res;
};
