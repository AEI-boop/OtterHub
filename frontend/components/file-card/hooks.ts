import { useState, useMemo, useRef } from "react";
import { useFileDataStore, useFileUIStore } from "@/stores/file";
import {
  getFileTypeFromKey,
  downloadFile,
  getMissingChunkIndices,
  processBatch,
} from "@/lib/utils";
import {
  getFileDownloadUrl,
  getFileUrl,
  getUploadChunkProgress,
  moveToTrash,
  toggleLike,
  uploadChunk,
} from "@/lib/api";
import {
  MAX_CONCURRENTS,
  binaryExtensions,
  DIRECT_DOWNLOAD_LIMIT,
} from "@/lib/types";
import { toast } from "sonner";
import { shouldBlur } from "@/lib/utils";
import { FileItem, FileType, MAX_CHUNK_SIZE } from "@shared/types";
import { useGeneralSettingsStore } from "@/stores/general-store";
import { usePreviewStore } from "@/stores/preview-store";
import { isMobileBrowser } from "@/hooks/use-mobile";

/** 判断移动端大媒体文件是否应交给浏览器直接打开。 */
function shouldOpenLargeMediaOnMobile(fileType: FileType, fileSize: number) {
  return (
    isMobileBrowser() &&
    fileSize > DIRECT_DOWNLOAD_LIMIT &&
    (fileType === FileType.Audio || fileType === FileType.Video)
  );
}

/** 提供文件卡片的选择、查看、下载和编辑等操作。 */
export function useFileCardActions(file: FileItem) {
  const updateFileMetadata = useFileDataStore((s) => s.updateFileMetadata);
  const moveToTrashLocal = useFileDataStore((s) => s.moveToTrashLocal);
  const toggleSelection = useFileUIStore((s) => s.toggleSelection);
  const safeMode = useGeneralSettingsStore((s) => s.safeMode);
  const openPreview = usePreviewStore((s) => s.openPreview);

  const [showDetail, setShowDetail] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const [isResuming, setIsResuming] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const fileType = useMemo(() => getFileTypeFromKey(file.name), [file.name]);
  const isSelected = useFileUIStore((s) =>
    (s.selectedKeys[fileType] || []).includes(file.name)
  );
  const blur = shouldBlur({ safeMode, tags: file.metadata?.tags ?? [] });
  const isIncompleteUpload =
    file.metadata?.chunkInfo &&
    file.metadata.chunkInfo.uploadedIndices?.length !==
      file.metadata.chunkInfo.total;

  const handleSelect = (e: React.MouseEvent) => {
    e.stopPropagation();
    toggleSelection(file.name, fileType);
  };

  const handleDelete = async () => {
    if (!confirm(`确定删除文件 ${file.metadata?.fileName} ?`)) return;
    try {
      await moveToTrash(file.name);
      await moveToTrashLocal(file);
      toast.success("已移入回收站");
    } catch (err: any) {
      toast.error(err?.message || "移入回收站失败");
    }
  };

  const handleCopyLink = () => {
    const url = getFileUrl(file.name);
    navigator.clipboard.writeText(url);
    toast.success("文件链接复制成功~");
  };

  const handleShare = () => {
    setShowShare(true);
  };

  const handleDownload = () => {
    const url = getFileDownloadUrl(file.name);
    const fileName = file.metadata?.fileName || file.name;
    const fileSize = file.metadata?.fileSize || 0;

    if (shouldOpenLargeMediaOnMobile(fileType, fileSize)) {
      toast.info("已打开文件链接，请使用浏览器下载");
      window.open(getFileUrl(file.name), "_blank", "noopener,noreferrer");
      return;
    }

    const toastId =
      fileSize > DIRECT_DOWNLOAD_LIMIT
        ? toast.loading(`准备下载: ${fileName}`)
        : null;

    void downloadFile(url, file.metadata, (progress) => {
      if (!toastId) return;
      const message = progress.dirName
        ? `下载到 ${progress.dirName}: ${fileName} (${progress.percentage}%)`
        : `下载中: ${fileName} (${progress.percentage}%)`;
      toast.loading(message, { id: toastId });
    })
      .then((result) => {
        if (!toastId) return;
        if (result.status === "cancelled") {
          toast.dismiss(toastId);
          return;
        }
        const message = result.dirName
          ? `下载完成: ${fileName}，已保存到 ${result.dirName}`
          : `下载完成: ${fileName}`;
        toast.success(message, { id: toastId });
      })
      .catch(() => {
        if (toastId) {
          toast.error(`下载失败: ${fileName}`, { id: toastId });
        } else {
          toast.error("下载失败");
        }
      });
  };

  const handleView = () => {
    const url = getFileUrl(file.name);
    const fileName = file.metadata?.fileName?.toLowerCase() || "";
    const fileSize = file.metadata?.fileSize || 0;

    const canPreviewAsText =
      fileType === FileType.Document &&
      !binaryExtensions.some((ext) => fileName.endsWith(ext)) &&
      fileSize <= DIRECT_DOWNLOAD_LIMIT;

    if (fileType === FileType.Document) {
      if (!canPreviewAsText) {
        window.open(url, "_blank", "noopener,noreferrer");
        return;
      }

      openPreview(file, "text");
      return;
    }

    // 视频预览（预览器支持流式播放，不需要改变）
    if (fileType === FileType.Video) {
      openPreview(file, "video");
      return;
    }

    // 音频预览（预览器支持流式播放，不需要改变）
    if (fileType === FileType.Audio) {
      openPreview(file, "audio");
      return;
    }

    // 其他类型（图片、PDF、压缩包等）
    // 大文件直接触发下载
    if (fileSize > DIRECT_DOWNLOAD_LIMIT) {
      handleDownload();
      return;
    }

    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleEdit = () => {
    setShowEdit(true);
  };

  const handleEditSuccess = (updatedMetadata: any) => {
    updateFileMetadata(file.name, {
      ...file.metadata,
      ...updatedMetadata,
    });
  };

  const handleToggleLike = async () => {
    try {
      await toggleLike(file.name);
      updateFileMetadata(file.name, {
        ...file.metadata,
        liked: !file.metadata.liked,
      });
    } catch (err: any) {
      toast.error(err?.message || "操作失败");
    }
  };

  const handleResumeUpload = () => {
    inputRef.current?.click();
  };

  const handleResumeFileSelect = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const selectedFile = e.target.files?.[0];
    if (!selectedFile || !isIncompleteUpload) return;

    if (
      selectedFile.name !== file.metadata?.fileName ||
      selectedFile.size !== file.metadata?.fileSize
    ) {
      toast.error("文件不匹配");
      return;
    }

    setIsResuming(true);
    const chunkInfo = file.metadata.chunkInfo!;
    const totalChunks = chunkInfo.total;

    try {
      // 先向服务端拉取最新已完成分片，避免重复上传
      let latestUploaded = chunkInfo.uploadedIndices ?? [];
      try {
        const latestProgress = await getUploadChunkProgress(file.name);
        if (Array.isArray(latestProgress.uploadedIndices)) {
          latestUploaded = latestProgress.uploadedIndices;
        }
      } catch {
        // 拉取失败时回退使用本地快照
      }

      const chunkIndicesToUpload = getMissingChunkIndices(
        totalChunks,
        latestUploaded
      );

      await processBatch(
        chunkIndicesToUpload,
        async (chunkIndex) => {
          const start = chunkIndex * MAX_CHUNK_SIZE;
          const endPos = Math.min(start + MAX_CHUNK_SIZE, selectedFile.size);
          const chunkFile = selectedFile.slice(start, endPos);

          await uploadChunk(file.name, chunkIndex, chunkFile);
        },
        undefined,
        MAX_CONCURRENTS
      );

      // 轮询等待后端异步写入全部确认完成，避免盲等 500ms 提前刷新
      const maxWaitMs = Math.max(
        60 * 1000,
        chunkIndicesToUpload.length * 60 * 1000
      );
      const startedAt = Date.now();
      let finalIndices = latestUploaded;
      let completed = false;

      while (Date.now() - startedAt < maxWaitMs) {
        try {
          const progress = await getUploadChunkProgress(file.name);
          finalIndices = progress.uploadedIndices ?? finalIndices;
          if (progress.complete) {
            completed = true;
            break;
          }
        } catch {
          // 短暂读取异常时继续轮询
        }
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }

      updateFileMetadata(file.name, {
        ...file.metadata,
        chunkInfo: {
          ...chunkInfo,
          uploadedIndices: finalIndices,
        },
      });

      if (completed) {
        toast.success("续传完成");
      } else {
        toast.warning("分片已提交，后端仍在处理，请稍后刷新确认");
      }
    } catch (error) {
      console.error("继续上传失败:", error);
      toast.error("继续上传失败");
    } finally {
      setIsResuming(false);
      e.target.value = "";
    }
  };

  return {
    // States
    isSelected,
    fileType,
    blur,
    isIncompleteUpload,
    showDetail,
    showEdit,
    showShare,
    isResuming,

    inputRef,

    // Actions
    setShowDetail,
    setShowEdit,
    setShowShare,
    handleSelect,
    handleDelete,
    handleCopyLink,
    handleShare,
    handleDownload,
    handleView,
    handleEdit,
    handleEditSuccess,
    handleToggleLike,
    handleResumeUpload,
    handleResumeFileSelect,
  };
}
