"use client";

import { memo, useEffect, useRef, useState } from "react";
import { useFileUIStore } from "@/stores/file";
import { FileItem, FileType } from "@shared/types";
import { getFileUrl } from "@/lib/api";
import { shouldBlur, shouldLoadImage } from "@/lib/utils";
import { PhotoView } from "react-photo-view";
import { cn } from "@/lib/utils";
import { NsfwSign } from "../file-card/NsfwSign";
import { useGeneralSettingsStore } from "@/stores/general-store";
import { Image } from "lucide-react";

interface MasonryImageCardProps {
  file: FileItem;
}

export const MasonryImageCard = memo(function MasonryImageCard({
  file,
}: MasonryImageCardProps) {
  const safeMode = useGeneralSettingsStore((s) => s.safeMode);
  const imageLoadMode = useGeneralSettingsStore((s) => s.imageLoadMode);
  const dataSaverThreshold = useGeneralSettingsStore(
    (s) => s.dataSaverThreshold
  );
  const isForced = useFileUIStore((s) => s.forceLoadFiles.includes(file.name));
  const addForceLoadFile = useFileUIStore((s) => s.addForceLoadFile);
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const blur = shouldBlur({ safeMode, tags: file.metadata?.tags ?? [] });
  const shouldLoad = shouldLoadImage({
    fileType: FileType.Image,
    imageLoadMode,
    fileSize: file.metadata?.fileSize ?? 0,
    threshold: dataSaverThreshold * 1024 * 1024,
  });

  const load = shouldLoad || isForced;

  const imageUrl = getFileUrl(file.name);

  useEffect(() => {
    if (load && imgRef.current?.complete) {
      setLoaded(true);
    }
  }, [imageUrl, load]);

  // 图片内容 - 让图片自然渲染，保持原始宽高比；加载前用轻量占位背景避免抖动
  const imgContent = load ? (
    <img
      ref={imgRef}
      src={imageUrl}
      alt={file.metadata?.fileName}
      loading="lazy"
      decoding="async"
      onLoad={() => setLoaded(true)}
      onError={() => setLoaded(true)}
      className={cn(
        "w-full h-auto block transition-opacity duration-200",
        loaded ? "opacity-100" : "opacity-0 min-h-[140px]",
        blur && "blur-xl",
        !blur && "cursor-zoom-in"
      )}
    />
  ) : (
    <div
      className="flex flex-col items-center justify-center w-full py-12 bg-secondary/10 text-muted-foreground gap-2 cursor-pointer hover:bg-secondary/20 transition-colors"
      onClick={(e) => {
        e.stopPropagation();
        addForceLoadFile(file.name);
      }}
    >
      <Image className="w-8 h-8 opacity-50" aria-label="点击加载图片" />
      <span className="text-xs opacity-50">点击加载</span>
    </div>
  );

  return (
    <div
      className={cn(
        "relative group rounded-xl overflow-hidden bg-glass-bg border border-glass-border",
        load && !loaded && "animate-pulse bg-secondary/25"
      )}
    >
      {/* 实际图片（加载完成后显示） */}
      {!blur && load ? (
        <PhotoView src={imageUrl}>{imgContent}</PhotoView>
      ) : (
        imgContent
      )}

      {/* NSFW 提示 */}
      {blur && <NsfwSign />}

      {/* 底部文件名悬浮 */}
      <div className="absolute bottom-0 left-0 right-0 p-2 bg-linear-to-t from-black/70 to-transparent opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
        <p className="text-xs text-white truncate">{file.metadata?.fileName}</p>
      </div>
    </div>
  );
});
