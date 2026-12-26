const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");
const { ZipReader, BlobReader, TextWriter } = require("@zip.js/zip.js");

function loadTsModule(
  entryRelPath,
  tsconfigRelPath = "functions/tsconfig.json"
) {
  const code = esbuild.buildSync({
    entryPoints: [path.join(__dirname, "..", entryRelPath)],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    tsconfig: path.join(__dirname, "..", tsconfigRelPath),
    write: false,
    logLevel: "silent",
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function("module", "exports", "require", code)(mod, mod.exports, require);
  return mod.exports;
}

const sharedUtils = loadTsModule("functions/utils/db-adapter/shared-utils.ts");
const { TGAdapter } = loadTsModule("functions/utils/db-adapter/tg-adapter.ts");
const { createZipDownloadResponse, deduplicateFileName } = loadTsModule(
  "functions/utils/zip-download.ts"
);
const bucketCache = loadTsModule(
  "frontend/lib/utils/bucket-cache.ts",
  "frontend/tsconfig.json"
);

describe("Batch A unit regressions", function () {
  describe("parseRangeHeader & isUnsatisfiableByteRange", function () {
    it("parses normal, open-ended, clamped, and suffix byte ranges", function () {
      assert.deepEqual(sharedUtils.parseRangeHeader("bytes=2-5", 10), {
        start: 2,
        end: 5,
      });
      assert.deepEqual(sharedUtils.parseRangeHeader("bytes=4-", 10), {
        start: 4,
        end: 9,
      });
      assert.deepEqual(sharedUtils.parseRangeHeader("bytes=5-999", 10), {
        start: 5,
        end: 9,
      });
      assert.deepEqual(sharedUtils.parseRangeHeader("bytes=-4", 10), {
        start: 6,
        end: 9,
      });
      assert.deepEqual(sharedUtils.parseRangeHeader("bytes=-99", 10), {
        start: 0,
        end: 9,
      });
    });

    it("rejects invalid and out-of-range byte ranges", function () {
      assert.equal(sharedUtils.parseRangeHeader("bytes=-0", 10), null);
      assert.equal(sharedUtils.parseRangeHeader("bytes=10-", 10), null);
      assert.equal(sharedUtils.parseRangeHeader("bytes=5-2", 10), null);
      assert.equal(sharedUtils.parseRangeHeader("bytes=-", 10), null);
      assert.equal(sharedUtils.parseRangeHeader("bytes=0-1", 0), null);
      assert.equal(sharedUtils.parseRangeHeader("bytes=0-1, 3-4", 10), null);

      assert.equal(sharedUtils.isUnsatisfiableByteRange("bytes=10-"), true);
      assert.equal(
        sharedUtils.isUnsatisfiableByteRange("bytes=0-1, 3-4"),
        false
      );
      assert.equal(sharedUtils.isUnsatisfiableByteRange(null), false);
    });
  });

  describe("TGAdapter.getMergedFile cross-chunk Range prefetch", function () {
    let originalFetch;
    let originalCaches;

    beforeEach(function () {
      originalFetch = globalThis.fetch;
      originalCaches = globalThis.caches;
      const store = new Map();
      globalThis.caches = {
        open: async () => ({
          match: async (req) => store.get(req.url)?.clone() ?? undefined,
          put: async (req, res) => {
            store.set(req.url, res.clone());
          },
          delete: async (req) => store.delete(req.url),
        }),
      };
    });

    afterEach(function () {
      globalThis.fetch = originalFetch;
      globalThis.caches = originalCaches;
    });

    function makeEnv() {
      const chunk0 = "0123456789"; // 10 bytes
      const chunk1 = "ABCDEFG"; // 7 bytes
      const chunks = [
        { idx: 0, file_id: "tg_c0", size: chunk0.length },
        { idx: 1, file_id: "tg_c1", size: chunk1.length },
      ];
      const metadata = {
        fileName: "merged.bin",
        fileSize: chunk0.length + chunk1.length,
        uploadedAt: Date.now(),
        liked: false,
        chunkInfo: { total: 2, uploadedIndices: [0, 1] },
      };
      const fileData = {
        "files/c0.bin": Buffer.from(chunk0),
        "files/c1.bin": Buffer.from(chunk1),
      };
      const recordedRanges = [];

      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes("/getFile?file_id=tg_c0")) {
          return Response.json({
            ok: true,
            result: { file_path: "files/c0.bin" },
          });
        }
        if (u.includes("/getFile?file_id=tg_c1")) {
          return Response.json({
            ok: true,
            result: { file_path: "files/c1.bin" },
          });
        }
        const match = /\/(files\/c[01]\.bin)$/.exec(u);
        if (match) {
          const rangeHeader = init?.headers?.Range || init?.headers?.range;
          recordedRanges.push({ file: match[1], range: rangeHeader });
          const buf = fileData[match[1]];
          const rm = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader || "");
          if (!rm) return new Response(buf, { status: 200 });
          const s = Number(rm[1]);
          const e = Number(rm[2]);
          return new Response(buf.subarray(s, e + 1), {
            status: 206,
            headers: { "Content-Range": `bytes ${s}-${e}/${buf.length}` },
          });
        }
        return new Response("not found", { status: 404 });
      };

      const env = {
        TG_BOT_TOKEN: "test-bot-token",
        oh_file_url: {
          getWithMetadata: async () => ({
            value: JSON.stringify(chunks),
            metadata,
          }),
          list: async () => ({ keys: [], list_complete: true }),
        },
      };
      return { env, recordedRanges };
    }

    it("sends exact per-chunk Range headers when prefetching next chunk", async function () {
      const { env, recordedRanges } = makeEnv();
      const adapter = new TGAdapter(env, "oh_file_url");
      const req = new Request("http://localhost/file/doc:chunk_abc.bin", {
        headers: { Range: "bytes=6-14" },
      });

      const resp = await adapter.get("doc:chunk_abc.bin", req);
      assert.equal(resp.status, 206);
      assert.equal(resp.headers.get("Content-Range"), "bytes 6-14/17");
      assert.equal(resp.headers.get("Content-Length"), "9");
      assert.equal(await resp.text(), "6789ABCDE");

      assert.deepEqual(recordedRanges, [
        { file: "files/c0.bin", range: "bytes=6-9" },
        { file: "files/c1.bin", range: "bytes=0-4" },
      ]);
    });

    it("returns 416 for unsatisfiable Range requests", async function () {
      const { env } = makeEnv();
      const adapter = new TGAdapter(env, "oh_file_url");
      const req = new Request("http://localhost/file/doc:chunk_abc.bin", {
        headers: { Range: "bytes=100-200" },
      });

      const resp = await adapter.get("doc:chunk_abc.bin", req);
      assert.equal(resp.status, 416);
      assert.equal(resp.headers.get("Content-Range"), "bytes */17");
    });

    it("serves suffix Range requests accurately", async function () {
      const { env, recordedRanges } = makeEnv();
      const adapter = new TGAdapter(env, "oh_file_url");
      const req = new Request("http://localhost/file/doc:chunk_abc.bin", {
        headers: { Range: "bytes=-4" },
      });

      const resp = await adapter.get("doc:chunk_abc.bin", req);
      assert.equal(resp.status, 206);
      assert.equal(resp.headers.get("Content-Range"), "bytes 13-16/17");
      assert.equal(await resp.text(), "DEFG");
      assert.deepEqual(recordedRanges, [
        { file: "files/c1.bin", range: "bytes=3-6" },
      ]);
    });
  });

  describe("createZipDownloadResponse streaming & deduplication", function () {
    it("deduplicates colliding file names and preserves all entry contents", async function () {
      const used = new Set();
      assert.equal(deduplicateFileName("dup.txt", used), "dup.txt");
      assert.equal(deduplicateFileName("dup.txt", used), "dup (1).txt");
      assert.equal(deduplicateFileName("DUP.TXT", used), "DUP (2).TXT");

      let completed = false;
      const files = [
        { key: "doc:1.txt", name: "dup.txt", size: 5, mimeType: "text/plain" },
        { key: "doc:2.txt", name: "dup.txt", size: 6, mimeType: "text/plain" },
      ];
      const db = {
        get: async (key) =>
          new Response(key === "doc:1.txt" ? "first" : "second", {
            status: 200,
            headers: { "Content-Type": "text/plain" },
          }),
      };

      const zipResp = await createZipDownloadResponse(
        files,
        db,
        "http://localhost/share/abc/download-all",
        "bundle",
        async () => {
          completed = true;
        }
      );
      assert.equal(zipResp.status, 200);
      assert.equal(zipResp.headers.get("Content-Type"), "application/zip");

      const zipBlob = await zipResp.blob();
      assert.equal(completed, true);

      const reader = new ZipReader(new BlobReader(zipBlob));
      const entries = await reader.getEntries();
      const map = {};
      for (const entry of entries) {
        map[entry.filename] = await entry.getData(new TextWriter());
      }
      await reader.close();

      assert.deepEqual(map, {
        "dup.txt": "first",
        "dup (1).txt": "second",
      });
    });
  });

  describe("TGAdapter.get tgpath cache write waitUntil handling", function () {
    let originalFetch;
    let originalCaches;
    let cacheStore;
    let cachePutCount;

    beforeEach(function () {
      originalFetch = globalThis.fetch;
      originalCaches = globalThis.caches;
      cacheStore = new Map();
      cachePutCount = 0;
      globalThis.caches = {
        open: async () => ({
          match: async (req) => cacheStore.get(req.url)?.clone() ?? undefined,
          put: async (req, res) => {
            cachePutCount++;
            await new Promise((r) => setTimeout(r, 15));
            cacheStore.set(req.url, res.clone());
          },
          delete: async (req) => cacheStore.delete(req.url),
        }),
      };
    });

    afterEach(function () {
      globalThis.fetch = originalFetch;
      globalThis.caches = originalCaches;
    });

    function makeSingleEnv() {
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes("/getFile?file_id=tg_single_1")) {
          return Response.json({
            ok: true,
            result: { file_path: "files/single.bin" },
          });
        }
        if (u.endsWith("/files/single.bin")) {
          return new Response("hello-single", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const metadata = {
        fileName: "single.bin",
        fileSize: 12,
        uploadedAt: Date.now(),
        liked: false,
      };
      return {
        env: {
          TG_BOT_TOKEN: "test-bot-token",
          oh_file_url: {
            getWithMetadata: async () => ({ value: "", metadata }),
          },
        },
        prefetched: { value: "", metadata },
      };
    }

    it("registers tgpath cache write with waitUntil when provided", async function () {
      const { env, prefetched } = makeSingleEnv();
      const adapter = new TGAdapter(env, "oh_file_url");
      const pending = [];
      const resp = await adapter.get(
        "doc:tg_single_1.bin",
        new Request("http://localhost/file/doc:tg_single_1.bin"),
        prefetched,
        (p) => pending.push(p)
      );

      assert.equal(resp.status, 200);
      assert.equal(await resp.text(), "hello-single");
      assert.equal(pending.length, 1);
      await Promise.all(pending);
      assert.equal(cachePutCount, 1);
      assert.equal(cacheStore.size, 1);
    });

    it("awaits tgpath cache write when waitUntil is omitted", async function () {
      const { env, prefetched } = makeSingleEnv();
      const adapter = new TGAdapter(env, "oh_file_url");
      const resp = await adapter.get(
        "doc:tg_single_1.bin",
        new Request("http://localhost/file/doc:tg_single_1.bin"),
        prefetched
      );

      assert.equal(resp.status, 200);
      assert.equal(await resp.text(), "hello-single");
      assert.equal(cachePutCount, 1);
      assert.equal(cacheStore.size, 1);
    });
  });

  describe("frontend bucket-cache helper", function () {
    let originalWindow;

    beforeEach(function () {
      originalWindow = globalThis.window;
      const store = new Map();
      globalThis.window = {
        sessionStorage: {
          getItem: (k) => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
          removeItem: (k) => store.delete(k),
        },
      };
    });

    afterEach(function () {
      globalThis.window = originalWindow;
    });

    it("stores, reads, clears snapshots and skips trash bucket", function () {
      const snap = {
        items: [
          {
            name: "img:1.png",
            metadata: {
              fileName: "1.png",
              fileSize: 100,
              uploadedAt: 1,
              liked: false,
            },
          },
        ],
        cursor: "cursor-page-1",
        hasMore: true,
        savedAt: 123,
      };

      bucketCache.writeBucketCache("img", snap);
      assert.deepEqual(bucketCache.readBucketCache("img"), snap);

      // Trash must never be cached
      bucketCache.writeBucketCache("trash", snap);
      assert.equal(bucketCache.readBucketCache("trash"), null);

      bucketCache.clearBucketCache();
      assert.equal(bucketCache.readBucketCache("img"), null);
    });
  });
});
