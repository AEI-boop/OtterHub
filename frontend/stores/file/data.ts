import { create } from "zustand";
import { persist } from "zustand/middleware";
import { ListFilesRequest, ViewMode } from "@/lib/types";
import { getFileList } from "@/lib/api";
import { getFileTypeFromKey } from "@/lib/utils/file";
import { useFileUIStore } from "./ui";
import {
  FileItem,
  FileMetadata,
  trashPrefix,
  FileType,
  TRASH_EXPIRATION_TTL,
} from "@shared/types";
import { storeKey } from "..";

const KV_FETCH_BATCH_SIZE = 200;
const BUCKET_CACHE_KEY = "oh_bucket_cache_v1";
const RECENT_UPLOAD_GRACE_MS = 60_000;

type CachedBucketSnapshot = {
  items: FileItem[];
  cursor?: string;
  hasMore: boolean;
  savedAt: number;
};

type FileBucket = {
  items: FileItem[];
  cursor?: string;
  hasMore: boolean;
  loading: boolean;
  refreshing: boolean;
  initialized: boolean;
  error: boolean;
};

function readBucketCache(type: FileType): CachedBucketSnapshot | null {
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

function writeBucketCache(type: FileType, bucket: FileBucket): void {
  if (typeof window === "undefined" || type === FileType.Trash) return;
  try {
    const raw = window.sessionStorage.getItem(BUCKET_CACHE_KEY);
    const existing = raw
      ? (JSON.parse(raw) as Partial<Record<FileType, CachedBucketSnapshot>>)
      : {};
    existing[type] = {
      items: bucket.items.slice(0, KV_FETCH_BATCH_SIZE),
      cursor: bucket.cursor,
      hasMore: bucket.hasMore,
      savedAt: Date.now(),
    };
    window.sessionStorage.setItem(BUCKET_CACHE_KEY, JSON.stringify(existing));
  } catch {
    // 忽略配额或隐私模式异常
  }
}

function clearBucketCache(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(BUCKET_CACHE_KEY);
  } catch {
    // 忽略异常
  }
}

/**
 * 按文件名合并本地和服务端文件列表
 */
function mergeByName(local: FileItem[], remote: FileItem[]): FileItem[] {
  const map = new Map<string, FileItem>();
  for (const item of local) map.set(item.name, item);
  for (const item of remote) map.set(item.name, item);
  return Array.from(map.values());
}

/** 保留最近 60 秒内本地新上传的条目，兼容 KV 最终一致性窗口 */
function keepRecentLocalItems(
  prevItems: FileItem[],
  remoteKeys: FileItem[]
): FileItem[] {
  const remoteNames = new Set(remoteKeys.map((item) => item.name));
  const now = Date.now();
  const recentLocal = prevItems.filter(
    (item) =>
      !remoteNames.has(item.name) &&
      typeof item.metadata?.uploadedAt === "number" &&
      now - item.metadata.uploadedAt < RECENT_UPLOAD_GRACE_MS
  );
  return recentLocal.length > 0 ? [...remoteKeys, ...recentLocal] : remoteKeys;
}

interface FileDataState {
  activeType: FileType;
  listVersion: number;
  buckets: Record<FileType, FileBucket>;

  // actions
  initActiveBucket: () => Promise<void>;
  setActiveType: (type: FileType) => Promise<void>;
  fetchNextPage: () => Promise<void>;
  fetchBucket: (type: FileType) => Promise<void>;
  refreshBucket: (type: FileType) => Promise<void>;
  fetchAllRemaining: (type?: FileType) => Promise<void>;

  addFileLocal: (file: FileItem, fileType: FileType) => void;
  deleteFilesLocal: (names: string[]) => void;
  deleteFilesLocalByType: (names: string[], type: FileType) => void;
  moveToTrashLocal: (file: FileItem) => Promise<void>;
  restoreFromTrashLocal: (file: FileItem) => Promise<void>;
  updateFileMetadata: (name: string, metadata: FileMetadata) => void;
  resetBuckets: () => void;
}

const emptyBucket = (): FileBucket => ({
  items: [],
  cursor: undefined,
  hasMore: true,
  loading: false,
  refreshing: false,
  initialized: false,
  error: false,
});

export const useFileDataStore = create<FileDataState>()(
  persist(
    (set, get) => ({
      activeType: FileType.Image,
      listVersion: 0,
      buckets: {
        [FileType.Image]: emptyBucket(),
        [FileType.Audio]: emptyBucket(),
        [FileType.Video]: emptyBucket(),
        [FileType.Document]: emptyBucket(),
        [FileType.Trash]: emptyBucket(),
      },

      initActiveBucket: async () => {
        const type = get().activeType;
        const current = get().buckets[type];

        if (!current.initialized) {
          const cached = readBucketCache(type);
          if (cached) {
            set((state) => ({
              buckets: {
                ...state.buckets,
                [type]: {
                  ...state.buckets[type],
                  items: cached.items,
                  cursor: cached.cursor,
                  hasMore: cached.hasMore,
                  initialized: true,
                  loading: false,
                  error: false,
                },
              },
            }));
            await get().refreshBucket(type);
            return;
          }
          await get().fetchBucket(type);
          return;
        }

        await get().refreshBucket(type);
      },

      setActiveType: async (type) => {
        const { activeType } = get();
        const { viewMode } = useFileUIStore.getState();
        if (
          activeType === FileType.Image &&
          type !== FileType.Image &&
          viewMode === ViewMode.Masonry
        ) {
          useFileUIStore.setState({ viewMode: ViewMode.Grid });
        }
        set({ activeType: type });

        const bucket = get().buckets[type];
        if (!bucket.initialized) {
          const cached = readBucketCache(type);
          if (cached) {
            set((state) => ({
              buckets: {
                ...state.buckets,
                [type]: {
                  ...state.buckets[type],
                  items: cached.items,
                  cursor: cached.cursor,
                  hasMore: cached.hasMore,
                  initialized: true,
                  loading: false,
                  error: false,
                },
              },
            }));
            await get().refreshBucket(type);
            return;
          }
          await get().fetchBucket(type);
          return;
        }

        await get().refreshBucket(type);
      },

      fetchNextPage: async () => {
        const { activeType } = get();
        await get().fetchBucket(activeType);
      },

      fetchBucket: async (type) => {
        const { buckets } = get();
        const bucket = buckets[type];

        if (bucket.loading || !bucket.hasMore) return;

        set((state) => ({
          buckets: {
            ...state.buckets,
            [type]: { ...state.buckets[type], loading: true, error: false },
          },
        }));

        try {
          const { itemsPerPage } = useFileUIStore.getState();
          const batchLimit = Math.min(
            1000,
            Math.max(itemsPerPage, KV_FETCH_BATCH_SIZE)
          );
          const params: ListFilesRequest = {
            fileType: type,
            limit: batchLimit.toString(),
          };
          if (bucket.cursor) params.cursor = bucket.cursor;

          const data = await getFileList(params);

          set((state) => {
            const prev = state.buckets[type];
            const nextItems =
              bucket.cursor !== undefined
                ? mergeByName(prev.items, data.keys)
                : keepRecentLocalItems(prev.items, data.keys);
            const nextBucket: FileBucket = {
              items: nextItems,
              cursor: data.cursor,
              hasMore: !data.list_complete,
              loading: false,
              refreshing: false,
              initialized: true,
              error: false,
            };
            writeBucketCache(type, nextBucket);
            return {
              buckets: {
                ...state.buckets,
                [type]: nextBucket,
              },
            };
          });
        } catch (error) {
          console.error(`Failed to fetch bucket ${type}:`, error);
          set((state) => ({
            buckets: {
              ...state.buckets,
              [type]: {
                ...state.buckets[type],
                loading: false,
                refreshing: false,
                initialized: true,
                error: true,
              },
            },
          }));
        }
      },

      refreshBucket: async (type) => {
        const bucket = get().buckets[type];
        if (bucket.loading || bucket.refreshing) return;

        set((state) => ({
          buckets: {
            ...state.buckets,
            [type]: { ...state.buckets[type], refreshing: true },
          },
        }));

        try {
          const { itemsPerPage } = useFileUIStore.getState();
          const batchLimit = Math.min(
            1000,
            Math.max(itemsPerPage, KV_FETCH_BATCH_SIZE)
          );
          const data = await getFileList({
            fileType: type,
            limit: batchLimit.toString(),
          });

          set((state) => {
            const prev = state.buckets[type];
            const nextItems = data.list_complete
              ? keepRecentLocalItems(prev.items, data.keys)
              : mergeByName(prev.items, data.keys);
            const wasSinglePage = prev.items.length <= batchLimit;
            const nextBucket: FileBucket = {
              ...prev,
              items: nextItems,
              cursor:
                data.list_complete || wasSinglePage ? data.cursor : prev.cursor,
              hasMore: data.list_complete
                ? false
                : wasSinglePage
                  ? !data.list_complete
                  : prev.hasMore,
              refreshing: false,
              initialized: true,
              error: false,
            };
            writeBucketCache(type, nextBucket);
            return {
              buckets: {
                ...state.buckets,
                [type]: nextBucket,
              },
            };
          });
        } catch (error) {
          console.warn(`Failed to refresh bucket ${type}:`, error);
          set((state) => ({
            buckets: {
              ...state.buckets,
              [type]: { ...state.buckets[type], refreshing: false },
            },
          }));
        }
      },

      fetchAllRemaining: async (targetType) => {
        const type = targetType ?? get().activeType;
        const initial = get().buckets[type];
        if (initial.loading || !initial.hasMore) return;

        set((state) => ({
          buckets: {
            ...state.buckets,
            [type]: { ...state.buckets[type], loading: true, error: false },
          },
        }));

        try {
          let cursor = get().buckets[type].cursor;
          let hasMore = get().buckets[type].hasMore;
          let accumulated = get().buckets[type].items;
          const maxBatches = 20;

          for (let i = 0; i < maxBatches && hasMore; i++) {
            const params: ListFilesRequest = {
              fileType: type,
              limit: "1000",
            };
            if (cursor) params.cursor = cursor;

            const data = await getFileList(params);
            accumulated = mergeByName(accumulated, data.keys);
            cursor = data.cursor;
            hasMore = !data.list_complete && Boolean(data.cursor);
          }

          set((state) => {
            const nextBucket: FileBucket = {
              items: accumulated,
              cursor,
              hasMore,
              loading: false,
              refreshing: false,
              initialized: true,
              error: false,
            };
            writeBucketCache(type, nextBucket);
            return {
              buckets: {
                ...state.buckets,
                [type]: nextBucket,
              },
            };
          });
        } catch (error) {
          console.error(`Failed to fetch all remaining for ${type}:`, error);
          set((state) => ({
            buckets: {
              ...state.buckets,
              [type]: {
                ...state.buckets[type],
                loading: false,
                refreshing: false,
                initialized: true,
                error: true,
              },
            },
          }));
        }
      },

      addFileLocal: (file, fileType) => {
        set((state) => {
          const nextBucket: FileBucket = {
            ...state.buckets[fileType],
            items: [...state.buckets[fileType].items, file],
          };
          writeBucketCache(fileType, nextBucket);
          return {
            buckets: {
              ...state.buckets,
              [fileType]: nextBucket,
            },
          };
        });
      },

      moveToTrashLocal: async (file: FileItem) => {
        const fileType = getFileTypeFromKey(file.name);
        get().deleteFilesLocalByType([file.name], fileType);
        const trashedFile: FileItem = {
          ...file,
          name: trashPrefix + file.name,
          // expiration 为绝对时间戳（秒）
          expiration: Math.floor(Date.now() / 1000) + TRASH_EXPIRATION_TTL,
        };
        get().addFileLocal(trashedFile, FileType.Trash);
      },

      restoreFromTrashLocal: async (file: FileItem) => {
        const originalKey = file.name.startsWith(trashPrefix)
          ? file.name.slice(trashPrefix.length)
          : file.name;
        const originalType = getFileTypeFromKey(originalKey);
        get().deleteFilesLocalByType([file.name], FileType.Trash);
        const { expiration: _expiration, ...rest } = file;
        const restoredFile: FileItem = {
          ...rest,
          name: originalKey,
        };
        get().addFileLocal(restoredFile, originalType);
      },

      deleteFilesLocal: (names: string[]) =>
        set((state) => {
          // 1. 更新 buckets
          const newBuckets = Object.entries(state.buckets).reduce(
            (acc, [type, bucket]) => {
              const nextBucket: FileBucket = {
                ...bucket,
                items: bucket.items.filter(
                  (item) => !names.includes(item.name)
                ),
              };
              writeBucketCache(type as FileType, nextBucket);
              acc[type as FileType] = nextBucket;
              return acc;
            },
            {} as Record<FileType, FileBucket>
          );

          // 2. 同步清理 selection
          const { selectedKeys } = useFileUIStore.getState();
          const newSelectedKeys = Object.entries(selectedKeys).reduce(
            (acc, [type, keys]) => {
              acc[type as FileType] = keys.filter(
                (key) => !names.includes(key)
              );
              return acc;
            },
            {} as Record<FileType, string[]>
          );
          useFileUIStore.setState({ selectedKeys: newSelectedKeys });

          return {
            listVersion: state.listVersion + 1,
            buckets: newBuckets,
          };
        }),

      deleteFilesLocalByType: (names: string[], type: FileType) =>
        set((state) => {
          // 1. 更新指定类型的 bucket
          const nextBucket: FileBucket = {
            ...state.buckets[type],
            items: state.buckets[type].items.filter(
              (item) => !names.includes(item.name)
            ),
          };
          writeBucketCache(type, nextBucket);
          const newBuckets = {
            ...state.buckets,
            [type]: nextBucket,
          };

          // 2. 同步清理该类型的 selection
          const { selectedKeys } = useFileUIStore.getState();
          const currentSelection = selectedKeys[type] || [];
          const newSelectedKeys = {
            ...selectedKeys,
            [type]: currentSelection.filter((key) => !names.includes(key)),
          };
          useFileUIStore.setState({ selectedKeys: newSelectedKeys });

          return {
            listVersion: state.listVersion + 1,
            buckets: newBuckets,
          };
        }),

      updateFileMetadata: (name, metadata) =>
        set((state) => {
          const newBuckets = Object.entries(state.buckets).reduce(
            (acc, [type, bucket]) => {
              const nextBucket: FileBucket = {
                ...bucket,
                items: bucket.items.map((item) =>
                  item.name === name ? { ...item, metadata } : item
                ),
              };
              if (bucket.items.some((item) => item.name === name)) {
                writeBucketCache(type as FileType, nextBucket);
              }
              acc[type as FileType] = nextBucket;
              return acc;
            },
            {} as Record<FileType, FileBucket>
          );
          return { buckets: newBuckets };
        }),

      resetBuckets: () => {
        clearBucketCache();
        set({
          listVersion: 0,
          buckets: {
            [FileType.Image]: emptyBucket(),
            [FileType.Audio]: emptyBucket(),
            [FileType.Video]: emptyBucket(),
            [FileType.Document]: emptyBucket(),
            [FileType.Trash]: emptyBucket(),
          },
        });
      },
    }),
    {
      name: storeKey.FileData,
      partialize: (state) => ({
        activeType: state.activeType,
      }),
    }
  )
);

export const useActiveBucket = () =>
  useFileDataStore((s) => s.buckets[s.activeType]);

export const useActiveItems = () =>
  useFileDataStore((s) => s.buckets[s.activeType].items);

export const useBucketItems = (type: FileType) =>
  useFileDataStore((s) => s.buckets[type].items);

/** 获取所有 buckets（用于跨类型操作） */
export const useFileBuckets = () => useFileDataStore((s) => s.buckets);
