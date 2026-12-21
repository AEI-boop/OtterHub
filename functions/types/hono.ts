import { FileMetadata } from "@shared/types";

export interface KVNamespace {
  get(key: string, options?: any): Promise<any>;
  put(key: string, value: any, options?: any): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: any): Promise<any>;
  getWithMetadata<T = unknown>(
    key: string
  ): Promise<{ value: any; metadata: T }>;
}

export interface R2Bucket {
  get(key: string): Promise<any>;
  put(key: string, value: any, options?: any): Promise<any>;
  delete(key: string): Promise<void>;
}

/** Cloudflare Workers AI binding（在 Pages Functions Bindings 面板中配置，变量名为 AI） */
export interface WorkersAI {
  run(model: string, inputs: Record<string, any>): Promise<any>;
}

export type Env = {
  oh_file_url: KVNamespace;
  oh_file_r2?: R2Bucket;
  JWT_SECRET?: string;
  PASSWORD?: string;
  API_TOKEN?: string;

  TG_CHAT_ID?: string;
  TG_BOT_TOKEN?: string;
  TG_WEBHOOK_SECRET?: string;
  /** 可选：逗号分隔的允许通过 Telegram Webhook 导入的 Chat ID 白名单（配置后自动包含 TG_CHAT_ID；未配置时不限制来源以兼容私聊 Bot 与群组导入） */
  TG_ALLOWED_CHAT_IDS?: string;

  /** 可选：GitHub OAuth 登录（三项均配置后自动启用，严格按白名单限制本人登录） */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** 逗号分隔的允许登录的 GitHub 用户名白名单（不区分大小写，必填否则 fail-closed） */
  GITHUB_ALLOWED_USERS?: string;

  /** 可选：Google OAuth 登录（三项均配置后自动启用，严格按已验证邮箱白名单限制本人登录） */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** 逗号分隔的允许登录的 Google 邮箱白名单（不区分大小写，必填否则 fail-closed） */
  GOOGLE_ALLOWED_EMAILS?: string;

  /** Workers AI binding，可选；不配置时 AI 富化功能自动跳过 */
  AI?: WorkersAI;
};
