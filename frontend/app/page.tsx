"use client";

import { useEffect } from "react";
import dynamic from "next/dynamic";
import { FileUploadZone } from "@/components/FileUploadZone";
import { FileGallery } from "@/components/FileGallery";
import { FileGallerySkeleton } from "@/components/FileGallerySkeleton";
import { EmptyState } from "@/components/EmptyState";
import {
  useActiveBucket,
  useFileDataStore,
  useFileUIStore,
  useHasAnySelection,
} from "@/stores/file";
import { ViewMode } from "@/lib/types";
import { Footer } from "@/components/footer";
import { Header } from "@/components/header";
import { FloatingActionButton } from "@/components/FloatingActionButton";

const BatchOperationsBar = dynamic(
  () =>
    import("@/components/batch-operations/BatchOperationsBar").then(
      (m) => m.BatchOperationsBar
    ),
  { ssr: false }
);

export default function OtterHubPage() {
  const bucket = useActiveBucket();
  const hasAnySelection = useHasAnySelection();
  const initActiveBucket = useFileDataStore((s) => s.initActiveBucket);
  const viewMode = useFileUIStore((s) => s.viewMode);

  const isListOrGrid = viewMode === ViewMode.Grid || viewMode === ViewMode.List;

  const showBatchBar = hasAnySelection && isListOrGrid;

  const showSkeleton = !bucket.initialized && bucket.items.length === 0;
  const isEmpty =
    bucket.initialized && !bucket.loading && bucket.items.length === 0;

  useEffect(() => {
    initActiveBucket().catch((error) => {
      console.error("[OtterHubPage] init files failed:", error);
    });
  }, [initActiveBucket]);

  return (
    <div className="relative min-h-screen bg-linear-to-br from-gradient-from via-gradient-via to-gradient-to">
      <div className="relative z-10 flex min-h-screen flex-col">
        <Header />

        <main className="flex-1 p-6 md:p-8">
          <FileUploadZone />

          {showSkeleton ? (
            <FileGallerySkeleton viewMode={viewMode} />
          ) : isEmpty ? (
            <EmptyState />
          ) : (
            <FileGallery />
          )}
        </main>

        {showBatchBar && <BatchOperationsBar />}

        <FloatingActionButton />

        <Footer />
      </div>
    </div>
  );
}
