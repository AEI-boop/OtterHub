"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import {
  getUploadChunkProgress,
  uploadChunkInit,
  uploadChunkWithProgress,
  uploadFileWithProgress,
} from "@/lib/api";
import {
  buildTmpFileKey,
  formatFileSize,
  getFileType,
  cn,
  processBatch,
  getMissingChunkIndices,
  scanFiles,
} from "@/lib/utils";
import { processImageForUpload } from "@/lib/utils/image-reencode";
import { useFileDataStore } from "@/stores/file";
import { toast } from "sonner";
import {
  FileItem,
  FileTag,
  MAX_CHUNK_SIZE,
  MAX_FILENAME_LENGTH,
  MAX_FILE_SIZE,
} from "@shared/types";
import { useGeneralSettingsStore } from "@/stores/general-store";
import { MAX_CONCURRENTS } from "@/lib/types";

/**
 * 剪贴板文件命名：截图/系统剪贴板里的文件通常叫 image.png 或没有名字，
 * 直接复用会互相覆盖，这里生成带时间戳的唯一文件名（保留真实扩展名）。
 */
function nameClipboardFile(file: File, index: number): File {
  const genericNames = new Set(["", "image.png", "blob", "file"]);
  const hasUsefulName =
    file.name &&
    !genericNames.has(file.name.toLowerCase()) &&
    !/^image\.\w+$/i.test(file.name);

  if (hasUsefulName) return file;

  const rawExt = (file.type.split("/")[1] || "png").toLowerCase();
  const ext =
    rawExt === "jpeg" ? "jpg" : rawExt.replace(/[^a-z0-9]/g, "") || "png";
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  return new File([file], `clipboard_${ts}_${index}.${ext}`, {
    type: file.type,
    lastModified: file.lastModified,
  });
}

export function FileUploadZone() {
  const addFileLocal = useFileDataStore((s) => s.addFileLocal);
  const { nsfwDetection, defaultUploadTags, stripExif, generateThumb } =
    useGeneralSettingsStore();
  const [isDragging, setIsDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<Record<string, number>>(
    {}
  );
  const fileInputRef = useRef<HTMLInputElement>(null);

  const processFiles = useCallback(
    async (files: FileList | File[]) => {
      const fileArray = Array.isArray(files) ? files : Array.from(files);
      if (!fileArray.length) return;

      // 重命名文件名过长的文件 (保留扩展名)
      const processedFiles = fileArray.map((file) => {
        if (file.name.length <= MAX_FILENAME_LENGTH) return file;

        const extIndex = file.name.lastIndexOf(".");
        const ext = extIndex !== -1 ? file.name.substring(extIndex) : "";
        const nameWithoutExt =
          extIndex !== -1 ? file.name.substring(0, extIndex) : file.name;

        // 截断文件名，预留扩展名空间
        const truncatedName = nameWithoutExt.substring(
          0,
          MAX_FILENAME_LENGTH - ext.length
        );
        const newName = truncatedName + ext;

        // 创建新文件对象
        return new File([file], newName, {
          type: file.type,
          lastModified: file.lastModified,
        });
      });

      const uploadProgressMap: Record<string, number> = {};
      setUploadProgress({});

      let successCount = 0;
      const failed: string[] = [];

      /** 普通上传 */
      const uploadNormalFile = async (file: File) => {
        const tmpKey = buildTmpFileKey(file);
        uploadProgressMap[tmpKey] = 0;
        setUploadProgress({ ...uploadProgressMap });

        try {
          // F2：开关开启时，上传前重编码（剥 EXIF）并生成缩略图
          const { file: processedFile, thumb } = await processImageForUpload(
            file,
            { stripExif, generateThumb }
          );

          let isUnsafe = false;
          if (nsfwDetection) {
            // 按需加载 nsfwjs + tfjs，避免未开启检测时首屏加载数 MB 的模型运行时
            const { nsfwDetector } = await import("@/lib/nsfw-detector");
            isUnsafe = await nsfwDetector.isUnsafeImg(processedFile);
          }
          const key = await uploadFileWithProgress(
            processedFile,
            { nsfw: isUnsafe, tags: defaultUploadTags },
            (p) => {
              uploadProgressMap[tmpKey] = p.percent;
              setUploadProgress({ ...uploadProgressMap });
            },
            thumb
          );

          uploadProgressMap[tmpKey] = 100;
          setUploadProgress({ ...uploadProgressMap });

          const fileItem: FileItem = {
            name: key,
            metadata: {
              fileName: processedFile.name,
              fileSize: processedFile.size,
              uploadedAt: Date.now(),
              liked: false,
              tags: Array.from(
                new Set([
                  ...defaultUploadTags,
                  ...(isUnsafe ? [FileTag.NSFW] : []),
                ])
              ),
              ...(thumb ? { thumbUrl: `/file/${key}/thumb2` } : {}),
            },
          };

          addFileLocal(fileItem, getFileType(file.type, file.name));
          successCount++;
        } catch (err) {
          failed.push(`${file.name}: ${(err as Error).message}`);
        } finally {
          setTimeout(() => {
            delete uploadProgressMap[tmpKey];
            setUploadProgress({ ...uploadProgressMap });
          }, 400);
        }
      };

      /** 分片上传 */
      const uploadChunkedFile = async (file: File) => {
        if (file.size >= MAX_FILE_SIZE) {
          toast.warning(`文件大小超过 ${formatFileSize(MAX_FILE_SIZE)}`);
          return;
        }

        const tmpKey = buildTmpFileKey(file);
        uploadProgressMap[tmpKey] = 0;
        setUploadProgress({ ...uploadProgressMap });

        let stopPolling = false;

        try {
          const fileType = getFileType(file.type, file.name);
          const totalChunks = Math.ceil(file.size / MAX_CHUNK_SIZE);

          const key = await uploadChunkInit({
            fileType,
            fileName: file.name,
            fileSize: file.size,
            totalChunks,
            tags: defaultUploadTags,
          });

          const missing = getMissingChunkIndices(totalChunks);
          const uploadedBytesByChunk = new Map<number, number>();
          let uploadedBytesTotal = 0;
          let uploadDone = false;
          let processingComplete = false;
          let lastProcessingPercent = 0;

          const processingStartAt = Date.now();
          const maxProcessingMs = Math.max(
            5 * 60 * 1000,
            totalChunks * 90 * 1000
          );

          const pollProcessing = async () => {
            while (!processingComplete && !stopPolling) {
              if (
                uploadDone &&
                Date.now() - processingStartAt > maxProcessingMs
              ) {
                throw new Error("后端处理超时，请稍后刷新页面查看结果");
              }

              try {
                const progress = await getUploadChunkProgress(key);
                const processingPercent =
                  progress.total > 0
                    ? Math.min(
                        100,
                        Math.round((progress.uploaded / progress.total) * 100)
                      )
                    : 0;

                lastProcessingPercent = processingPercent;

                if (uploadDone) {
                  uploadProgressMap[tmpKey] = progress.complete
                    ? 100
                    : Math.min(99, processingPercent);
                  setUploadProgress({ ...uploadProgressMap });
                }

                if (progress.complete) {
                  processingComplete = true;
                  return;
                }
              } catch {}

              await new Promise((r) => setTimeout(r, 1200));
            }
          };

          const pollPromise = pollProcessing();

          const uploadOne = async (idx: number) => {
            const start = idx * MAX_CHUNK_SIZE;
            const end = Math.min(start + MAX_CHUNK_SIZE, file.size);
            const chunk = file.slice(start, end);
            const chunkSize = end - start;

            await uploadChunkWithProgress(key, idx, chunk, (p) => {
              const loaded = Math.min(p.loaded, chunkSize);
              const prev = uploadedBytesByChunk.get(idx) || 0;
              if (loaded === prev) return;

              uploadedBytesByChunk.set(idx, loaded);
              uploadedBytesTotal += loaded - prev;

              uploadProgressMap[tmpKey] = Math.min(
                99,
                Math.round((uploadedBytesTotal / file.size) * 100)
              );
              setUploadProgress({ ...uploadProgressMap });
            });

            const prev = uploadedBytesByChunk.get(idx) || 0;
            if (prev < chunkSize) {
              uploadedBytesByChunk.set(idx, chunkSize);
              uploadedBytesTotal += chunkSize - prev;
            }

            uploadProgressMap[tmpKey] = Math.min(
              99,
              Math.round((uploadedBytesTotal / file.size) * 100)
            );
            setUploadProgress({ ...uploadProgressMap });
          };

          await processBatch(missing, uploadOne, undefined, MAX_CONCURRENTS);
          uploadDone = true;

          uploadProgressMap[tmpKey] = Math.min(
            99,
            Math.max(uploadProgressMap[tmpKey] || 0, lastProcessingPercent || 0)
          );
          setUploadProgress({ ...uploadProgressMap });

          await pollPromise;
          stopPolling = true;

          const fileItem: FileItem = {
            name: key,
            metadata: {
              fileName: file.name,
              fileSize: file.size,
              uploadedAt: Date.now(),
              liked: false,
              tags: [...defaultUploadTags],
              chunkInfo: {
                total: totalChunks,
                uploadedIndices: Array.from(
                  { length: totalChunks },
                  (_, i) => i
                ),
              },
            },
          };

          addFileLocal(fileItem, fileType);
          successCount++;
        } catch (err) {
          failed.push(`${file.name}: ${(err as Error).message}`);
        } finally {
          stopPolling = true;
          setTimeout(() => {
            delete uploadProgressMap[tmpKey];
            setUploadProgress({ ...uploadProgressMap });
          }, 400);
        }
      };

      /** 并发上传 */
      await processBatch(
        processedFiles,
        (file) =>
          file.size > MAX_CHUNK_SIZE
            ? uploadChunkedFile(file)
            : uploadNormalFile(file),
        undefined,
        MAX_CONCURRENTS
      );

      if (successCount > 0) {
        toast.success(`成功上传 ${successCount} 个文件`);
      }

      if (failed.length) {
        toast.error(`${failed.length}个文件上传失败`, {
          description: failed.join(", "),
        });
      }
    },
    [addFileLocal, nsfwDetection, defaultUploadTags, stripExif, generateThumb]
  );

  const handleFiles = async (files: FileList | File[]) => {
    const fileArray = Array.isArray(files) ? files : Array.from(files);
    if (!fileArray.length) return;

    processFiles(fileArray);
  };

  /**
   * 粘贴上传：监听页面 paste 事件，把剪贴板中的文件（截图/复制的图片）
   * 交给与拖拽完全一致的上传管线。输入框/文本域里的正常文字粘贴不受影响。
   */
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      const items = e.clipboardData?.items;
      if (!items?.length) return;

      const files: File[] = [];
      for (const item of items) {
        if (item.kind !== "file") continue;
        const blob = item.getAsFile();
        if (blob) files.push(blob);
      }
      if (!files.length) return;

      e.preventDefault();
      const named = files.map((f, i) => nameClipboardFile(f, i));
      toast.info(`正在上传 ${named.length} 个剪贴板文件...`);
      processFiles(named);
    };

    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [processFiles]);

  return (
    <div className="mb-6">
      <div
        onDrop={async (e) => {
          e.preventDefault();
          setIsDragging(false);

          if (e.dataTransfer.items) {
            const files = await scanFiles(e.dataTransfer.items);
            handleFiles(files);
          } else {
            handleFiles(e.dataTransfer.files);
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onClick={() => fileInputRef.current?.click()}
        className={cn(
          "relative border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-all backdrop-blur-sm bg-glass-bg group",
          isDragging
            ? "border-primary bg-primary/10"
            : "border-glass-border hover:border-primary/50"
        )}
      >
        <Upload
          className={cn(
            "h-8 w-8 mx-auto mb-3 transition-colors",
            isDragging ? "text-primary" : "text-foreground/50"
          )}
        />
        <p
          className={cn(
            "text-sm transition-colors",
            isDragging ? "text-primary font-medium" : "text-foreground/50"
          )}
        >
          {isDragging
            ? "Drop files to upload"
            : "Drag & drop files here, click to browse, or paste (Ctrl+V)"}
        </p>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={(e) => e.target.files && handleFiles(e.target.files)}
          className="hidden"
        />
      </div>

      {Object.keys(uploadProgress).length > 0 && (
        <div className="mt-4 space-y-2">
          {Object.entries(uploadProgress).map(([k, v]) => (
            <div
              key={k}
              className="bg-secondary/30 p-3 rounded-lg border border-glass-border"
            >
              <div className="flex justify-between text-xs mb-1 text-foreground/80">
                <span>Uploading</span>
                <span>{v}%</span>
              </div>
              <Progress value={v} className="h-1" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
