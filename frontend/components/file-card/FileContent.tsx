import { Music, Video, FileText } from "lucide-react";
import { shouldBlur, shouldLoadImage, cn } from "@/lib/utils";
import { getFileUrl } from "@/lib/api";
import { API_URL } from "@/lib/api/config";
import { FileTag, FileType } from "@shared/types";
import { FileImagePreview } from "../FileImagePreview";
import { ImageLoadMode } from "@/lib/types";
import { useGeneralSettingsStore } from "@/stores/general-store";

export const ICON_DISPLAY_SIZE = "h-18 w-18";

function resolveThumbUrl(thumbUrl?: string): string | undefined {
  if (!thumbUrl) return undefined;
  if (/^https?:\/\//i.test(thumbUrl)) return thumbUrl;
  return `${API_URL}${thumbUrl}`;
}

interface FileContentProps {
  fileType: FileType;
  fileKey: string;
  safeMode: boolean;
  canPreview: boolean;
  tags?: FileTag[];
  fileSize?: number;
  imageLoadMode: ImageLoadMode;
  thumbUrl?: string;
  className?: string;
  imgSrc?: string;
}

export function FileContent({
  fileType,
  fileKey,
  safeMode,
  canPreview,
  tags,
  fileSize,
  imageLoadMode,
  thumbUrl,
  className,
  imgSrc,
}: FileContentProps) {
  const dataSaverThreshold = useGeneralSettingsStore(
    (s) => s.dataSaverThreshold
  );
  const blur = shouldBlur({ safeMode, tags });
  const load = shouldLoadImage({
    fileType,
    imageLoadMode,
    fileSize,
    threshold: dataSaverThreshold * 1024 * 1024,
  });

  if (fileType === FileType.Image) {
    // 统一经由 FileImagePreview：列表优先展示缩略图、点击 PhotoView 查看原图，
    // 并完整遵守无图/省流与安全模式（NSFW 遮罩）策略。
    return (
      <FileImagePreview
        src={imgSrc || getFileUrl(fileKey)}
        thumbSrc={resolveThumbUrl(thumbUrl)}
        alt={fileKey}
        fileKey={fileKey}
        shouldLoad={load}
        shouldBlur={blur}
        canPreview={canPreview}
      />
    );
  }

  if (fileType === FileType.Video) {
    // 如果有缩略图，显示缩略图
    const resolvedThumb = resolveThumbUrl(thumbUrl);
    if (resolvedThumb) {
      return (
        <img
          src={resolvedThumb}
          alt={fileKey}
          loading="lazy"
          decoding="async"
          className={cn(
            "w-full h-full object-cover transition-all duration-300",
            blur ? "blur-xl scale-110" : "blur-0 scale-100"
          )}
        />
      );
    }
    return <Video className={`text-purple-300 ${className}`} />;
  }

  if (fileType === FileType.Audio) {
    return <Music className={`text-emerald-300 ${className}`} />;
  }

  return <FileText className={`text-amber-300 ${className}`} />;
}
