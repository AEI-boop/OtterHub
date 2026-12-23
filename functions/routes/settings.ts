import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth";
import { CF } from "types";
import { GeneralSettings, AiProvider } from "@shared/types";

import { ok, fail } from "@utils/response";
import { kvGetJSON } from "@utils/kv";
import {
  getStoredAiConfig,
  toAiSettingsView,
  isValidAiApiUrl,
  parseThinkingMode,
  type StoredAiConfig,
} from "@utils/ai/config";
import { testCustomAiConnection } from "@utils/ai/custom-api";
import { Env } from "types/hono";

function createSettingsRoutes<T>(
  app: Hono<{ Bindings: Env }>,
  path: string,
  key: string,
  options?: {
    getMessage?: string;
    postMessage?: string;
  }
) {
  const getMsg = options?.getMessage ?? "获取配置失败";
  const postMsg = options?.postMessage ?? "配置已更新";

  app.get(path, async (c) => {
    try {
      const kv = c.env.oh_file_url;
      const data = await kvGetJSON<T>(kv, key, {} as T);
      return ok(c, data);
    } catch (e: any) {
      return fail(c, `${getMsg}: ${e.message}`, 500);
    }
  });

  app.post(path, async (c) => {
    try {
      const kv = c.env.oh_file_url;
      const body = await c.req.json<T>();
      await kv.put(key, JSON.stringify(body));
      return ok(c, body, postMsg);
    } catch (e: any) {
      return fail(c, `${postMsg}失败: ${e.message}`, 500);
    }
  });
}

export const settingsRoutes = new Hono<{ Bindings: Env }>();

settingsRoutes.use("*", authMiddleware);

/* ========= Settings ========= */

createSettingsRoutes<GeneralSettings>(
  settingsRoutes,
  "/general",
  CF.SETTINGS_KEY,
  {
    getMessage: "获取常规设置失败",
    postMessage: "常规设置已更新",
  }
);

createSettingsRoutes(settingsRoutes, "/wallpaper", CF.WALLPAPER_CONFIG_KEY, {
  getMessage: "获取壁纸配置失败",
  postMessage: "壁纸配置已更新",
});

/* ========= AI 接口配置（自定义 OpenAI 兼容 API） ========= */

// 读取配置：绝不返回 API Key 明文，只返回 hasApiKey
settingsRoutes.get("/ai", async (c) => {
  try {
    const config = await getStoredAiConfig(c.env.oh_file_url);
    return ok(c, toAiSettingsView(config));
  } catch (e: any) {
    return fail(c, `获取 AI 配置失败: ${e.message}`, 500);
  }
});

settingsRoutes.post("/ai", async (c) => {
  try {
    const body = await c.req.json<any>().catch(() => null);
    if (!body || typeof body !== "object") {
      return fail(c, "无效的请求体", 400);
    }

    const provider: AiProvider | null =
      body.provider === "openai-compatible"
        ? "openai-compatible"
        : body.provider === "workers-ai"
          ? "workers-ai"
          : null;
    if (!provider) {
      return fail(c, "不支持的 AI 提供方", 400);
    }

    const existing = await getStoredAiConfig(c.env.oh_file_url);
    const apiUrl =
      typeof body.apiUrl === "string" ? body.apiUrl.trim() : existing.apiUrl;
    const model =
      typeof body.model === "string" ? body.model.trim() : existing.model;
    const thinkingMode =
      body.thinkingMode === undefined
        ? existing.thinkingMode
        : parseThinkingMode(body.thinkingMode);
    if (body.thinkingMode !== undefined && !thinkingMode) {
      return fail(c, "不支持的思考档位", 400);
    }

    if (apiUrl && apiUrl.length > 500) {
      return fail(c, "API 地址过长", 400);
    }
    if (apiUrl && !isValidAiApiUrl(apiUrl)) {
      return fail(c, "API 地址必须是公网 HTTPS 地址", 400);
    }
    if (model && model.length > 100) {
      return fail(c, "模型名称过长", 400);
    }

    let apiKey = existing.apiKey;
    if (body.clearApiKey === true) {
      apiKey = undefined;
    } else if (typeof body.apiKey === "string" && body.apiKey.trim()) {
      if (body.apiKey.trim().length > 300) {
        return fail(c, "API Key 过长", 400);
      }
      apiKey = body.apiKey.trim();
    }

    if (provider === "openai-compatible") {
      if (!apiUrl) {
        return fail(c, "请填写 API 地址", 400);
      }
      if (!model) {
        return fail(c, "请填写模型名称", 400);
      }
    }

    const next: StoredAiConfig = {
      provider,
      apiUrl: apiUrl || undefined,
      model: model || undefined,
      apiKey,
      thinkingMode,
    };
    await c.env.oh_file_url.put(CF.AI_CONFIG_KEY, JSON.stringify(next));
    return ok(c, toAiSettingsView(next), "AI 配置已更新");
  } catch (e: any) {
    return fail(c, `保存 AI 配置失败: ${e.message}`, 500);
  }
});

// 测试配置连通性：优先使用请求体中的表单值（便于保存前测试），缺省回退到已保存配置
settingsRoutes.post("/ai/test", async (c) => {
  try {
    const body = await c.req.json<any>().catch(() => null);
    const stored = await getStoredAiConfig(c.env.oh_file_url);

    const provider: AiProvider =
      body?.provider === "openai-compatible"
        ? "openai-compatible"
        : body?.provider === "workers-ai"
          ? "workers-ai"
          : stored.provider;
    // 显式传入的空字符串视为“未填写”，不再回退到已保存值
    const bodyApiUrl =
      typeof body?.apiUrl === "string" ? body.apiUrl.trim() : undefined;
    const bodyModel =
      typeof body?.model === "string" ? body.model.trim() : undefined;
    const config: StoredAiConfig = {
      provider,
      apiUrl:
        bodyApiUrl !== undefined ? bodyApiUrl || undefined : stored.apiUrl,
      model: bodyModel !== undefined ? bodyModel || undefined : stored.model,
      apiKey:
        typeof body?.apiKey === "string" && body.apiKey.trim()
          ? body.apiKey.trim()
          : stored.apiKey,
      thinkingMode:
        body?.thinkingMode === undefined
          ? stored.thinkingMode
          : parseThinkingMode(body.thinkingMode),
    };

    if (config.provider === "workers-ai") {
      if (!c.env.AI) {
        return fail(c, "当前部署未绑定 Workers AI", 400);
      }
      return ok(c, { ok: true, message: "Workers AI 已绑定" });
    }
    if (!config.apiUrl || !config.model) {
      return fail(c, "请先填写 API 地址和模型名称", 400);
    }
    if (!isValidAiApiUrl(config.apiUrl)) {
      return fail(c, "API 地址必须是公网 HTTPS 地址", 400);
    }
    await testCustomAiConnection(config);
    return ok(c, { ok: true, message: "连接成功" });
  } catch (e: any) {
    return fail(c, `连接失败: ${e.message}`, 502);
  }
});
