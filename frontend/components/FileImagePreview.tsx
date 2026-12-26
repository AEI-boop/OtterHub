"use client";

import { useEffect, useRef, useState } from "react";
import { PhotoView } from "react-photo-view";
import { Image, ZoomIn, ZoomOut, RotateCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { useFileUIStore } from "@/stores/file";

interface FileImagePreviewProps {
  src: string;
  alt?: string;
  fileKey: string;
  shouldLoad: boolean;
  shouldBlur: boolean;
  canPreview: boolean;
  iconClassName?: string;
  className?: string;
  priority?: boolean;
}

export function PhotoToolbar({ rotate, onRotate, scale, onScale }: any) {
  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon"
        onClick={() => onScale(scale + 0.2)}
        className="text-white/80 hover:text-foreground hover:bg-secondary/50 backdrop-blur-sm"
      >
        <ZoomIn className="h-5 w-5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        onClick={() => onScale(scale - 0.2)}
        className="text-white/80 hover:text-foreground hover:bg-secondary/50 backdrop-blur-sm"
      >
        <ZoomOut className="h-5 w-5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        onClick={() => onRotate(rotate + 90)}
        className="text-white/80 hover:text-foreground hover:bg-secondary/50 backdrop-blur-sm"
      >
        <RotateCw className="h-5 w-5" />
      </Button>
    </div>
  );
}

export function FileImagePreview({
  src,
  alt,
  fileKey,
  shouldLoad,
  shouldBlur,
  canPreview,
  iconClassName = "h-16 w-16 text-blue-300",
  priority = false,
}: FileImagePreviewProps) {
  const isForced = useFileUIStore((s) => s.forceLoadFiles.includes(fileKey));
  const addForceLoadFile = useFileUIStore((s) => s.addForceLoadFile);
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const isLoaded = shouldLoad || isForced;

  useEffect(() => {
    if (isLoaded && imgRef.current?.complete) {
      setLoaded(true);
    }
  }, [src, isLoaded]);

  const img = isLoaded ? (
    <img
      ref={imgRef}
      src={src}
      alt={alt}
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : "auto"}
      decoding="async"
      onLoad={() => setLoaded(true)}
      onError={() => setLoaded(true)}
      className={cn(
        "w-full h-full object-cover transition-opacity duration-200",
        loaded ? "opacity-100" : "opacity-0",
        shouldBlur ? "blur-xl scale-110" : "blur-0 scale-100",
        !shouldBlur && canPreview && "cursor-zoom-in"
      )}
    />
  ) : (
    <div
      className="flex items-center justify-center w-full h-full cursor-pointer hover:bg-white/5 transition-colors group"
      onClick={(e) => {
        e.stopPropagation();
        addForceLoadFile(fileKey);
      }}
      title="点击加载图片"
    >
      <Image
        className={cn(
          iconClassName,
          "group-hover:opacity-80 transition-opacity"
        )}
        aria-label="点击加载图片"
      />
    </div>
  );

  // 只有：加载了图片 + 允许预览 + 非模糊状态 才启用 PhotoView
  if (isLoaded && canPreview && !shouldBlur) {
    return <PhotoView src={src}>{img}</PhotoView>;
  }

  return img;
}
