import { Music, Video, FileText } from "lucide-react";
import { shouldBlur, shouldLoadImage, cn } from "@/lib/utils";
import { getFileUrl } from "@/lib/api";
import { FileTag, FileType } from "@shared/types";
import { FileImagePreview } from "../FileImagePreview";
import { ImageLoadMode } from "@/lib/types";
import { useGeneralSettingsStore } from "@/stores/general-store";

export const ICON_DISPLAY_SIZE = "h-18 w-18";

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
  priority?: boolean;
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
  priority = false,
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
    return (
      <FileImagePreview
        src={imgSrc || getFileUrl(fileKey)}
        alt={fileKey}
        fileKey={fileKey}
        shouldLoad={load}
        shouldBlur={blur}
        canPreview={canPreview}
        priority={priority}
      />
    );
  }

  if (fileType === FileType.Video) {
    // 保留视频封面图能力（Telegram video thumbnail）
    if (thumbUrl) {
      return (
        <img
          src={thumbUrl}
          alt={fileKey}
          loading={priority ? "eager" : "lazy"}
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
