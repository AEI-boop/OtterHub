import { DBAdapter, PrefetchedFileItem } from ".";
import { Chunk, chunkPrefix, FileMetadata, trashPrefix } from "@shared/types";
import {
  extractKeyFromTrash,
  isUploadedChunk,
  streamToBlob,
  validateChunksForMerge,
} from "./shared-utils";
import { getUniqueFileId } from "../file";
import { TEMP_CHUNK_TTL } from "types";
import { TRASH_EXPIRATION_TTL } from "@shared/types";

const CHUNK_PART_PREFIX = "chunk_part:";

type ChunkPartRecord = Chunk & {
  thumbUrl?: string;
};
/**
 * 存储适配器基类
 * 提供通用的分片文件处理逻辑
 */
export abstract class BaseAdapter implements DBAdapter {
  protected env: any;
  protected kvName: string;

  constructor(env: any, kvName: string) {
    this.env = env;
    this.kvName = kvName;
  }

  // 子类必须实现的方法
  abstract uploadFile(
    file: File | Blob | Uint8Array,
    metadata: FileMetadata,
    waitUntil?: (p: Promise<any>) => void
  ): Promise<{ key: string }>;

  abstract uploadStream(
    stream: ReadableStream,
    metadata: FileMetadata,
    waitUntil?: (p: Promise<any>) => void,
    mimeType?: string
  ): Promise<{ key: string }>;

  abstract get(
    key: string,
    req?: Request,
    prefetched?: PrefetchedFileItem,
    waitUntil?: (promise: Promise<any>) => void
  ): Promise<Response>;

  abstract delete(key: string): Promise<{ isDeleted: boolean }>;

  /**
   * 将文件移入回收站
   */
  async moveToTrash(key: string): Promise<void> {
    const kv = this.env[this.kvName];
    const item = await this.getFileMetadataWithValue(key);
    if (!item) {
      throw new Error("File not found");
    }

    const trashKey = `${trashPrefix}${key}`;
    await kv.put(trashKey, item.value || "", {
      metadata: item.metadata,
      expirationTtl: TRASH_EXPIRATION_TTL,
    });

    // 从 KV 中删除原文件记录
    await kv.delete(key);
  }

  /**
   * 从回收站还原文件
   */
  async restoreFromTrash(trashKey: string): Promise<void> {
    const kv = this.env[this.kvName];
    const { value, metadata } = await kv.getWithMetadata(trashKey);
    if (!metadata) {
      throw new Error("File not found in trash");
    }

    const originalKey = extractKeyFromTrash(trashKey);

    await kv.put(originalKey, value || "", { metadata });
    await kv.delete(trashKey);
  }

  /**
   * 子类必须实现的抽象方法：上传分片到目标存储
   * @param chunkFile 要上传的分片文件
   * @param parentKey 父文件的 key
   * @param chunkIndex 分片索引
   * @returns 上传后的分片 ID
   */
  protected abstract uploadToTarget(
    chunkFile: File | Blob | Uint8Array,
    parentKey: string,
    chunkIndex: number,
    fileName?: string
  ): Promise<string | { chunkId: string; thumbUrl?: string }>;

  /**
   * 消费分片（模板方法）
   * 流程：
   * 1. 从临时 KV 读取分片内容
   * 2. 将 stream 转换为 File
   * 3. 调用子类的 uploadToTarget 上传
   * 4. 更新 KV metadata
   * 5. 删除临时 KV
   *
   * 子类只需实现 uploadToTarget，其他逻辑由基类处理
   */
  protected async consumeChunk(
    parentKey: string,
    tempChunkKey: string,
    chunkIndex: number,
    fileName?: string
  ): Promise<void> {
    const kv = this.env[this.kvName];

    try {
      console.log(
        `[consumeChunk] Processing chunk ${chunkIndex} for ${parentKey}`
      );

      // 1. 从临时 KV 读取分片内容
      const chunkStream = await kv.get(tempChunkKey, "stream");
      if (!chunkStream) {
        console.error(`[consumeChunk] Temp chunk not found: ${tempChunkKey}`);
        return;
      }

      // 2. 将 stream 转换为 File
      const chunkBlob = await streamToBlob(chunkStream);
      const chunkFile = new File([chunkBlob], `part-${chunkIndex}`);

      // 3. 调用子类实现的上传方法
      const result = await this.uploadToTarget(
        chunkFile,
        parentKey,
        chunkIndex,
        fileName
      );

      let chunkId: string;
      let thumbUrl: string | undefined;

      if (typeof result === "string") {
        chunkId = result;
      } else {
        chunkId = result.chunkId;
        thumbUrl = result.thumbUrl;
      }

      console.log(`[consumeChunk] Uploaded chunk ${chunkIndex}: ${chunkId}`);

      // 4. 将当前分片写入独立 KV key，避免并发覆写同一个 parentKey
      await this.recordChunkPart(
        parentKey,
        chunkIndex,
        chunkId,
        chunkFile.size,
        thumbUrl
      );

      // 5. 删除临时 KV
      await kv.delete(tempChunkKey);

      // 6. 检查是否全部齐备；仅在齐备时幂等落盘到 parentKey
      await this.reconcileChunkState(parentKey, { finalizeOnly: true });

      console.log(`[consumeChunk] Completed chunk ${chunkIndex}`);
    } catch (error) {
      console.error(
        `[consumeChunk] Error processing chunk ${chunkIndex}:`,
        error
      );
      // 即使出错也要删除临时 KV，避免堆积
      try {
        await kv.delete(tempChunkKey);
      } catch (e) {
        // 忽略删除错误
      }
      throw error;
    }
  }

  /**
   * 子类可选实现的方法：生成分片 ID
   * 默认实现：使用父 key 的一部分生成简短 ID
   * @param parentKey 父文件的 key
   * @param chunkIndex 分片索引
   * @returns 分片 ID
   */
  protected getTempChunkId(parentKey: string, chunkIndex: number): string {
    const shortFileId =
      parentKey.split("_")[1]?.slice(0, 16) || getUniqueFileId();
    return `${chunkPrefix}${shortFileId}_${chunkIndex}`;
  }

  protected getChunkPartPrefix(parentKey: string): string {
    return `${CHUNK_PART_PREFIX}${extractKeyFromTrash(parentKey)}:`;
  }

  protected getChunkPartKey(parentKey: string, chunkIndex: number): string {
    return `${this.getChunkPartPrefix(parentKey)}${chunkIndex}`;
  }

  /**
   * 为单个已完成分片写入独立记录（不同分片写不同 key，天然无并发覆写冲突）。
   */
  protected async recordChunkPart(
    parentKey: string,
    chunkIndex: number,
    chunkId: string,
    chunkSize: number,
    thumbUrl?: string
  ): Promise<void> {
    const kv = this.env[this.kvName];
    const record: ChunkPartRecord = {
      idx: chunkIndex,
      file_id: chunkId,
      size: chunkSize,
      ...(thumbUrl ? { thumbUrl } : {}),
    };
    await kv.put(
      this.getChunkPartKey(parentKey, chunkIndex),
      JSON.stringify(record),
      {
        expirationTtl: TEMP_CHUNK_TTL * 2,
      }
    );
  }

  /**
   * 清理指定分片文件残留的独立 chunk_part 记录（幂等）。
   */
  protected async cleanupChunkParts(parentKey: string): Promise<void> {
    const kv = this.env[this.kvName];
    if (!kv) return;
    try {
      const prefix = this.getChunkPartPrefix(parentKey);
      const listed = await kv.list({ prefix, limit: 100 });
      const keys: Array<{ name: string }> = listed?.keys ?? [];
      if (keys.length === 0) return;
      await Promise.all(
        keys.map((k) => kv.delete(k.name).catch(() => undefined))
      );
    } catch (error) {
      console.warn(`[cleanupChunkParts] Failed for ${parentKey}:`, error);
    }
  }

  /**
   * 聚合 parentKey 中已有 chunks 与所有独立 chunk_part 记录。
   * - 未全齐时仅返回聚合后的内存视图，不并发覆写 parentKey。
   * - 全齐时一次性幂等写回 parentKey（转为永久条目）并清理临时 chunk_part 键。
   */
  public async reconcileChunkState(
    key: string,
    options?: { finalizeOnly?: boolean }
  ): Promise<{
    metadata: FileMetadata;
    chunks: Chunk[];
    complete: boolean;
  } | null> {
    const kv = this.env[this.kvName];
    const item = await this.getFileMetadataWithValue(key);
    if (!item?.metadata?.chunkInfo) {
      return null;
    }

    const chunkInfo = {
      ...item.metadata.chunkInfo,
      uploadedIndices: [...(item.metadata.chunkInfo.uploadedIndices ?? [])],
    };
    const metadata: FileMetadata = {
      ...item.metadata,
      chunkInfo,
    };

    const chunkMap = new Map<number, Chunk>();
    if (item.value) {
      try {
        const existingChunks: Chunk[] = JSON.parse(item.value);
        for (const chunk of existingChunks) {
          chunkMap.set(chunk.idx, chunk);
        }
      } catch (error) {
        console.warn(
          `[reconcileChunkState] Failed to parse existing chunks for ${key}:`,
          error
        );
      }
    }

    const prefix = this.getChunkPartPrefix(key);
    const listed = await kv.list({ prefix, limit: 100 });
    const partKeys: string[] = (listed?.keys ?? []).map(
      (k: { name: string }) => k.name
    );

    let thumbUrlFromParts: string | undefined;
    let hasNewParts = false;

    if (partKeys.length > 0) {
      const rawParts = await Promise.all(
        partKeys.map((partKey) => kv.get(partKey).catch(() => null))
      );
      for (const raw of rawParts) {
        if (!raw || typeof raw !== "string") continue;
        try {
          const part = JSON.parse(raw) as ChunkPartRecord;
          if (typeof part.idx === "number" && part.file_id) {
            if (!chunkMap.has(part.idx)) {
              hasNewParts = true;
            }
            chunkMap.set(part.idx, {
              idx: part.idx,
              file_id: part.file_id,
              size: part.size,
            });
            if (part.thumbUrl && !thumbUrlFromParts) {
              thumbUrlFromParts = part.thumbUrl;
            }
          }
        } catch {
          // 忽略格式异常的临时记录
        }
      }
    }

    const mergedChunks = Array.from(chunkMap.values()).sort(
      (a, b) => a.idx - b.idx
    );
    const mergedIndices = mergedChunks.map((c) => c.idx);
    const total = chunkInfo.total;
    const validation = validateChunksForMerge(mergedChunks, total);
    const complete = validation.valid;

    chunkInfo.uploadedIndices = mergedIndices;
    if (thumbUrlFromParts && !metadata.thumbUrl) {
      metadata.thumbUrl = thumbUrlFromParts;
    }

    const parentAlreadyComplete =
      item.metadata.chunkInfo.uploadedIndices?.length === total &&
      !hasNewParts &&
      partKeys.length === 0;

    if (complete && !parentAlreadyComplete) {
      await kv.put(key, JSON.stringify(mergedChunks), { metadata });
      if (partKeys.length > 0) {
        await Promise.all(
          partKeys.map((partKey) => kv.delete(partKey).catch(() => undefined))
        );
      }
    } else if (options?.finalizeOnly) {
      return { metadata, chunks: mergedChunks, complete };
    }

    return { metadata, chunks: mergedChunks, complete };
  }

  /**
   * 上传单个分片（通用实现）
   * 流程：
   * 1. 获取当前 metadata
   * 2. 检查分片是否已上传
   * 3. 将分片内容暂存到临时 KV
   * 4. 异步处理：调用 consumeChunk（模板方法）
   * 5. 使用 waitUntil 异步处理或直接等待
   */
  async uploadChunk(
    key: string,
    chunkIndex: number,
    chunkFile: File | Blob,
    waitUntil?: (promise: Promise<any>) => void
  ): Promise<{ chunkIndex: number }> {
    const kv = this.env[this.kvName];

    // 1. 获取当前 metadata
    const item = await this.getFileMetadataWithValue(key);
    if (!item) {
      throw new Error("File not found");
    }

    const { metadata } = item;
    if (!metadata?.chunkInfo) {
      throw new Error("Not a chunked file");
    }

    // 2. 检查分片是否已上传（使用通用工具函数）
    const isUploaded = isUploadedChunk(metadata, chunkIndex);
    if (isUploaded) {
      return { chunkIndex };
    }
    const existingPart = await kv.get(this.getChunkPartKey(key, chunkIndex));
    if (existingPart) {
      return { chunkIndex };
    }

    // 3. 将分片内容暂存到临时 KV（带过期时间）
    const tempChunkKey = this.getTempChunkId(key, chunkIndex);
    await kv.put(tempChunkKey, chunkFile.stream(), {
      expirationTtl: TEMP_CHUNK_TTL,
    });

    // 4. 异步处理：使用模板方法 consumeChunk
    const uploadPromise = this.consumeChunk(
      key,
      tempChunkKey,
      chunkIndex,
      metadata.fileName
    );

    if (waitUntil) {
      // 使用 waitUntil 异步处理，不阻塞响应
      waitUntil(uploadPromise);
    } else {
      // 如果没有 waitUntil，直接等待（兼容性）
      await uploadPromise;
    }

    return { chunkIndex };
  }

  /**
   * 获取上传进度（通用实现）
   */
  async getProgress(key: string): Promise<{
    uploaded: number;
    total: number;
    complete: boolean;
    uploadedIndices: number[];
  } | null> {
    const reconciled = await this.reconcileChunkState(key);
    if (!reconciled?.metadata?.chunkInfo) {
      return null;
    }

    const { chunkInfo } = reconciled.metadata;
    const uploadedIndices = chunkInfo.uploadedIndices ?? [];
    const uploaded = uploadedIndices.length;
    const total = chunkInfo.total;
    const complete = reconciled.complete;

    return { uploaded, total, complete, uploadedIndices };
  }

  /**
   * 获取文件元数据（公开方法，用于权限检查）
   */
  public async getFileMetadataWithValue(key: string): Promise<{
    metadata: FileMetadata;
    value: string | null;
  } | null> {
    try {
      const item = await this.env[this.kvName].getWithMetadata(key);
      return { metadata: item.metadata, value: item.value };
    } catch (error) {
      console.error(`[getMetadata] Error for key ${key}:`, error);
      return null;
    }
  }

  /**
   * 更新分片信息（内部改为独立分片记录 + 幂等聚合，避免并发覆盖）
   */
  protected async updateChunkInfo(
    key: string,
    chunkIndex: number,
    chunkId: string,
    chunkSize: number,
    thumbUrl?: string
  ): Promise<void> {
    await this.recordChunkPart(key, chunkIndex, chunkId, chunkSize, thumbUrl);
    await this.reconcileChunkState(key, { finalizeOnly: true });
  }
}
