import { FileMetadata, FileTag } from "@shared/types";
import { verifyJWT } from "@utils/auth";
import { DBAdapterFactory } from "@utils/db-adapter";
import { failResponse } from "@utils/response";
import { constantTimeEqual } from "@utils/oauth";
import type { Env } from "../../types/hono";

type FileAccessResult = {
  db: ReturnType<typeof DBAdapterFactory.getAdapter>;
  item: {
    metadata: FileMetadata;
    value: string | null;
  };
  isPrivate: boolean;
};

function getAuthCookie(request: Request): string | null {
  const cookie = request.headers.get("Cookie");
  const match = cookie?.match(/(?:^|;\s*)auth=([^;]+)/);
  return match?.[1] ?? null;
}

/**
 * 校验请求是否携带有效的 API Token 或已登录 JWT Cookie（fail-closed）。
 */
export async function isRequestAuthorized(
  env: Env,
  request: Request
): Promise<boolean> {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && env.API_TOKEN) {
    const apiToken = authHeader.replace(/Bearer\s+/i, "");
    if (constantTimeEqual(apiToken, env.API_TOKEN)) {
      return true;
    }
  }

  const token = getAuthCookie(request);
  if (token) {
    // 安全修复（fail closed）：secret 缺失时直接拒绝，
    // 不再回退到空字符串/公开常量
    const secret = env.JWT_SECRET ?? env.PASSWORD;
    if (!secret) {
      return false;
    }
    try {
      await verifyJWT(token, secret);
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export async function getAuthorizedFileAccess(
  env: Env,
  request: Request,
  key: string
): Promise<FileAccessResult | Response> {
  const db = DBAdapterFactory.getAdapter(env);
  const item = await db.getFileMetadataWithValue?.(key);

  if (!item?.metadata) {
    return failResponse("File not found", 404);
  }

  const isPrivate = item.metadata.tags?.includes(FileTag.Private) ?? false;
  if (!isPrivate) {
    return { db, item, isPrivate };
  }

  const authorized = await isRequestAuthorized(env, request);
  if (!authorized) {
    return failResponse("Unauthorized access to private file", 401);
  }

  return { db, item, isPrivate };
}
