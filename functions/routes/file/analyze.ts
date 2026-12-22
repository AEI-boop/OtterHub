import { Hono } from "hono";
import { FileType } from "@shared/types";
import { authMiddleware } from "../../middleware/auth";
import { fail, ok } from "@utils/response";
import {
  isSupportedImage,
  generateImageDescription,
} from "@utils/ai/image-analysis";
import type { Env } from "../../types/hono";

export const analyzeRoutes = new Hono<{ Bindings: Env }>();

analyzeRoutes.post("/:key/analyze", authMiddleware, async (c) => {
  const key = c.req.param("key");

  // 验证是否为图片文件类型
  const colonIndex = key.indexOf(":");
  const fileType = colonIndex > 0 ? key.substring(0, colonIndex) : null;
  if (fileType !== FileType.Image || !isSupportedImage(null, key)) {
    return fail(c, "Not a supported image file", 400);
  }

  try {
    // 从 FormData 读取前端上传的压缩图片
    const formData = await c.req.formData();
    const imageBlob = formData.get("image");
    if (!(imageBlob instanceof Blob)) {
      return fail(c, "Missing image in request body", 400);
    }
    if (!imageBlob.size || imageBlob.size > 2 * 1024 * 1024) {
      return fail(c, "用于分析的图片必须大于 0 且不超过 2 MiB", 400);
    }

    const buffer = await imageBlob.arrayBuffer();

    const desc = await generateImageDescription(
      c.env,
      c.env.oh_file_url,
      buffer,
      imageBlob.type || "image/jpeg"
    );

    return ok(c, { desc });
  } catch (e: any) {
    return fail(
      c,
      e instanceof Error ? e.message : "AI 图片分析失败，请重试",
      502
    );
  }
});
