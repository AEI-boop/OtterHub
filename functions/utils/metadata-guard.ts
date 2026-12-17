import type { FileMetadata } from "@shared/types";

/** Cloudflare Workers KV metadata 单条上限（UTF-8 JSON 字节数） */
export const KV_METADATA_MAX_BYTES = 1024;

const textEncoder = new TextEncoder();

/**
 * 计算 metadata 序列化为 JSON 后的 UTF-8 字节数。
 */
export function getMetadataByteSize(metadata: FileMetadata): number {
  return textEncoder.encode(JSON.stringify(metadata)).byteLength;
}

/**
 * 按 Unicode 码点安全截断字符串，保证 UTF-8 字节数不超过 maxBytes 且不破坏代理对。
 */
export function truncateUtf8ByCodePoints(
  text: string,
  maxBytes: number
): string {
  if (maxBytes <= 0 || !text) return "";
  let used = 0;
  let result = "";
  for (const ch of text) {
    const bytes = textEncoder.encode(ch).byteLength;
    if (used + bytes > maxBytes) break;
    result += ch;
    used += bytes;
  }
  return result;
}

/**
 * 确保 FileMetadata 序列化后的 UTF-8 字节数不超过 Cloudflare KV 1024 字节限制。
 * 裁剪优先级：优先缩短/移除 desc，其次保留扩展名缩短 fileName。
 */
export function fitMetadataToKvLimit(
  metadata: FileMetadata,
  limitBytes = KV_METADATA_MAX_BYTES
): FileMetadata {
  const next: FileMetadata = { ...metadata };
  if (getMetadataByteSize(next) <= limitBytes) {
    return next;
  }

  // 1. 优先裁剪 desc
  if (typeof next.desc === "string" && next.desc.length > 0) {
    const withoutDesc: FileMetadata = { ...next };
    delete withoutDesc.desc;
    const overhead = getMetadataByteSize({ ...withoutDesc, desc: "" });
    const availableForDesc = limitBytes - overhead;
    if (availableForDesc <= 0) {
      delete next.desc;
    } else {
      // JSON 字符串转义可能增加字节，按二分精确收缩到不超限
      let lo = 0;
      const chars = Array.from(next.desc);
      let hi = chars.length;
      let best = "";
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = chars.slice(0, mid).join("");
        if (
          getMetadataByteSize({ ...withoutDesc, desc: candidate }) <= limitBytes
        ) {
          best = candidate;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best) {
        next.desc = best;
      } else {
        delete next.desc;
      }
    }
  }

  if (getMetadataByteSize(next) <= limitBytes) {
    return next;
  }

  // 2. 若仍超限，保留扩展名安全裁剪 fileName
  const rawName = next.fileName || "file";
  const dotIndex = rawName.lastIndexOf(".");
  const hasExt = dotIndex > 0 && dotIndex < rawName.length - 1;
  const ext = hasExt ? rawName.slice(dotIndex) : "";
  const baseChars = Array.from(hasExt ? rawName.slice(0, dotIndex) : rawName);

  let lo = 0;
  let hi = baseChars.length;
  let bestName = ext ? `f${ext}` : "file";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = `${baseChars.slice(0, mid).join("") || "f"}${ext}`;
    if (getMetadataByteSize({ ...next, fileName: candidate }) <= limitBytes) {
      bestName = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  next.fileName = bestName;

  return next;
}
