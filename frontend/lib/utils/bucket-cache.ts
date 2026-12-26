import { FileItem, FileType } from "@shared/types";

export const BUCKET_CACHE_KEY = "oh_bucket_cache_v1";

export type CachedBucketSnapshot = {
  items: FileItem[];
  cursor?: string;
  hasMore: boolean;
  savedAt: number;
};

export function readBucketCache(type: FileType): CachedBucketSnapshot | null {
  if (typeof window === "undefined" || type === FileType.Trash) return null;
  try {
    const raw = window.sessionStorage.getItem(BUCKET_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<
      Record<FileType, CachedBucketSnapshot>
    >;
    const snap = parsed[type];
    if (!snap || !Array.isArray(snap.items)) return null;
    return snap;
  } catch {
    return null;
  }
}

export function writeBucketCache(
  type: FileType,
  snapshot: CachedBucketSnapshot
): void {
  if (typeof window === "undefined" || type === FileType.Trash) return;
  try {
    const raw = window.sessionStorage.getItem(BUCKET_CACHE_KEY);
    const existing = raw
      ? (JSON.parse(raw) as Partial<Record<FileType, CachedBucketSnapshot>>)
      : {};
    existing[type] = snapshot;
    window.sessionStorage.setItem(BUCKET_CACHE_KEY, JSON.stringify(existing));
  } catch {
    // 忽略配额或隐私模式异常
  }
}

export function clearBucketCache(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(BUCKET_CACHE_KEY);
  } catch {
    // 忽略异常
  }
}
