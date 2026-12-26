import { BaseAdapter } from "./base-adapter";
import type { PrefetchedFileItem } from ".";
import { getTextFromCache, putTextToCache } from "@utils/cache";
import { failResponse } from "@utils/response";
import { encodeContentDisposition } from "../common";
import { buildKeyId, getFileIdFromKey, getContentTypeByExt } from "../file";

import {
  FileMetadata,
  ApiResponse,
  Chunk,
  FileType,
  GeneralSettings,
} from "@shared/types";
import {
  isUnsatisfiableByteRange,
  parseRangeHeader,
  sortChunksAndCalculateSize,
  validateChunksForMerge,
} from "./shared-utils";
import {
  getTgFileId,
  getTgImageVariantIds,
  getTgFileSize,
  getVideoThumbId,
  resolveFileDescriptor,
  buildTgApiUrl,
  buildTgFileUrl,
  getTgFilePath,
  processGifFile,
} from "./tg-tools";

import { MAX_CHUNK_SIZE } from "@shared/types";
import { analyzeImageAndEnrich, isSupportedImage } from "../ai/image-analysis";
import { fitMetadataToKvLimit } from "@utils/metadata-guard";
import { kvGetJSON } from "@utils/kv";
import { CF } from "types";

// Telegram存储适配器实现
export class TGAdapter extends BaseAdapter {
  constructor(env: any, kvName: string) {
    super(env, kvName);
  }

  private async getCachedTgFilePath(
    fileId: string,
    forceRefresh: boolean = false,
    waitUntil?: (promise: Promise<any>) => void
  ): Promise<string | null> {
    if (!forceRefresh) {
      try {
        const cachedPath = await getTextFromCache("tgpath", fileId);
        if (cachedPath) {
          return cachedPath;
        }
      } catch (error) {
        console.warn(
          `[TGAdapter] Cache read failed for fileId: ${fileId}`,
          error
        );
      }
    }

    const filePath = await getTgFilePath(fileId, this.env.TG_BOT_TOKEN);
    if (!filePath) return null;

    // 接入 executionCtx.waitUntil 避免 Workers 响应结束后取消异步缓存写入；
    // 无 waitUntil（如单元测试/CLI 调用）时等待写入完成以保证确定性。
    const cacheWrite = putTextToCache("tgpath", fileId, filePath, 3300).catch(
      (error) => {
        console.warn(
          `[TGAdapter] Cache write failed for fileId: ${fileId}`,
          error
        );
      }
    );
    if (waitUntil) {
      waitUntil(cacheWrite);
    } else {
      await cacheWrite;
    }

    return filePath;
  }

  async uploadFile(
    file: File | Blob | Uint8Array,
    metadata: FileMetadata,
    waitUntil?: (p: Promise<any>) => void
  ): Promise<{ key: string }> {
    if (metadata.fileSize > MAX_CHUNK_SIZE) {
      throw new Error(`File size exceeds ${MAX_CHUNK_SIZE}MB`);
    }

    const { fileName } = metadata;

    // 如果不是 File 实例，将其转换为 File
    let finalFile: File;
    if (file instanceof File) {
      finalFile = file;
    } else {
      const extension = fileName.split(".").pop()?.toLowerCase() || "";
      const contentType = getContentTypeByExt(extension);
      finalFile = new File([file as unknown as BlobPart], fileName, {
        type: contentType,
      });
    }

    const { file: processedFile, fileName: processedFileName } =
      await processGifFile(finalFile, fileName);

    const kv = this.env[this.kvName];
    let enableImageAnalysis = true;
    let preserveOriginalImage = false;
    if (kv) {
      try {
        const settings = await kvGetJSON<Partial<GeneralSettings>>(
          kv,
          CF.SETTINGS_KEY,
          {
            enableImageAnalysis: true,
            preserveOriginalImage: false,
          }
        );
        enableImageAnalysis = settings.enableImageAnalysis !== false;
        preserveOriginalImage = settings.preserveOriginalImage === true;
      } catch (err) {
        console.warn(
          "[TGAdapter] Failed to read general settings, using defaults:",
          err
        );
      }
    }

    const { apiEndpoint, field, fileType, ext } = resolveFileDescriptor(
      finalFile,
      processedFileName,
      { preserveOriginalImage }
    );

    const formData = new FormData();
    formData.append("chat_id", this.env.TG_CHAT_ID);
    formData.append(field, processedFile);

    const result = await this.sendToTelegram(formData, apiEndpoint);
    if (!result.success) {
      throw new Error(result.message);
    }

    const imageVariantIds =
      fileType === FileType.Image
        ? getTgImageVariantIds(result.data)
        : { fileId: null, previewFileId: null };

    const tgFileId = imageVariantIds.fileId ?? getTgFileId(result.data);
    if (!tgFileId) {
      throw new Error("Failed to extract Telegram file_id");
    }

    // 使用 Telegram 返回的实际文件大小（sendPhoto 会压缩图片）
    const actualFileSize = getTgFileSize(result.data);
    if (actualFileSize !== undefined) {
      metadata.fileSize = actualFileSize;
    }

    const key = buildKeyId(fileType, tgFileId, ext);
    const fileKeyQuery = `?fileKey=${encodeURIComponent(key)}`;

    // 仅保留视频封面图能力（图片直接显示原图并由省流模式控制加载）
    if (fileType === FileType.Video) {
      const thumbFileId = getVideoThumbId(result.data);
      if (thumbFileId) {
        metadata.thumbUrl = `/file/${thumbFileId}/thumb${fileKeyQuery}`;
      }
    }

    const safeMetadata = fitMetadataToKvLimit(metadata);

    if (kv) {
      await kv.put(key, "", { metadata: safeMetadata });
    }

    // 图片上传成功后根据全局设置决定是否异步触发 AI 分析，优先使用 Telegram 返回的小图
    if (
      kv &&
      enableImageAnalysis &&
      fileType === FileType.Image &&
      isSupportedImage(finalFile.type, processedFileName)
    ) {
      const enrichTask = analyzeImageAndEnrich(this.env, kv, key, finalFile, {
        previewFileId: imageVariantIds.previewFileId,
        tgFileId: tgFileId,
      });
      if (waitUntil) {
        waitUntil(enrichTask);
      } else {
        enrichTask.catch((err) =>
          console.warn("[AI] Background enrich failed:", err)
        );
      }
    }

    return { key };
  }

  async uploadStream(
    stream: ReadableStream,
    metadata: FileMetadata,
    waitUntil?: (p: Promise<any>) => void,
    mimeType?: string
  ): Promise<{ key: string }> {
    // Telegram 不支持流式上传，需要转为 Blob
    const response = new Response(stream);
    const blob = await response.blob();
    // 如果提供了 mimeType，创建带类型的 Blob
    const typedBlob = mimeType ? new Blob([blob], { type: mimeType }) : blob;
    return this.uploadFile(typedBlob, metadata, waitUntil);
  }

  /**
   * 上传分片到 Telegram 存储
   * 由基类的 consumeChunk 模板方法调用
   */
  protected async uploadToTarget(
    chunkFile: File | Blob | Uint8Array,
    parentKey: string,
    chunkIndex: number,
    fileName?: string
  ): Promise<{ chunkId: string; thumbUrl?: string }> {
    const formData = new FormData();
    formData.append("chat_id", this.env.TG_CHAT_ID);

    // 确保是 File 实例以便带有文件名
    let fileToUpload: File;
    if (chunkIndex === 0 && fileName) {
      // 如果是第一个分片且有文件名，使用原文件名以帮助Telegram识别文件类型（如视频）
      const blob =
        chunkFile instanceof File
          ? chunkFile
          : new Blob([chunkFile as unknown as BlobPart]);
      const type = chunkFile instanceof File ? chunkFile.type : undefined;
      fileToUpload = new File([blob], fileName, { type });
    } else if (chunkFile instanceof File) {
      fileToUpload = chunkFile;
    } else {
      fileToUpload = new File(
        [chunkFile as unknown as BlobPart],
        `part-${chunkIndex}`
      );
    }

    formData.append("document", fileToUpload);

    const apiUrl = buildTgApiUrl(this.env.TG_BOT_TOKEN, "sendDocument");

    // 添加超时控制
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000); // 60秒超时

    try {
      const response = await fetch(apiUrl, {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      const result = await response.json();

      if (!result.ok) {
        throw new Error(
          `Chunk ${chunkIndex} upload failed: ${
            result.description || "Unknown error"
          }`
        );
      }

      const chunkId = result.result.document.file_id;
      let thumbUrl: string | undefined;

      // 尝试获取缩略图
      if (chunkIndex === 0) {
        const thumbFileId = getVideoThumbId(result);
        if (thumbFileId) {
          thumbUrl = `/file/${thumbFileId}/thumb?fileKey=${encodeURIComponent(parentKey)}`;
        }
      }

      return { chunkId, thumbUrl };
    } catch (error: any) {
      clearTimeout(timeoutId);
      if (error.name === "AbortError") {
        throw new Error(`Chunk ${chunkIndex} upload timeout after 60s`);
      }
      throw error;
    }
  }

  async get(
    key: string,
    req?: Request,
    prefetched?: PrefetchedFileItem,
    waitUntil?: (promise: Promise<any>) => void
  ): Promise<Response> {
    const { isChunk } = getFileIdFromKey(key);
    const kv = this.env[this.kvName];
    // 优先复用调用方已读取的 Metadata/Value，减少一次 KV 往返
    const { value, metadata } = prefetched ?? (await kv.getWithMetadata(key));

    if (!metadata) {
      return failResponse(`Metadata not found for key: ${key}`, 404);
    }

    // 检查是否为分片合并文件（依据 metadata.chunkInfo）
    if (metadata.chunkInfo && isChunk) {
      return await this.getMergedFile(key, req, metadata, value, waitUntil);
    }

    return await this.getSingleFile(key, req, metadata, waitUntil);
  }

  /**
   * 获取单个文件
   */
  private async getSingleFile(
    key: string,
    req: Request | undefined,
    metadata: FileMetadata,
    waitUntil?: (promise: Promise<any>) => void
  ): Promise<Response> {
    try {
      const { fileId } = getFileIdFromKey(key);
      const ext = key.substring(key.lastIndexOf(".") + 1);
      const contentType = getContentTypeByExt(ext);

      let filePath = await this.getCachedTgFilePath(fileId, false, waitUntil);
      if (!filePath) {
        return failResponse(`File not found for key: ${key}`, 404);
      }

      const headers = new Headers();
      headers.set("Content-Type", contentType);
      headers.set(
        "Content-Disposition",
        encodeContentDisposition(metadata.fileName)
      );
      headers.set("Cache-Control", "public, max-age=3600");
      headers.set("Accept-Ranges", "bytes");

      const range = req?.headers.get("Range") || null;

      const fetchFromTg = async (currentFilePath: string) => {
        const tgUrl = buildTgFileUrl(this.env.TG_BOT_TOKEN, currentFilePath);
        return range
          ? fetch(tgUrl, { headers: { Range: range } })
          : fetch(tgUrl);
      };

      let tgResp = await fetchFromTg(filePath);

      // Telegram 链接有效期 1 小时，如遇 401/404 错误则强制刷新缓存并重试一次
      if (tgResp.status === 401 || tgResp.status === 404) {
        console.log(
          `[TGAdapter] TG URL expired or invalid (Status: ${tgResp.status}). Retrying for key: ${key}`
        );
        filePath = await this.getCachedTgFilePath(fileId, true, waitUntil);
        if (!filePath) {
          return failResponse(
            `File not found for key: ${key} after retry`,
            404
          );
        }
        tgResp = await fetchFromTg(filePath);
      }

      if (range) {
        const contentRange = tgResp.headers.get("Content-Range");
        const contentLength = tgResp.headers.get("Content-Length");

        if (contentRange) headers.set("Content-Range", contentRange);
        if (contentLength) headers.set("Content-Length", contentLength);

        return new Response(tgResp.body, {
          status: tgResp.status,
          headers,
        });
      }

      const contentLength = tgResp.headers.get("Content-Length");
      if (contentLength) headers.set("Content-Length", contentLength);

      return new Response(tgResp.body, { status: tgResp.status, headers });
    } catch (error) {
      return failResponse(`File not found for key: ${key}`, 404);
    }
  }

  /**
   * 合并分片文件
   */
  private async getMergedFile(
    key: string,
    req: Request | undefined,
    metadata: FileMetadata,
    value: string | ReadableStream | ArrayBuffer | null,
    waitUntil?: (promise: Promise<any>) => void
  ): Promise<Response> {
    const ext = key.substring(key.lastIndexOf(".") + 1);
    const contentType = getContentTypeByExt(ext);

    if (!metadata.chunkInfo) {
      return failResponse("Invalid metadata: not a chunked file", 400);
    }

    // 解析 chunks
    let chunks: Chunk[] = [];
    try {
      if (value) {
        chunks = JSON.parse(value as string);
      }
    } catch (e) {
      console.error(`[TGAdapter] Failed to parse chunks for ${key}:`, e);
      return failResponse("Failed to parse chunks metadata", 500);
    }

    // 验证分片完整性
    let activeMetadata = metadata;
    let validation = validateChunksForMerge(
      chunks,
      activeMetadata.chunkInfo!.total
    );
    if (!validation.valid) {
      const reconciled = await this.reconcileChunkState(key);
      if (reconciled) {
        chunks = reconciled.chunks;
        activeMetadata = reconciled.metadata;
        validation = validateChunksForMerge(
          chunks,
          activeMetadata.chunkInfo?.total ?? 0
        );
      }
    }
    if (!validation.valid) {
      console.error(`[getMergedFile] ${validation.reason}`);
      return failResponse(validation.reason || "Invalid metadata", 425);
    }

    // 排序并计算总大小
    const { sortedChunks, totalSize } = sortChunksAndCalculateSize(chunks);

    // 解析 Range 请求
    const rawRange = req?.headers.get("Range") || null;
    const rangeResult = parseRangeHeader(rawRange, totalSize);
    if (!rangeResult && isUnsatisfiableByteRange(rawRange)) {
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          "Accept-Ranges": "bytes",
        },
      });
    }

    if (totalSize === 0) {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": "0",
          "Content-Disposition": encodeContentDisposition(metadata.fileName),
          "Cache-Control": "public, max-age=3600",
          "Accept-Ranges": "bytes",
        },
      });
    }

    // 计算实际响应的字节范围
    const start = rangeResult ? rangeResult.start : 0;
    const end = rangeResult ? rangeResult.end : totalSize - 1;

    // 准备上下文
    const botToken = this.env.TG_BOT_TOKEN;
    const getFilePath = (fileId: string, forceRefresh = false) =>
      this.getCachedTgFilePath(fileId, forceRefresh, waitUntil);

    // 创建连续流
    const stream = new ReadableStream({
      async start(controller) {
        let fetchPromise: Promise<Response> | null = null;
        try {
          let currentOffset = 0;

          // 找到起始分片索引
          let startChunkIdx = 0;
          for (let i = 0; i < sortedChunks.length; i++) {
            const chunk = sortedChunks[i];
            const chunkEnd = currentOffset + chunk.size;
            if (chunkEnd > start) {
              startChunkIdx = i;
              break;
            }
            currentOffset += chunk.size;
          }

          // 预读取逻辑放在循环外，显式传入目标分片的起止偏移，
          // 避免闭包捕获当前分片 i 的 chunkStart/chunkEnd 导致预读 Range 错位。
          const fetchChunk = async (
            c: Chunk,
            cStart: number,
            cEnd: number,
            forceRefresh = false
          ) => {
            const filePath = await getFilePath(c.file_id, forceRefresh);
            if (!filePath) throw new Error(`Missing chunk ${c.idx}`);
            const url = buildTgFileUrl(botToken, filePath);

            // 计算该分片内的请求范围，并转换为相对于该分片的 Range
            const reqStart = Math.max(cStart, start);
            const reqEnd = Math.min(cEnd, end + 1);
            const relativeStart = reqStart - cStart;
            const relativeEnd = reqEnd - cStart;

            // 始终使用 Range 请求以减少带宽消耗 (TG API range 包含边界值)
            const headers: HeadersInit = {
              Range: `bytes=${relativeStart}-${relativeEnd - 1}`,
            };

            return fetch(url, { headers });
          };

          // 循环处理分片
          for (let i = startChunkIdx; i < sortedChunks.length; i++) {
            const chunk = sortedChunks[i];
            const chunkStart = currentOffset;
            const chunkEnd = currentOffset + chunk.size;

            // 如果当前分片已经超出请求范围，停止
            if (chunkStart > end) break;

            // 触发当前分片的请求（如果还没触发），或消费已预读的 promise
            if (!fetchPromise) {
              fetchPromise = fetchChunk(chunk, chunkStart, chunkEnd);
            }

            let response = await fetchPromise;
            fetchPromise = null; // 消费掉

            // Telegram 链接有效期 1 小时，如遇 401/404 错误则强制刷新缓存并重试一次
            if (response.status === 401 || response.status === 404) {
              console.log(
                `[TGAdapter] Chunk ${chunk.idx} URL expired (Status: ${response.status}). Retrying...`
              );
              response = await fetchChunk(chunk, chunkStart, chunkEnd, true);
            }

            // 立即启动下一个分片的预读取
            if (i + 1 < sortedChunks.length) {
              const nextChunk = sortedChunks[i + 1];
              const nextChunkStart = chunkEnd;
              const nextChunkEnd = nextChunkStart + nextChunk.size;
              // 仅当下一个分片在请求范围内时才预读
              if (nextChunkStart <= end) {
                fetchPromise = fetchChunk(
                  nextChunk,
                  nextChunkStart,
                  nextChunkEnd
                );
              }
            }

            if (!response.ok || !response.body) {
              throw new Error(`Failed to fetch chunk ${chunk.idx}`);
            }

            // 流式传输当前分片数据
            const reader = response.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }

            currentOffset += chunk.size;
          }

          controller.close();
        } catch (err) {
          if (fetchPromise) {
            void fetchPromise
              .then((r) => r.body?.cancel())
              .catch(() => undefined);
          }
          controller.error(err);
        }
      },
    });

    const hasRange = Boolean(rangeResult);

    return new Response(stream, {
      status: hasRange ? 206 : 200,
      headers: {
        "Content-Type": contentType,
        ...(hasRange
          ? { "Content-Range": `bytes ${start}-${end}/${totalSize}` }
          : {}),
        "Content-Length": String(end - start + 1),
        "Content-Disposition": encodeContentDisposition(metadata.fileName),
        "Cache-Control": "public, max-age=3600",
        "Accept-Ranges": "bytes",
      },
    });
  }

  async delete(key: string): Promise<{ isDeleted: boolean }> {
    try {
      // Telegram API不支持直接删除文件
      // 只从KV存储中删除文件信息
      await this.env[this.kvName].delete(key);
      await this.cleanupChunkParts(key);

      return { isDeleted: true };
    } catch (error) {
      return { isDeleted: false };
    }
  }

  // https://core.telegram.org/bots/api#sending-files
  private async sendToTelegram(
    formData: FormData,
    apiEndpoint: string,
    retryCount = 3
  ): Promise<ApiResponse<any>> {
    const apiUrl = buildTgApiUrl(this.env.TG_BOT_TOKEN, apiEndpoint);

    try {
      const response = await fetch(apiUrl, { method: "POST", body: formData });
      const responseData = await response.json();

      if (response.ok) {
        return { success: true, data: responseData };
      }

      const attempt = 3 - retryCount;
      const backoffMs = Math.min(30000, Math.pow(2, attempt) * 1000);
      const retryAfterSec =
        typeof responseData?.parameters?.retry_after === "number"
          ? responseData.parameters.retry_after
          : undefined;
      const waitMs =
        retryAfterSec !== undefined
          ? Math.max(backoffMs, retryAfterSec * 1000)
          : backoffMs;

      // 所有类型的文件上传失败都重试
      if (retryCount > 0) {
        // 图片类型特殊处理：转为文档方式重试
        if (apiEndpoint === "sendPhoto") {
          const newFormData = new FormData();
          newFormData.append("chat_id", formData.get("chat_id") as string);
          newFormData.append("document", formData.get("photo") as File);
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          return await this.sendToTelegram(
            newFormData,
            "sendDocument",
            retryCount - 1
          );
        }
        // 其他类型直接重试
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        return await this.sendToTelegram(formData, apiEndpoint, retryCount - 1);
      }

      return {
        success: false,
        message: `Upload to Telegram failed: ${
          responseData.description || "Unknown error"
        }`,
      };
    } catch (error: any) {
      if (retryCount > 0) {
        const attempt = 3 - retryCount;
        const backoffMs = Math.min(30000, Math.pow(2, attempt) * 1000);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        return await this.sendToTelegram(formData, apiEndpoint, retryCount - 1);
      }
      return {
        success: false,
        message: `Network error occurred: ${
          error.message || "Unknown network error"
        }`,
      };
    }
  }
}
