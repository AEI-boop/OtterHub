var assert = require("assert");
const fs = require("fs");
const path = require("path");
const FormData = require("form-data");
const ts = require("typescript");
// Node 18+ 原生 FormData（支持 Blob append），与旧包区分命名
const NativeFormData = globalThis.FormData;

const API_URL = "http://127.0.0.1:8788";
const PASSWORD = "123456";
const API_TOKEN = "123456";
const trashPrefix = "trash:";

function loadPlainTsModule(filePath) {
  const source = fs.readFileSync(filePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const loaded = { exports: {} };
  new Function(
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    compiled
  )(loaded.exports, require, loaded, filePath, path.dirname(filePath));
  return loaded.exports;
}

const aiFetchHelpers = loadPlainTsModule(
  path.join(__dirname, "..", "functions", "utils", "ai", "fetch-safe.ts")
);
const shareExpiryHelpers = loadPlainTsModule(
  path.join(__dirname, "..", "functions", "utils", "share-expiry.ts")
);
const urlGuardHelpers = loadPlainTsModule(
  path.join(__dirname, "..", "functions", "utils", "proxy", "url-guard.ts")
);

describe("API Endpoints", function () {
  describe("AI API client security helpers", function () {
    it("rejects cross-origin redirects before forwarding Authorization", async function () {
      const calls = [];
      const fetcher = async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(null, {
          status: 302,
          headers: { Location: "https://collector.example/steal" },
        });
      };
      const controller = new AbortController();

      await assert.rejects(
        aiFetchHelpers.fetchWithValidatedRedirects(
          "https://api.example.com/v1/chat/completions",
          {
            method: "POST",
            headers: { Authorization: "Bearer test-secret" },
            body: "{}",
          },
          controller.signal,
          () => true,
          fetcher
        ),
        /跨域重定向已拒绝/
      );

      assert.equal(
        calls.length,
        1,
        "redirect target must not receive a request"
      );
      assert.equal(
        calls[0].init.headers.Authorization,
        "Bearer test-secret",
        "only the configured origin receives the credential"
      );
    });

    it("follows same-origin redirects and caps upstream response bytes", async function () {
      let calls = 0;
      const controller = new AbortController();
      const response = await aiFetchHelpers.fetchWithValidatedRedirects(
        "https://api.example.com/v1/start",
        { method: "POST" },
        controller.signal,
        () => true,
        async () => {
          calls++;
          if (calls === 1) {
            return new Response(null, {
              status: 307,
              headers: { Location: "/v1/chat/completions" },
            });
          }
          return new Response("ok", { status: 200 });
        }
      );
      assert.equal(calls, 2);
      assert.equal(await response.text(), "ok");

      await assert.rejects(
        aiFetchHelpers.readTextLimited(new Response("12345"), 4),
        /响应超过大小限制/
      );
    });
  });

  describe("Share expiry helpers", function () {
    it("does not assign a minimum KV TTL when a share is under 60 seconds from expiry", function () {
      const now = 1_000_000;
      assert.equal(
        shareExpiryHelpers.getShareExpirationTtl(now + 59_999, now),
        null
      );
      assert.equal(
        shareExpiryHelpers.getShareExpirationTtl(now + 60_000, now),
        60
      );
      assert.equal(
        shareExpiryHelpers.getShareExpirationTtl(undefined, now),
        undefined
      );
    });

    it("treats an expired share as unavailable at its absolute expiry timestamp", function () {
      const now = 1_000_000;
      assert.equal(shareExpiryHelpers.isShareExpired(now, now), true);
      assert.equal(shareExpiryHelpers.isShareExpired(now + 1, now), false);
      assert.equal(shareExpiryHelpers.isShareExpired(undefined, now), false);
    });
  });

  describe("IPv6 URL classification", function () {
    it("blocks local and embedded-IPv4 IPv6 while not misclassifying short global hextets", function () {
      for (const url of [
        "http://[fc00::1]/",
        "http://[fec0::1]/",
        "http://[fe80::1]/",
        "http://[ff02::1]/",
        "http://[::ffff:7f00:1]/",
        "http://[::7f00:1]/",
        "http://[2002:7f00:1::]/",
        "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
      ]) {
        assert.equal(
          urlGuardHelpers.isValidUrl(url),
          false,
          `${url} must be blocked`
        );
      }

      for (const url of [
        "https://[fc::1]/",
        "https://[fe8::1]/",
        "https://[ff::1]/",
      ]) {
        assert.equal(
          urlGuardHelpers.isValidUrl(url),
          true,
          `${url} is not a local special range`
        );
      }
    });
  });

  // Shared state across tests
  let uploadedFileKey;
  let authCookie;

  // 登录
  describe("POST /auth/login", function () {
    it("should login successfully and get auth cookie", async function () {
      const response = await fetch(`${API_URL}/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password: PASSWORD }),
      });

      assert.equal(response.status, 200);

      const result = await response.json();
      assert.ok(result.success);

      // Extract the auth cookie from the Set-Cookie header
      const setCookieHeader = response.headers.get("Set-Cookie");
      assert.ok(setCookieHeader, "No Set-Cookie header in response");

      // Parse the auth cookie value
      const authMatch = setCookieHeader.match(/auth=([^;]+)/);
      assert.ok(authMatch, "No auth cookie found");
      authCookie = `auth=${authMatch[1]}`;
    });
  });

  // API Token 鉴权测试
  describe("API Token Authentication", function () {
    it("should access protected route with valid API Token", async function () {
      const response = await fetch(`${API_URL}/file/list`, {
        headers: {
          Authorization: `Bearer ${API_TOKEN}`,
        },
      });

      assert.equal(response.status, 200);
      const result = await response.json();
      assert.ok(result.success);
    });

    it("should fail with invalid API Token", async function () {
      const response = await fetch(`${API_URL}/file/list`, {
        headers: {
          Authorization: "Bearer invalid_token",
        },
      });

      assert.equal(response.status, 401);
    });

    it("should work for file upload using API Token", async function () {
      const filePath = path.join(__dirname, "../public/otterhub-icon.svg");
      const fileBuffer = fs.readFileSync(filePath);

      const form = new FormData();
      form.append("file", fileBuffer, {
        filename: "token-test.svg",
        contentType: "image/svg+xml",
      });

      const response = await fetch(`${API_URL}/upload`, {
        method: "POST",
        body: form.getBuffer(),
        headers: {
          ...form.getHeaders(),
          Authorization: `Bearer ${API_TOKEN}`,
        },
      });

      assert.equal(response.status, 200);
      const result = await response.json();
      assert.ok(result.success);

      // 清理测试上传的文件
      const fileKey = result.data;
      await fetch(`${API_URL}/file/${fileKey}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${API_TOKEN}`,
        },
      });
    });
  });

  // 上传
  describe("POST /upload", function () {
    it("should upload the file successfully", async function () {
      const filePath = path.join(__dirname, "../public/otterhub-icon.svg");
      const fileBuffer = fs.readFileSync(filePath);

      const form = new FormData();
      form.append("file", fileBuffer, {
        filename: "otterhub-icon.svg",
        contentType: "image/svg+xml",
      });

      // Get headers from form-data and add auth cookie
      const formHeaders = form.getHeaders();
      const headers = {
        ...formHeaders,
        Cookie: authCookie,
      };

      const response = await fetch(`${API_URL}/upload`, {
        method: "POST",
        body: form.getBuffer(),
        headers,
      });

      assert.equal(response.status, 200);

      const result = await response.json();
      assert.ok(result.success);
      assert.ok(result.data);

      // Store the uploaded file key for the next test
      uploadedFileKey = result.data;
    });
  });

  // 获取
  describe("GET /file/:key", function () {
    it("should return the uploaded file without error", async function () {
      // Skip if the upload test didn't store a URL
      if (!uploadedFileKey) {
        this.skip();
      }

      const response = await fetch(`${API_URL}/file/${uploadedFileKey}`, {
        headers: {
          Cookie: authCookie,
        },
      });
      assert.equal(response.status, 200);

      // Check that the response is the SVG we uploaded
      const responseText = await response.text();
      assert.ok(
        responseText.includes("otterhub-icon.svg") ||
          responseText.includes("svg")
      );
    });
  });

  // 回收站测试
  describe("Trash API Endpoints", function () {
    it("should move the file to trash successfully", async function () {
      if (!uploadedFileKey) {
        this.skip();
      }

      const response = await fetch(`${API_URL}/trash/${uploadedFileKey}/move`, {
        method: "POST",
        headers: {
          Cookie: authCookie,
        },
      });
      assert.equal(response.status, 200);

      const result = await response.json();
      assert.ok(result.success);
    });

    it("should fetch the file from trash", async function () {
      if (!uploadedFileKey) {
        this.skip();
      }

      // 移入回收站后，原始路径应该返回 404 (或失败)
      const originalResponse = await fetch(
        `${API_URL}/file/${uploadedFileKey}`,
        {
          headers: {
            Cookie: authCookie,
          },
        }
      );
      assert.notEqual(originalResponse.status, 200);

      // 从回收站路径应该可以访问到文件内容
      const trashResponse = await fetch(
        `${API_URL}/trash/${trashPrefix}${uploadedFileKey}`,
        {
          headers: {
            Cookie: authCookie,
          },
        }
      );
      assert.equal(trashResponse.status, 200);
      const text = await trashResponse.text();
      assert.ok(text.includes("svg"));
    });

    it("should restore the file from trash successfully", async function () {
      if (!uploadedFileKey) {
        this.skip();
      }

      const trashKey = `${trashPrefix}${uploadedFileKey}`;
      const response = await fetch(`${API_URL}/trash/${trashKey}/restore`, {
        method: "POST",
        headers: {
          Cookie: authCookie,
        },
      });
      assert.equal(response.status, 200);

      const result = await response.json();
      assert.ok(result.success);

      // 还原后，原始路径应该恢复访问
      const restoredResponse = await fetch(
        `${API_URL}/file/${uploadedFileKey}`,
        {
          headers: {
            Cookie: authCookie,
          },
        }
      );
      assert.equal(restoredResponse.status, 200);
    });
  });

  // 安全回归测试：鉴权绕过防护
  // 背景：authMiddleware 曾按扩展名放行路径，而文件 key 天然以 .png/.svg/.json
  // 结尾，导致匿名 DELETE /file/img:xxx.png（任意删除）与
  // 匿名 GET /trash/trash:img:xxx.png（回收站读取）绕过鉴权。
  describe("Security: auth bypass regression", function () {
    it("should reject anonymous DELETE on .png-suffixed file key (was CRITICAL bypass)", async function () {
      const response = await fetch(
        `${API_URL}/file/img:securityprobe0001.png`,
        { method: "DELETE" }
      );
      assert.equal(response.status, 401);
    });

    it("should reject anonymous DELETE on .json-suffixed file key", async function () {
      const response = await fetch(
        `${API_URL}/file/doc:securityprobe0001.json`,
        { method: "DELETE" }
      );
      assert.equal(response.status, 401);
    });

    it("should reject anonymous GET on trash file with .png suffix (was HIGH bypass)", async function () {
      const response = await fetch(
        `${API_URL}/trash/trash:img:securityprobe0001.png`
      );
      assert.equal(response.status, 401);
    });

    it("should NOT delete real file via anonymous DELETE, file must remain accessible", async function () {
      if (!uploadedFileKey) {
        this.skip();
      }

      // 匿名删除真实上传的文件（key 以 .svg 结尾，同样命中旧绕过路径）
      const delResponse = await fetch(`${API_URL}/file/${uploadedFileKey}`, {
        method: "DELETE",
      });
      assert.equal(delResponse.status, 401);

      // 文件必须仍然存在（认证后可访问）
      const checkResponse = await fetch(`${API_URL}/file/${uploadedFileKey}`, {
        headers: { Cookie: authCookie },
      });
      assert.equal(checkResponse.status, 200);
    });

    it("should reject anonymous toggle-like (POST must not ride static-asset bypass)", async function () {
      const response = await fetch(
        `${API_URL}/file/img:securityprobe0001.png/toggle-like`,
        { method: "POST" }
      );
      assert.equal(response.status, 401);
    });

    it("should reject anonymous /proxy/download (was S1 open proxy)", async function () {
      const response = await fetch(
        `${API_URL}/proxy/download?url=http://example.com/`
      );
      assert.equal(response.status, 401);
    });

    it("should reject anonymous /wallpaper/proxy (was S1 open proxy)", async function () {
      const response = await fetch(
        `${API_URL}/wallpaper/proxy?url=http://example.com/`
      );
      assert.equal(response.status, 401);
    });

    it("should allow authenticated /proxy/download (regression: functional path intact)", async function () {
      this.timeout(10000);
      // 用本地 wrangler 自身作回源目标，不依赖外网。
      // 127.0.0.1 会被 SSRF guard 拦，但拦截发生在鉴权之后：
      // 返回 401 = 鉴权失败（回归）；返回 500 + "blocked URL" = 鉴权已通过（预期）。
      const response = await fetch(
        `${API_URL}/proxy/download?url=http://127.0.0.1:1/`,
        { headers: { Cookie: authCookie } }
      );
      const body = await response.text();
      assert.notEqual(response.status, 401);
      assert.ok(
        body.includes("blocked"),
        `expected SSRF-guard response, got: ${body}`
      );
    });

    it("SSRF guard: blocks IPv6-mapped, CGNAT, localhost-dot and single-label hosts", async function () {
      this.timeout(15000);
      const targets = [
        "http://[::ffff:127.0.0.1]/",
        "http://[::7f00:1]/",
        "http://[fc00::1]/",
        "http://[fec0::1]/",
        "http://[2002:7f00:1::]/",
        "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
        "http://100.64.0.1/",
        "http://localhost./",
        "http://metadata.google.internal/",
        "http://intranet/",
      ];
      for (const target of targets) {
        const response = await fetch(
          `${API_URL}/proxy/download?url=${encodeURIComponent(target)}`,
          { headers: { Cookie: authCookie } }
        );
        const body = await response.text();
        assert.notEqual(
          response.status,
          401,
          `expected auth to pass for ${target}`
        );
        assert.ok(
          body.includes("blocked"),
          `expected SSRF-guard response for ${target}, got: ${body}`
        );
      }
    });

    it("F1: password-protected share gates raw/meta/download-all", async function () {
      this.timeout(15000);
      // 先上传一个文件作为分享对象
      const form = new NativeFormData();
      form.append(
        "file",
        new Blob(["f1-password-share-test"], { type: "text/plain" }),
        "f1-share-test.txt"
      );
      form.append("nsfw", "false");
      form.append("tags", "[]");
      const upRes = await fetch(`${API_URL}/upload`, {
        method: "POST",
        body: form,
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
      assert.equal(upRes.status, 200);
      const fileKey = (await upRes.json()).data;

      // 创建带密码的分享
      const createRes = await fetch(`${API_URL}/share/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          type: "single",
          fileKey,
          expireIn: 3600,
          password: "f1-test-password",
        }),
      });
      assert.equal(createRes.status, 200);
      const { data } = await createRes.json();
      const token = data.token;

      // 1) 无密码 meta → hasPassword 标记（200 但不泄露内容）
      const metaNoPw = await fetch(`${API_URL}/share/${token}/meta`);
      assert.equal(metaNoPw.status, 200);
      const metaNoPwBody = await metaNoPw.json();
      assert.ok(metaNoPwBody.data.hasPassword);
      assert.ok(
        !metaNoPwBody.data.fileName,
        "meta must not leak fileName without password"
      );

      // 2) 错误密码 meta → 401
      const metaWrong = await fetch(
        `${API_URL}/share/${token}/meta?pw=wrong-password`
      );
      assert.equal(metaWrong.status, 401);

      // 3) 正确密码 meta → 正常内容
      const metaOk = await fetch(
        `${API_URL}/share/${token}/meta?pw=f1-test-password`
      );
      assert.equal(metaOk.status, 200);
      const metaOkBody = await metaOk.json();
      assert.equal(metaOkBody.data.fileName, "f1-share-test.txt");

      // 4) 无密码 raw → 401
      const rawNoPw = await fetch(`${API_URL}/share/${token}/raw`);
      assert.equal(rawNoPw.status, 401);

      // 5) 正确密码 raw → 200 文件内容
      const rawOk = await fetch(
        `${API_URL}/share/${token}/raw?pw=f1-test-password`
      );
      assert.equal(rawOk.status, 200);
      assert.equal(await rawOk.text(), "f1-password-share-test");

      // 6) 清理：撤销分享 + 删除文件
      await fetch(`${API_URL}/share/revoke/${token}`, {
        method: "DELETE",
        headers: { Cookie: authCookie },
      });
      await fetch(`${API_URL}/file/${fileKey}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
    });

    it("Share expiry: rejects TTL values below the KV minimum", async function () {
      const res = await fetch(`${API_URL}/share/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          type: "single",
          fileKey: "img:nonexistent.png",
          expireIn: 59,
        }),
      });
      assert.equal(res.status, 400);
    });

    it("Share access stats: successful raw downloads increment visits", async function () {
      this.timeout(15000);
      const form = new NativeFormData();
      form.append(
        "file",
        new Blob(["share-stats-test"], { type: "text/plain" }),
        "share-stats-test.txt"
      );
      form.append("nsfw", "false");
      form.append("tags", "[]");
      const upRes = await fetch(`${API_URL}/upload`, {
        method: "POST",
        body: form,
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
      assert.equal(upRes.status, 200);
      const fileKey = (await upRes.json()).data;

      const createRes = await fetch(`${API_URL}/share/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          type: "single",
          fileKey,
          expireIn: 3600,
        }),
      });
      assert.equal(createRes.status, 200);
      const token = (await createRes.json()).data.token;

      const before = Date.now();
      const rawResponses = await Promise.all(
        Array.from({ length: 10 }, () => fetch(`${API_URL}/share/${token}/raw`))
      );
      for (const rawRes of rawResponses) {
        assert.equal(rawRes.status, 200);
        assert.equal(await rawRes.text(), "share-stats-test");
      }

      const listRes = await fetch(`${API_URL}/share/list`, {
        headers: { Cookie: authCookie },
      });
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json();
      const item = (listBody.data || []).find((s) => s.token === token);
      assert.ok(item, "share should appear in list");
      assert.equal(item.visits, 10);
      assert.ok(
        typeof item.lastAccessedAt === "number" &&
          item.lastAccessedAt >= before,
        `lastAccessedAt should be recorded, got: ${item.lastAccessedAt}`
      );

      // 清理：撤销分享 + 删除文件
      await fetch(`${API_URL}/share/revoke/${token}`, {
        method: "DELETE",
        headers: { Cookie: authCookie },
      });
      await fetch(`${API_URL}/file/${fileKey}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
    });

    it("Chunk concurrency: parallel chunk uploads preserve all indices and merge intact", async function () {
      this.timeout(15000);
      const parts = [
        "chunk-0-alpha-",
        "chunk-1-beta--",
        "chunk-2-gamma-",
        "chunk-3-delta!",
      ];
      const expectedText = parts.join("");
      const totalSize = Buffer.byteLength(expectedText, "utf8");

      const initRes = await fetch(`${API_URL}/upload/chunk/init`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_TOKEN}`,
        },
        body: JSON.stringify({
          fileType: "doc",
          fileName: "parallel-chunk-test.txt",
          fileSize: totalSize,
          totalChunks: parts.length,
          tags: [],
        }),
      });
      assert.equal(initRes.status, 200);
      const initBody = await initRes.json();
      assert.ok(initBody.success && initBody.data);
      const key = initBody.data;

      // 并发提交全部 4 个分片
      const uploadResults = await Promise.all(
        parts.map((content, idx) => {
          const form = new NativeFormData();
          form.append("key", key);
          form.append("chunkIndex", String(idx));
          form.append(
            "chunkFile",
            new Blob([content], { type: "application/octet-stream" }),
            `part-${idx}`
          );
          return fetch(`${API_URL}/upload/chunk`, {
            method: "POST",
            headers: { Authorization: `Bearer ${API_TOKEN}` },
            body: form,
          });
        })
      );
      for (const r of uploadResults) {
        assert.equal(r.status, 200);
      }

      // 轮询确认所有分片已聚合落盘
      let progress = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        const pRes = await fetch(
          `${API_URL}/upload/chunk/progress?key=${encodeURIComponent(key)}`,
          { headers: { Authorization: `Bearer ${API_TOKEN}` } }
        );
        assert.equal(pRes.status, 200);
        progress = (await pRes.json()).data;
        if (progress?.complete) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(
        progress?.complete,
        `expected complete, got ${JSON.stringify(progress)}`
      );
      assert.deepEqual(progress.uploadedIndices, [0, 1, 2, 3]);

      // 下载合并结果验证逐字节完整
      const mergedRes = await fetch(`${API_URL}/file/${key}`, {
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
      assert.equal(mergedRes.status, 200);
      assert.equal(await mergedRes.text(), expectedText);

      // 清理
      const delRes = await fetch(`${API_URL}/file/${key}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
      assert.equal(delRes.status, 200);
    });

    it("Privacy: anonymous /thumb without fileKey is rejected", async function () {
      const anonLegacyThumb = await fetch(
        `${API_URL}/file/some-tg-thumb-id/thumb`
      );
      assert.equal(anonLegacyThumb.status, 401);
    });

    it("KV guard: PATCH /:key/meta rejects UTF-8 metadata exceeding 1024 bytes with 400", async function () {
      this.timeout(15000);
      const form = new NativeFormData();
      form.append(
        "file",
        new Blob(["meta-guard-test"], { type: "text/plain" }),
        "meta-guard.txt"
      );
      form.append("nsfw", "false");
      form.append("tags", "[]");
      const upRes = await fetch(`${API_URL}/upload`, {
        method: "POST",
        body: form,
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
      assert.equal(upRes.status, 200);
      const fileKey = (await upRes.json()).data;

      const patchRes = await fetch(`${API_URL}/file/${fileKey}/meta`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_TOKEN}`,
        },
        body: JSON.stringify({
          fileName: "图".repeat(124) + ".txt",
          desc: "描".repeat(300),
        }),
      });
      assert.equal(patchRes.status, 400);
      const patchBody = await patchRes.json();
      assert.ok(
        String(patchBody.message || "").includes("1024"),
        `expected 1024-byte error message, got: ${JSON.stringify(patchBody)}`
      );

      await fetch(`${API_URL}/file/${fileKey}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      });
    });
  });

  // 页面鉴权门（消除未登录先看到空界面）+ GitHub OAuth
  describe("Page gate & GitHub OAuth", function () {
    it("GET / without auth cookie redirects to /login (302, no unauthenticated HTML flash)", async function () {
      const res = await fetch(`${API_URL}/`, {
        redirect: "manual",
        headers: { Accept: "text/html" },
      });
      assert.equal(res.status, 302);
      const location = res.headers.get("Location") || "";
      assert.ok(
        location.startsWith("/login"),
        `expected redirect to /login, got ${location}`
      );
    });

    it("GET / with valid auth cookie serves HTML 200", async function () {
      const res = await fetch(`${API_URL}/`, {
        redirect: "manual",
        headers: { Accept: "text/html", Cookie: authCookie },
      });
      assert.equal(res.status, 200);
      const contentType = res.headers.get("Content-Type") || "";
      assert.ok(
        contentType.includes("text/html"),
        `expected text/html, got ${contentType}`
      );
    });

    it("GET /login stays accessible without auth cookie", async function () {
      const res = await fetch(`${API_URL}/login`, {
        redirect: "manual",
        headers: { Accept: "text/html" },
      });
      assert.equal(res.status, 200);
    });

    it("GET /s (share page) stays public without auth cookie", async function () {
      const res = await fetch(`${API_URL}/s`, {
        redirect: "manual",
        headers: { Accept: "text/html" },
      });
      assert.equal(res.status, 200);
    });

    it("GET /auth/providers reports enabled login methods without leaking secrets", async function () {
      const res = await fetch(`${API_URL}/auth/providers`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.success);
      assert.equal(body.data.password, true);
      assert.equal(body.data.github, false);
      assert.equal(body.data.google, false);
    });

    it("GET /index.html without auth cookie also redirects to /login", async function () {
      const res = await fetch(`${API_URL}/index.html`, {
        redirect: "manual",
        headers: { Accept: "text/html" },
      });
      assert.equal(res.status, 302);
      const location = res.headers.get("Location") || "";
      assert.ok(
        location.startsWith("/login"),
        `expected redirect to /login, got ${location}`
      );
    });

    it("GET /auth/github fails closed when GitHub OAuth is not configured", async function () {
      const res = await fetch(`${API_URL}/auth/github`, {
        redirect: "manual",
      });
      assert.equal(res.status, 503);
    });

    it("GET /auth/github/callback rejects bad state and never silently authenticates", async function () {
      const res = await fetch(
        `${API_URL}/auth/github/callback?code=x&state=wrong`,
        {
          redirect: "manual",
          headers: { Cookie: "gh_oauth_state=other" },
        }
      );
      // 未配置 GitHub 时 503（fail closed）；配置后 state 不匹配必须 400，绝不重定向到首页
      assert.ok(
        [400, 503].includes(res.status),
        `unexpected status ${res.status}`
      );
    });

    it("GET /auth/google fails closed when Google OAuth is not configured", async function () {
      const res = await fetch(`${API_URL}/auth/google`, {
        redirect: "manual",
      });
      assert.equal(res.status, 503);
    });

    it("GET /auth/google/callback rejects bad state and never silently authenticates", async function () {
      const res = await fetch(
        `${API_URL}/auth/google/callback?code=x&state=wrong`,
        {
          redirect: "manual",
          headers: { Cookie: "gg_oauth_state=other" },
        }
      );
      assert.ok(
        [400, 503].includes(res.status),
        `unexpected status ${res.status}`
      );
    });
  });

  describe("AI settings API", function () {
    it("requires auth to read or update AI config", async function () {
      const getRes = await fetch(`${API_URL}/settings/ai`);
      assert.equal(getRes.status, 401);
      const postRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "workers-ai" }),
      });
      assert.equal(postRes.status, 401);
    });

    it("stores custom AI config without echoing API key and preserves key when omitted", async function () {
      this.timeout(10000);
      const auth = { Cookie: authCookie, "Content-Type": "application/json" };

      const initial = await (
        await fetch(`${API_URL}/settings/ai`, {
          headers: { Cookie: authCookie },
        })
      ).json();
      assert.ok(initial.success);
      assert.equal(initial.data.hasApiKey, false);

      // 拒绝内网/非法 API 地址
      const badRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiUrl: "http://127.0.0.1:1234/v1",
          model: "test-model",
          apiKey: "sk-test-secret",
        }),
      });
      assert.equal(badRes.status, 400);

      const insecureHttpRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiUrl: "http://api.example.com/v1",
          model: "test-model",
        }),
      });
      assert.equal(insecureHttpRes.status, 400);

      const embeddedCredentialsRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiUrl: "https://user:pass@api.example.com/v1",
          model: "test-model",
        }),
      });
      assert.equal(embeddedCredentialsRes.status, 400);

      // workers-ai 模式下若携带非法地址也应拒绝保存
      const badWorkersRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "workers-ai",
          apiUrl: "http://127.0.0.1:1234/v1",
        }),
      });
      assert.equal(badWorkersRes.status, 400);

      // 测试连接同样拒绝内网地址
      const badTestRes = await fetch(`${API_URL}/settings/ai/test`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiUrl: "http://127.0.0.1:1234/v1",
          model: "test-model",
        }),
      });
      assert.equal(badTestRes.status, 400);

      // 保存自定义接口
      const saveRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiUrl: "https://api.example.com/v1",
          model: "test-model",
          apiKey: "sk-test-secret",
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveBody = await saveRes.json();
      assert.equal(saveBody.data.hasApiKey, true);
      assert.ok(
        !JSON.stringify(saveBody).includes("sk-test-secret"),
        "save response must not echo API key"
      );
      assert.ok(!("apiKey" in saveBody.data), "apiKey must not be in response");

      // 读取不回显密钥
      const getBody = await (
        await fetch(`${API_URL}/settings/ai`, {
          headers: { Cookie: authCookie },
        })
      ).json();
      assert.equal(getBody.data.provider, "openai-compatible");
      assert.equal(getBody.data.apiUrl, "https://api.example.com/v1");
      assert.equal(getBody.data.model, "test-model");
      assert.equal(getBody.data.hasApiKey, true);
      assert.ok(!JSON.stringify(getBody).includes("sk-test-secret"));

      // 留空 apiKey 保存 → 保留原密钥
      const keepRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiUrl: "https://api.example.com/v1",
          model: "test-model-2",
          apiKey: "",
        }),
      });
      assert.equal(keepRes.status, 200);
      assert.equal((await keepRes.json()).data.hasApiKey, true);

      // clearApiKey → 清除密钥
      const clearRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiUrl: "https://api.example.com/v1",
          model: "test-model-2",
          clearApiKey: true,
        }),
      });
      assert.equal(clearRes.status, 200);
      assert.equal((await clearRes.json()).data.hasApiKey, false);

      // 恢复默认 workers-ai
      const resetRes = await fetch(`${API_URL}/settings/ai`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ provider: "workers-ai" }),
      });
      assert.equal(resetRes.status, 200);
      const resetBody = await resetRes.json();
      assert.equal(resetBody.data.provider, "workers-ai");
    });
  });

  describe("Batch A security & Range E2E", function () {
    it("serves nosniff and sandbox CSP for active HTML/SVG content, nosniff-only for txt", async function () {
      this.timeout(15000);
      const upload = async (name, content, type) => {
        const form = new NativeFormData();
        form.append("file", new Blob([content], { type }), name);
        form.append("nsfw", "false");
        form.append("tags", "[]");
        const res = await fetch(`${API_URL}/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
          body: form,
        });
        assert.equal(res.status, 200);
        return (await res.json()).data;
      };

      const htmlKey = await upload(
        "xss-check.html",
        "<script>alert(1)</script>",
        "text/html"
      );
      const txtKey = await upload("plain-check.txt", "hello", "text/plain");
      const shareRes = await fetch(`${API_URL}/share/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({
          type: "single",
          fileKey: htmlKey,
          expireIn: 3600,
        }),
      });
      const token = (await shareRes.json()).data.token;

      try {
        const htmlResp = await fetch(`${API_URL}/file/${htmlKey}`);
        assert.equal(htmlResp.status, 200);
        assert.equal(htmlResp.headers.get("x-content-type-options"), "nosniff");
        assert.equal(
          htmlResp.headers.get("content-security-policy"),
          "sandbox"
        );

        const shareHtmlResp = await fetch(`${API_URL}/share/${token}/raw`);
        assert.equal(shareHtmlResp.status, 200);
        assert.equal(
          shareHtmlResp.headers.get("x-content-type-options"),
          "nosniff"
        );
        assert.equal(
          shareHtmlResp.headers.get("content-security-policy"),
          "sandbox"
        );

        const txtResp = await fetch(`${API_URL}/file/${txtKey}`);
        assert.equal(txtResp.status, 200);
        assert.equal(txtResp.headers.get("x-content-type-options"), "nosniff");
        assert.equal(txtResp.headers.get("content-security-policy"), null);
      } finally {
        await fetch(`${API_URL}/share/revoke/${token}`, {
          method: "DELETE",
          headers: { Cookie: authCookie },
        });
        await fetch(`${API_URL}/file/${htmlKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
        await fetch(`${API_URL}/file/${txtKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
      }
    });

    it("blocks thumbnail IDOR when thumb id does not match public fileKey metadata", async function () {
      this.timeout(15000);
      const form = new NativeFormData();
      form.append(
        "file",
        new Blob(["public-file"], { type: "text/plain" }),
        "public-idor-check.txt"
      );
      form.append("nsfw", "false");
      form.append("tags", "[]");
      const upRes = await fetch(`${API_URL}/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_TOKEN}` },
        body: form,
      });
      assert.equal(upRes.status, 200);
      const publicKey = (await upRes.json()).data;

      try {
        const res = await fetch(
          `${API_URL}/file/arbitrary-private-tg-id/thumb?fileKey=${encodeURIComponent(publicKey)}`
        );
        assert.equal(res.status, 401);
      } finally {
        await fetch(`${API_URL}/file/${publicKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
      }
    });

    it("handles clamped, suffix, and 416 Range requests on chunked files", async function () {
      this.timeout(15000);
      const parts = ["chunk-0-", "chunk-1-", "chunk-2-", "chunk-3!"];
      const expected = parts.join("");
      const totalSize = Buffer.byteLength(expected, "utf8");

      const initRes = await fetch(`${API_URL}/upload/chunk/init`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_TOKEN}`,
        },
        body: JSON.stringify({
          fileType: "doc",
          fileName: "range-edge-test.txt",
          fileSize: totalSize,
          totalChunks: parts.length,
          tags: [],
        }),
      });
      const key = (await initRes.json()).data;

      try {
        await Promise.all(
          parts.map((content, idx) => {
            const form = new NativeFormData();
            form.append("key", key);
            form.append("chunkIndex", String(idx));
            form.append(
              "chunkFile",
              new Blob([content], { type: "application/octet-stream" }),
              `part-${idx}`
            );
            return fetch(`${API_URL}/upload/chunk`, {
              method: "POST",
              headers: { Authorization: `Bearer ${API_TOKEN}` },
              body: form,
            });
          })
        );

        let complete = false;
        for (let i = 0; i < 20; i++) {
          const p = await fetch(
            `${API_URL}/upload/chunk/progress?key=${encodeURIComponent(key)}`,
            { headers: { Authorization: `Bearer ${API_TOKEN}` } }
          );
          if ((await p.json()).data?.complete) {
            complete = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.equal(complete, true);

        const clamped = await fetch(`${API_URL}/file/${key}`, {
          headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            Range: "bytes=0-999999",
          },
        });
        assert.equal(clamped.status, 206);
        assert.equal(
          clamped.headers.get("content-range"),
          `bytes 0-${totalSize - 1}/${totalSize}`
        );
        assert.equal(await clamped.text(), expected);

        const suffix = await fetch(`${API_URL}/file/${key}`, {
          headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            Range: "bytes=-6",
          },
        });
        assert.equal(suffix.status, 206);
        assert.equal(await suffix.text(), expected.slice(-6));

        const badRange = await fetch(`${API_URL}/file/${key}`, {
          headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            Range: "bytes=99999-",
          },
        });
        assert.equal(badRange.status, 416);
        assert.equal(
          badRange.headers.get("content-range"),
          `bytes */${totalSize}`
        );
      } finally {
        await fetch(`${API_URL}/file/${key}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
      }
    });

    it("counts share visits only for non-Range or bytes=0- requests and cleans up on revoke", async function () {
      this.timeout(15000);
      const form = new NativeFormData();
      form.append(
        "file",
        new Blob(["0123456789abcdefghij"], { type: "text/plain" }),
        "share-range-stats.txt"
      );
      form.append("nsfw", "false");
      form.append("tags", "[]");
      const upRes = await fetch(`${API_URL}/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_TOKEN}` },
        body: form,
      });
      const fileKey = (await upRes.json()).data;

      const createRes = await fetch(`${API_URL}/share/create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: authCookie,
        },
        body: JSON.stringify({ type: "single", fileKey, expireIn: 3600 }),
      });
      const token = (await createRes.json()).data.token;

      try {
        const midRange = await fetch(`${API_URL}/share/${token}/raw`, {
          headers: { Range: "bytes=5-10" },
        });
        assert.equal(midRange.status, 206);
        assert.equal(await midRange.text(), "56789a");

        const startRange = await fetch(`${API_URL}/share/${token}/raw`, {
          headers: { Range: "bytes=0-4" },
        });
        assert.equal(startRange.status, 206);
        assert.equal(await startRange.text(), "01234");

        const listRes = await fetch(`${API_URL}/share/list`, {
          headers: { Cookie: authCookie },
        });
        const listBody = await listRes.json();
        const item = (listBody.data || []).find((s) => s.token === token);
        assert.ok(item);
        assert.equal(item.visits, 1);

        const revokeRes = await fetch(`${API_URL}/share/revoke/${token}`, {
          method: "DELETE",
          headers: { Cookie: authCookie },
        });
        assert.equal(revokeRes.status, 200);

        const listAfter = await fetch(`${API_URL}/share/list`, {
          headers: { Cookie: authCookie },
        });
        const afterItem = ((await listAfter.json()).data || []).find(
          (s) => s.token === token
        );
        assert.equal(afterItem, undefined);
      } finally {
        await fetch(`${API_URL}/file/${fileKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
      }
    });
  });

  describe("HEAD /file/:key fast path", function () {
    it("returns public file metadata headers without body and enforces auth on private files", async function () {
      this.timeout(15000);
      const upload = async (name, content, tags) => {
        const form = new NativeFormData();
        form.append("file", new Blob([content], { type: "text/plain" }), name);
        form.append("nsfw", "false");
        form.append("tags", JSON.stringify(tags));
        const res = await fetch(`${API_URL}/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
          body: form,
        });
        assert.equal(res.status, 200);
        return (await res.json()).data;
      };

      const pubContent = "hello-head-public";
      const pubKey = await upload("head-pub.txt", pubContent, []);
      const privKey = await upload("head-priv.txt", "secret-head", ["private"]);
      const initChunkRes = await fetch(`${API_URL}/upload/chunk/init`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_TOKEN}`,
        },
        body: JSON.stringify({
          fileType: "doc",
          fileName: "incomplete-head.bin",
          fileSize: 1024,
          totalChunks: 2,
        }),
      });
      assert.equal(initChunkRes.status, 200);
      const incompleteChunkKey = (await initChunkRes.json()).data;

      try {
        const pubHead = await fetch(`${API_URL}/file/${pubKey}`, {
          method: "HEAD",
        });
        assert.equal(pubHead.status, 200);
        assert.equal(await pubHead.text(), "");
        assert.equal(
          pubHead.headers.get("content-length"),
          String(Buffer.byteLength(pubContent))
        );
        assert.equal(pubHead.headers.get("accept-ranges"), "bytes");
        assert.equal(pubHead.headers.get("x-content-type-options"), "nosniff");
        assert.ok(
          (pubHead.headers.get("cache-control") || "").includes("max-age=86400")
        );

        const privHeadAnon = await fetch(`${API_URL}/file/${privKey}`, {
          method: "HEAD",
        });
        assert.equal(privHeadAnon.status, 401);

        const privHeadAuth = await fetch(`${API_URL}/file/${privKey}`, {
          method: "HEAD",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
        assert.equal(privHeadAuth.status, 200);
        assert.equal(await privHeadAuth.text(), "");
        assert.ok(privHeadAuth.headers.get("etag"));
        const privCc = privHeadAuth.headers.get("cache-control") || "";
        assert.ok(
          privCc.includes("private") && privCc.includes("no-cache"),
          `unexpected private cache-control: ${privCc}`
        );

        const incompleteHead = await fetch(
          `${API_URL}/file/${incompleteChunkKey}`,
          {
            method: "HEAD",
            headers: { Authorization: `Bearer ${API_TOKEN}` },
          }
        );
        assert.equal(incompleteHead.status, 425);
      } finally {
        await fetch(`${API_URL}/file/${pubKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
        await fetch(`${API_URL}/file/${privKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
        await fetch(`${API_URL}/file/${incompleteChunkKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
      }
    });

    it("supports ETag 304 revalidation (still fail-closed for private) and Clear-Site-Data on logout", async function () {
      this.timeout(15000);
      const upload = async (name, content, tags) => {
        const form = new NativeFormData();
        form.append("file", new Blob([content], { type: "text/plain" }), name);
        form.append("nsfw", "false");
        form.append("tags", JSON.stringify(tags));
        const res = await fetch(`${API_URL}/upload`, {
          method: "POST",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
          body: form,
        });
        assert.equal(res.status, 200);
        return (await res.json()).data;
      };

      const pubKey = await upload("etag-pub.txt", "etag-public-body", []);
      const privKey = await upload("etag-priv.txt", "etag-private-body", [
        "private",
      ]);

      try {
        const pubGet = await fetch(`${API_URL}/file/${pubKey}`);
        assert.equal(pubGet.status, 200);
        const pubEtag = pubGet.headers.get("etag");
        assert.ok(pubEtag);
        assert.equal(await pubGet.text(), "etag-public-body");

        const pub304 = await fetch(`${API_URL}/file/${pubKey}`, {
          headers: { "If-None-Match": pubEtag },
        });
        assert.equal(pub304.status, 304);
        assert.equal(await pub304.text(), "");

        // 重命名后 ETag 必须变更，携带旧 If-None-Match 应返回 200 与新文件名
        const renameRes = await fetch(`${API_URL}/file/${pubKey}/meta`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${API_TOKEN}`,
          },
          body: JSON.stringify({ fileName: "etag-pub-renamed.txt" }),
        });
        assert.equal(renameRes.status, 200);

        const pubAfterRename = await fetch(`${API_URL}/file/${pubKey}`, {
          headers: { "If-None-Match": pubEtag },
        });
        assert.equal(pubAfterRename.status, 200);
        const renamedEtag = pubAfterRename.headers.get("etag");
        assert.ok(renamedEtag && renamedEtag !== pubEtag);
        assert.ok(
          (pubAfterRename.headers.get("content-disposition") || "").includes(
            "etag-pub-renamed.txt"
          )
        );
        assert.equal(await pubAfterRename.text(), "etag-public-body");

        const privGet = await fetch(`${API_URL}/file/${privKey}`, {
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
        assert.equal(privGet.status, 200);
        const privEtag = privGet.headers.get("etag");
        assert.ok(privEtag);
        assert.equal(await privGet.text(), "etag-private-body");

        // 未登录即使携带正确 ETag 也必须返回 401
        const privAnon304 = await fetch(`${API_URL}/file/${privKey}`, {
          headers: { "If-None-Match": privEtag },
        });
        assert.equal(privAnon304.status, 401);

        const priv304 = await fetch(`${API_URL}/file/${privKey}`, {
          headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            "If-None-Match": privEtag,
          },
        });
        assert.equal(priv304.status, 304);
        assert.equal(await priv304.text(), "");

        const logoutRes = await fetch(`${API_URL}/auth/logout`, {
          method: "POST",
        });
        assert.equal(logoutRes.status, 200);
        assert.equal(logoutRes.headers.get("clear-site-data"), '"cache"');
      } finally {
        await fetch(`${API_URL}/file/${pubKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
        await fetch(`${API_URL}/file/${privKey}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${API_TOKEN}` },
        });
      }
    });
  });

  // 删除
  describe("DELETE /file/:key", function () {
    it("should delete the uploaded file successfully", async function () {
      // Skip if the upload test didn't store a URL
      if (!uploadedFileKey) {
        this.skip();
      }

      const response = await fetch(`${API_URL}/file/${uploadedFileKey}`, {
        method: "DELETE",
        headers: {
          Cookie: authCookie,
        },
      });
      assert.equal(response.status, 200);

      const result = await response.json();
      assert.ok(result.success);
    });
  });
});
