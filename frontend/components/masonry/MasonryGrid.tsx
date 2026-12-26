"use client";

import { useCallback, useEffect, useState } from "react";
import { Masonry } from "masonic";
import { MasonryImageCard } from "@/components/masonry/MasonryImageCard";
import { FileItem } from "@shared/types";

interface MasonryGridProps {
  files: FileItem[];
  resetKey?: string;
  columnGutter?: number;
  overscanBy?: number;
}

const RESPONSIVE_COLUMN_WIDTHS = {
  mobile: 180, // < 640px
  tablet: 240, // 640px - 1024px
  desktop: 300, // > 1024px
} as const;

export function MasonryGrid({
  files,
  resetKey,
  columnGutter = 16,
  overscanBy = 4,
}: MasonryGridProps) {
  const [columnWidth, setColumnWidth] = useState<number>(
    RESPONSIVE_COLUMN_WIDTHS.desktop
  );

  useEffect(() => {
    const update = () => {
      const w = window.innerWidth;
      if (w < 640) setColumnWidth(RESPONSIVE_COLUMN_WIDTHS.mobile);
      else if (w < 1024) setColumnWidth(RESPONSIVE_COLUMN_WIDTHS.tablet);
      else setColumnWidth(RESPONSIVE_COLUMN_WIDTHS.desktop);
    };

    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const renderCard = useCallback(
    ({ data }: { data: FileItem }) =>
      data ? <MasonryImageCard file={data} /> : null,
    []
  );

  // 追加更多条目时不改变 key，复用 Masonic 实例与测量缓存，避免整页闪烁重排；
  // 仅在切换分类、筛选、排序、删除或首项变更时通过 resetKey 重置缓存。
  const gridKey = resetKey ?? (files[0]?.name || "empty");

  return (
    <Masonry
      key={gridKey}
      items={files}
      itemKey={(item, idx) => item?.name ?? idx}
      render={renderCard}
      columnWidth={columnWidth}
      columnGutter={columnGutter}
      overscanBy={overscanBy}
      maxColumnWidth={400}
      itemHeightEstimate={300}
    />
  );
}
