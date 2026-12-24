import { BlobReader, ZipWriter, configure } from "@zip.js/zip.js";

import { BundleFileInfo, MAX_FILENAME_LENGTH } from "@shared/types";
import { encodeContentDisposition } from "./common";

configure({
  useCompressionStream: false,
});

export function sanitizeArchiveName(name: string): string {
  const trimmed = name.trim();
  const withoutExt = trimmed.replace(/\.zip$/i, "");
  const sanitized = withoutExt
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .slice(0, MAX_FILENAME_LENGTH);

  return sanitized || "otterhub-batch";
}

export function sanitizeFileName(name: string): string {
  return name
    .replace(/[/\\]/g, "_")
    .replace(/[<>:"|?*\x00-\x1F]/g, "")
    .slice(0, MAX_FILENAME_LENGTH);
}

/**
 * 为 ZIP 内同名文件生成去重文件名（保留扩展名并控制在 MAX_FILENAME_LENGTH 内）。
 */
export function deduplicateFileName(
  rawName: string,
  used: Set<string>
): string {
  const baseSafe = sanitizeFileName(rawName) || "file";
  const lower = baseSafe.toLowerCase();
  if (!used.has(lower)) {
    used.add(lower);
    return baseSafe;
  }

  const dotIdx = baseSafe.lastIndexOf(".");
  const hasExt = dotIdx > 0 && dotIdx < baseSafe.length - 1;
  const stem = hasExt ? baseSafe.slice(0, dotIdx) : baseSafe;
  const ext = hasExt ? baseSafe.slice(dotIdx) : "";

  for (let i = 1; ; i++) {
    const suffix = ` (${i})`;
    const maxStemLen = Math.max(
      1,
      MAX_FILENAME_LENGTH - suffix.length - ext.length
    );
    const candidate = `${stem.slice(0, maxStemLen)}${suffix}${ext}`;
    const candidateLower = candidate.toLowerCase();
    if (!used.has(candidateLower)) {
      used.add(candidateLower);
      return candidate;
    }
  }
}

export async function createZipDownloadResponse(
  files: BundleFileInfo[],
  db: { get: (key: string, req?: Request) => Promise<Response> },
  requestUrl: string,
  archiveName: string,
  onComplete?: () => Promise<void>
): Promise<Response> {
  const { readable, writable } = new TransformStream();
  const zipWriter = new ZipWriter(writable);

  (async () => {
    const usedNames = new Set<string>();
    try {
      for (const fileInfo of files) {
        try {
          const resp = await db.get(fileInfo.key, new Request(requestUrl));
          if (!resp.ok) continue;

          const uniqueName = deduplicateFileName(fileInfo.name, usedNames);
          // 使用 level: 0（STORE）降低 Workers CPU 消耗，优先直接流式传入 resp.body
          if (resp.body) {
            await zipWriter.add(uniqueName, resp.body, { level: 0 });
          } else {
            const blob = await resp.blob();
            await zipWriter.add(uniqueName, new BlobReader(blob), { level: 0 });
          }
        } catch (error) {
          console.error(`Failed to fetch file ${fileInfo.name}:`, error);
        }
      }
      await zipWriter.close();
      await onComplete?.();
    } catch (error) {
      console.error("ZIP creation error:", error);
      await writable.abort(error).catch(() => undefined);
    }
  })();

  const safeArchiveName = sanitizeArchiveName(archiveName);

  return new Response(readable, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": encodeContentDisposition(
        `${safeArchiveName}.zip`,
        false
      ),
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}
