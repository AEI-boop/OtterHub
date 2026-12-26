"use client";

import { Skeleton } from "@/components/ui/skeleton";
import { ViewMode } from "@/lib/types";

interface FileGallerySkeletonProps {
  viewMode: ViewMode;
}

const MASONRY_HEIGHTS = [
  "h-56",
  "h-72",
  "h-44",
  "h-64",
  "h-52",
  "h-80",
  "h-48",
  "h-60",
];

export function FileGallerySkeleton({ viewMode }: FileGallerySkeletonProps) {
  return (
    <div aria-busy="true" aria-label="Loading files">
      {/* Toolbar skeleton */}
      <div className="flex items-center justify-between mb-6">
        <Skeleton className="h-5 w-32 bg-secondary/40" />
        <div className="flex items-center gap-2">
          <Skeleton className="h-9 w-20 rounded-md bg-secondary/40" />
          <Skeleton className="h-9 w-20 rounded-md bg-secondary/40" />
          <Skeleton className="h-9 w-24 rounded-md bg-secondary/40" />
        </div>
      </div>

      {viewMode === ViewMode.Masonry ? (
        <div className="columns-2 md:columns-3 xl:columns-4 gap-4 space-y-4">
          {MASONRY_HEIGHTS.map((height, idx) => (
            <div key={idx} className="break-inside-avoid">
              <Skeleton
                className={`w-full ${height} rounded-xl bg-secondary/30 border border-glass-border/40`}
              />
            </div>
          ))}
        </div>
      ) : viewMode === ViewMode.List ? (
        <div className="space-y-2">
          {Array.from({ length: 8 }).map((_, idx) => (
            <div
              key={idx}
              className="flex items-center gap-4 px-4 py-3 rounded-md border border-glass-border/40 bg-glass-bg/40"
            >
              <Skeleton className="h-5 w-5 rounded bg-secondary/40 shrink-0" />
              <div className="flex-1 space-y-2 min-w-0">
                <Skeleton className="h-4 w-2/5 bg-secondary/40" />
                <Skeleton className="h-3 w-1/4 bg-secondary/30" />
              </div>
              <Skeleton className="h-8 w-16 rounded-md bg-secondary/30 shrink-0" />
            </div>
          ))}
        </div>
      ) : (
        <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(320px,1fr))]">
          {Array.from({ length: 10 }).map((_, idx) => (
            <Skeleton
              key={idx}
              className="aspect-square w-full rounded-xl bg-secondary/30 border border-glass-border/40"
            />
          ))}
        </div>
      )}
    </div>
  );
}
