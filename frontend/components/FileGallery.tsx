"use client";

import {
  useActiveBucket,
  useFilteredFiles,
  useFileDataStore,
  useFileQueryStore,
  useFileUIStore,
} from "@/stores/file";
import { FileCard } from "@/components/file-card";
import { ViewModeToggle } from "@/components/ViewModeToggle";
import { SortTypeDropdown } from "@/components/SortTypeDropdown";
import { FilterDropdown } from "@/components/FilterDropdown";
import { Pagination } from "@/components/Pagination";
import { ViewMode } from "@/lib/types";
import { ChevronDown, Loader2, CircleAlert, Ellipsis } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MasonryGrid } from "./masonry/MasonryGrid";
import { PhotoProvider } from "react-photo-view";
import { PhotoToolbar } from "./FileImagePreview";
import { useCallback, useEffect, useMemo, useRef, useTransition } from "react";

function FileViewRenderer({
  viewMode,
  files,
  masonryResetKey,
}: {
  viewMode: ViewMode;
  files: any[];
  masonryResetKey: string;
}) {
  if (viewMode === ViewMode.Grid) {
    return (
      // 100%缩放时每行5个文件；首屏前 6 张提高加载优先级
      <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(320px,1fr))]">
        {files.map((file, index) => (
          <FileCard key={file.name} file={file} priority={index < 6} />
        ))}
      </div>
    );
  }

  if (viewMode === ViewMode.Masonry) {
    return (
      <div className="w-full min-w-0">
        <MasonryGrid files={files} resetKey={masonryResetKey} />
      </div>
    );
  }

  // 列表模式
  return (
    <div className="space-y-2">
      {files.map((file) => (
        <FileCard key={file.name} file={file} listView />
      ))}
    </div>
  );
}

export function FileGallery() {
  const viewMode = useFileUIStore((s) => s.viewMode);
  const itemsPerPage = useFileUIStore((s) => s.itemsPerPage);
  const setItemsPerPage = useFileUIStore((s) => s.setItemsPerPage);
  const currentPage = useFileUIStore((s) => s.currentPage);
  const setCurrentPage = useFileUIStore((s) => s.setCurrentPage);

  const activeType = useFileDataStore((s) => s.activeType);
  const listVersion = useFileDataStore((s) => s.listVersion);
  const fetchNextPage = useFileDataStore((s) => s.fetchNextPage);
  const fetchAllRemaining = useFileDataStore((s) => s.fetchAllRemaining);

  const searchQuery = useFileQueryStore((s) => s.searchQuery);
  const filterLiked = useFileQueryStore((s) => s.filterLiked);
  const filterTags = useFileQueryStore((s) => s.filterTags);
  const filterDateRange = useFileQueryStore((s) => s.filterDateRange);
  const sortType = useFileQueryStore((s) => s.sortType);
  const sortOrder = useFileQueryStore((s) => s.sortOrder);

  const files = useFilteredFiles();
  const bucket = useActiveBucket();
  const [, startTransition] = useTransition();
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const hasActiveFilter = Boolean(
    searchQuery.trim() ||
    filterLiked ||
    filterTags.length > 0 ||
    filterDateRange.start ||
    filterDateRange.end
  );

  // 当筛选条件变化时，重置页码到第一页
  useEffect(() => {
    setCurrentPage(0);
  }, [searchQuery, filterLiked, filterTags, filterDateRange, setCurrentPage]);

  const handlePageChange = useCallback(
    (selectedItem: { selected: number }) => {
      startTransition(() => {
        setCurrentPage(selectedItem.selected);
      });
    },
    [setCurrentPage]
  );

  const handleItemsPerPageChange = useCallback(
    (size: number) => {
      startTransition(() => {
        setItemsPerPage(size);
      });
    },
    [setItemsPerPage]
  );

  const handleLoadMore = useCallback(() => {
    startTransition(() => {
      void fetchNextPage();
    });
  }, [fetchNextPage]);

  // 瀑布流滚动接近底部时自动预加载下一页，避免手动点击卡顿
  useEffect(() => {
    if (
      viewMode !== ViewMode.Masonry ||
      !bucket.hasMore ||
      bucket.error ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }

    const node = sentinelRef.current;
    if (!node) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          startTransition(() => {
            void fetchNextPage();
          });
        }
      },
      { rootMargin: "600px" }
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, [viewMode, bucket.hasMore, bucket.error, fetchNextPage, files.length]);

  const masonryResetKey = useMemo(
    () =>
      `${activeType}|${listVersion}|${sortType}|${sortOrder}|${searchQuery}|${filterLiked}|${filterTags.join(",")}|${filterDateRange.start ?? ""}|${filterDateRange.end ?? ""}|${files[0]?.name ?? "empty"}`,
    [
      activeType,
      listVersion,
      sortType,
      sortOrder,
      searchQuery,
      filterLiked,
      filterTags,
      filterDateRange.start,
      filterDateRange.end,
      files,
    ]
  );

  const offset = currentPage * itemsPerPage;
  const currentFiles =
    viewMode === ViewMode.Masonry
      ? files
      : files.slice(offset, offset + itemsPerPage);

  return (
    <PhotoProvider
      maskOpacity={0.85}
      toolbarRender={(props) => <PhotoToolbar {...props} />}
    >
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-2 text-sm text-foreground/50">
          <span>
            {bucket.hasMore
              ? hasActiveFilter
                ? `已加载中匹配 ${files.length} / ${bucket.items.length} 个（仍有未加载）`
                : `已加载 ${files.length} 个文件（还有更多）`
              : `${files.length} 个文件`}
          </span>
          {bucket.refreshing && (
            <Loader2
              className="h-3.5 w-3.5 animate-spin text-foreground/40"
              aria-label="后台同步中"
            />
          )}
          {bucket.hasMore && (
            <Button
              onClick={handleLoadMore}
              disabled={bucket.loading}
              variant="ghost"
              size="sm"
              title={
                bucket.loading
                  ? "加载中"
                  : bucket.error
                    ? "加载失败，点击重试"
                    : "加载更多"
              }
              className="h-8 w-8 p-0 border-primary/30 text-primary hover:bg-primary/10 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {bucket.loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : bucket.error ? (
                <CircleAlert className="h-4 w-4" />
              ) : (
                <Ellipsis className="h-4 w-4" />
              )}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <FilterDropdown />
          <SortTypeDropdown />
          <ViewModeToggle />
        </div>
      </div>

      {hasActiveFilter && bucket.hasMore && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/25 bg-primary/5 px-4 py-2.5 text-xs text-foreground/80">
          <span>
            当前仅在已加载的 {bucket.items.length}{" "}
            个文件中搜索/筛选，可能遗漏更早的文件。
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => fetchAllRemaining()}
            disabled={bucket.loading}
            className="h-7 px-3 text-xs border-primary/40 text-primary hover:bg-primary/10"
          >
            {bucket.loading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                加载中...
              </>
            ) : (
              "加载全部以搜全"
            )}
          </Button>
        </div>
      )}

      <FileViewRenderer
        viewMode={viewMode}
        files={currentFiles}
        masonryResetKey={masonryResetKey}
      />

      {viewMode !== ViewMode.Masonry && (
        <Pagination
          totalItems={files.length}
          itemsPerPage={itemsPerPage}
          currentPage={currentPage}
          hasMore={bucket.hasMore}
          loading={bucket.loading}
          error={bucket.error}
          onPageChange={handlePageChange}
          onLoadMore={handleLoadMore}
          onItemsPerPageChange={handleItemsPerPageChange}
        />
      )}

      {viewMode === ViewMode.Masonry && bucket.hasMore && (
        <div ref={sentinelRef} className="flex justify-center py-8">
          <button
            onClick={handleLoadMore}
            disabled={bucket.loading}
            title={
              bucket.loading
                ? "加载中"
                : bucket.error
                  ? "加载失败，点击重试"
                  : "加载更多"
            }
            className="px-6 py-2 bg-primary/20 text-primary rounded-lg hover:bg-primary/30 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-2 text-sm"
          >
            {bucket.loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                加载中...
              </>
            ) : bucket.error ? (
              <>
                <CircleAlert className="h-4 w-4" />
                加载失败，点击重试
              </>
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>
        </div>
      )}
    </PhotoProvider>
  );
}
