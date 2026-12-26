"use client";

import { memo } from "react";
import { FileItem, FileType } from "@shared/types";
import { FileCardList } from "./FileCardList";
import { FileCardGrid } from "./FileCardGrid";
import { useFileCardActions } from "./hooks";

interface FileCardProps {
  file: FileItem;
  activeType?: FileType;
  listView?: boolean;
  masonryView?: boolean;
  priority?: boolean;
}

export const FileCard = memo(function FileCard({
  file,
  listView = false,
  priority = false,
}: FileCardProps) {
  const actions = useFileCardActions(file);
  const { isIncompleteUpload, inputRef, handleResumeFileSelect } = actions;

  return (
    <>
      {listView ? (
        <FileCardList file={file} actions={actions} />
      ) : (
        <FileCardGrid file={file} actions={actions} priority={priority} />
      )}

      {/* 隐藏的文件输入框，用于继续上传 */}
      {isIncompleteUpload && (
        <input
          ref={inputRef}
          type="file"
          className="hidden"
          onChange={handleResumeFileSelect}
        />
      )}
    </>
  );
});
